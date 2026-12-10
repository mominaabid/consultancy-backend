import crypto from "crypto";
import rawDb from "../config/db.js";
import { uploadVaultFile, deleteFile } from "../services/fileUpload.service.js";
import { logActivity } from "../services/activityLog.service.js";
import { broadcastDocumentChanged, notifyDocumentUploaded } from "../services/documentNotification.service.js";
import { logApplicationActivity } from "../services/applicationActivityLog.service.js";
import { normalizeEmail, validateVaultFile, parseBundlePageRange, matchesDocumentChecklist, canAccessVaultEmail } from "../services/documentVaultRules.js";
import { businessScope } from "../utils/businessScope.js";

const normalizedStatus = (status) => ({ pending: "in_review", review: "in_review" }[String(status || "").toLowerCase()] || String(status || "uploaded").toLowerCase());
const documentLeadExpression = "COALESCE(d.student_id, (SELECT linked_app.lead_id FROM applications linked_app WHERE linked_app.id = d.application_id AND linked_app.is_deleted = 0 AND linked_app.lead_id IS NOT NULL LIMIT 1), (SELECT linked_app.lead_id FROM application_document_links linked_doc JOIN applications linked_app ON linked_app.id = linked_doc.application_id WHERE linked_doc.document_id = d.id AND linked_app.is_deleted = 0 AND linked_app.lead_id IS NOT NULL ORDER BY linked_app.id LIMIT 1))";

async function getLead(req, email) {
  const scope = businessScope(req, "l");
  const [rows] = await rawDb.query(
    `SELECT l.* FROM leads l
     LEFT JOIN users u ON u.id = l.user_id AND u.is_deleted = 0
     WHERE LOWER(TRIM(COALESCE(NULLIF(l.email, ''), u.email))) = ? AND l.is_deleted = 0 AND ${scope.sql}
     ORDER BY l.user_id IS NULL ASC LIMIT 1`,
    [email, ...scope.params],
  );
  return rows?.[0] || null;
}

async function getApplication(req, applicationId) {
  const scope = businessScope(req, "a");
  const [rows] = await rawDb.query(
    `SELECT a.id, a.user_id, a.lead_id, a.business_id, LOWER(TRIM(COALESCE(l.email, u.email))) AS student_email
     FROM applications a LEFT JOIN leads l ON l.id = a.lead_id
     LEFT JOIN users u ON u.id = COALESCE(a.user_id, l.user_id)
     WHERE a.id = ? AND a.is_deleted = 0 AND ${scope.sql} LIMIT 1`,
    [applicationId, ...scope.params],
  );
  return rows?.[0] || null;
}

async function canAccessEmail(req, email, lead) {
  const role = req.user?.role;
  if (role === "admin" || role === "super_admin" || role === "processing_officer") return true;
  if (role === "student") return canAccessVaultEmail({ role, userEmail: req.user.email, userId: req.user.id, email, lead });
  if (role === "counsellor" && lead) {
    const [rows] = await rawDb.query("SELECT id FROM counsellors WHERE user_id = ? AND is_deleted = 0 LIMIT 1", [req.user.id]);
    return canAccessVaultEmail({ role, userEmail: req.user.email, userId: req.user.id, email, lead, counsellorId: rows?.[0]?.id });
  }
  return canAccessVaultEmail({ role, userEmail: req.user?.email, userId: req.user?.id, email, lead });
}

async function resolveTarget(req, res, rawEmail) {
  const email = normalizeEmail(rawEmail);
  if (!email || !email.includes("@")) {
    res.status(400).json({ success: false, message: "A valid student email is required." });
    return null;
  }
  const lead = await getLead(req, email);
  if (!(await canAccessEmail(req, email, lead))) {
    res.status(403).json({ success: false, message: "You are not allowed to access documents for this student." });
    return null;
  }
  const businessId = Number(lead?.business_id ?? req.user?.businessId);
  if (!Number.isInteger(businessId) || businessId < 1) {
    res.status(400).json({ success: false, message: "A business must be selected before managing document types." });
    return null;
  }
  return { email, lead, businessId };
}

async function audit({ documentId, email, applicationId = null, action, req, details = null, connection = rawDb }) {
  await connection.query(
    `INSERT INTO document_audit_logs (document_id, student_email, application_id, action, user_id, user_role, details)
     VALUES (?, ?, ?, ?, ?, ?, ?)` ,
    [documentId || null, email, applicationId, action, req.user.id, req.user.role, details ? JSON.stringify(details) : null],
  );
}

async function typeIdFor(value, businessId, connection = rawDb) {
  const label = String(value || "").trim();
  if (!label || !Number.isInteger(Number(businessId)) || Number(businessId) < 1) return null;
  const [rows] = await connection.query(
    "SELECT id, name FROM config_values WHERE type='document_type' AND business_id=? AND is_deleted=0 AND is_active=1 AND (LOWER(name)=LOWER(?) OR LOWER(REPLACE(name,' ','_'))=LOWER(?)) LIMIT 1",
    [Number(businessId), label, label.replace(/\s+/g, "_")],
  );
  return rows?.[0] || null;
}

async function findDuplicate(email, docValue, businessId, applicationId = null, connection = rawDb) {
  const applicationScope = applicationId
    ? `AND (d.application_id = ? OR EXISTS (
         SELECT 1 FROM application_document_links adl
         WHERE adl.application_id = ? AND adl.document_id = d.id
       ))`
    : `AND d.application_id IS NULL AND NOT EXISTS (
         SELECT 1 FROM application_document_links adl WHERE adl.document_id = d.id
       )`;
  const params = [email, docValue, Number(businessId)];
  if (applicationId) params.push(Number(applicationId), Number(applicationId));
  const [rows] = await connection.query(
    `SELECT d.id, d.status FROM student_documents d WHERE LOWER(TRIM(d.student_email)) = ? AND d.doc_value = ?
     AND d.business_id = ? AND d.is_deleted = 0 AND LOWER(d.status) NOT IN ('rejected')
     ${applicationScope} LIMIT 1 FOR UPDATE`,
    params,
  );
  return rows?.[0] || null;
}

function validFile(file, isBundle) {
  return validateVaultFile(file, isBundle);
}

function validStaffShareFile(file, isBundle) {
  if (isBundle) return validFile(file, true);
  const name = String(file?.originalname || "");
  const mime = String(file?.mimetype || "").toLowerCase();
  const allowed = new Map([
    ["pdf", ["application/pdf"]],
    ["jpg", ["image/jpeg"]],
    ["jpeg", ["image/jpeg"]],
    ["png", ["image/png"]],
    ["doc", ["application/msword"]],
    ["docx", ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"]],
  ]);
  const extension = name.match(/\.([^.]+)$/)?.[1]?.toLowerCase();
  if (!extension || !allowed.has(extension) || (mime && !allowed.get(extension).includes(mime))) return "Only PDF, DOC, DOCX, JPG, and PNG files are supported.";
  if (Number(file.size || 0) > 5 * 1024 * 1024) return "Files must be 5 MB or less.";
  return null;
}

async function insertVaultRecord({ file, type, pageRange, target, req, storedFile, applicationId = null, connection = rawDb, notes = "", isReceived = false, isCollective = false, collectiveDocIds = [] }) {
  const duplicate = await findDuplicate(target.email, type.id, target.businessId, applicationId, connection);
  if (duplicate) {
    const [types] = await rawDb.query("SELECT name FROM config_values WHERE id = ? LIMIT 1", [type.id]);
    const error = new Error(`Remove the previous ${types?.[0]?.name || type.name} first, then add the new one.`);
    error.status = 409;
    throw error;
  }
  const status = isReceived ? "verified" : "pending";
  const uploadedAt = new Date();
  const statusHistory = isReceived ? JSON.stringify([{ action: "verified", note: notes || "Document received and verified on upload.", performed_at: uploadedAt.toISOString(), performed_by: req.user.id }]) : null;
  const [result] = await connection.query(
    `INSERT INTO student_documents
      (student_id, student_email, application_id, business_id, doc_value, file_path, original_file_name, mime_type, size_bytes,
       status, is_received, notes, is_collective, collective_doc_ids, uploaded_by, uploaded_by_id, uploaded_by_role,
       reviewed_by, reviewed_at, page_range, status_history, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
    [target.lead?.id || null, target.email, applicationId, target.businessId, type.id, storedFile.fileUrl, file.originalname,
      file.mimetype, file.size, status, isReceived ? 1 : 0, notes || null, isCollective ? 1 : 0,
      isCollective ? JSON.stringify(collectiveDocIds) : null, req.user.role, req.user.id, req.user.role,
      isReceived ? req.user.id : null, isReceived ? uploadedAt : null, pageRange || null, statusHistory],
  );
  await audit({ documentId: result.insertId, email: target.email, applicationId, action: "upload", req, details: { documentType: type.name, fileName: file.originalname, pageRange: pageRange || null, note: notes || null, verifiedOnUpload: isReceived, collective: isCollective, collectiveDocumentIds: isCollective ? collectiveDocIds : [] }, connection });
  return { id: result.insertId, documentType: type.name, originalFileName: file.originalname, storagePath: storedFile.fileUrl, mimeType: file.mimetype, sizeBytes: file.size, status: normalizedStatus(status), pageRange: pageRange || null, uploadedBy: req.user.id, uploadedByRole: req.user.role, uploadedAt: new Date().toISOString(), applicationIds: applicationId ? [Number(applicationId)] : [] };
}

export async function listVaultDocuments(req, res) {
  try {
    const target = req.documentLead
      ? { email: normalizeEmail(req.documentLead.email), lead: req.documentLead, businessId: Number(req.documentLead.business_id) }
      : await resolveTarget(req, res, req.params.email);
    if (!target) return;
    const leadId = Number(target.lead?.id || 0);
    const leadUserId = Number(target.lead?.user_id || 0);
    const [rows] = await rawDb.query(`SELECT d.id, d.student_email, d.student_id, d.application_id, d.doc_value AS document_type_id, cv.name AS document_type,
        d.file_path AS storage_path, d.file_path, d.original_file_name, d.mime_type, d.size_bytes, d.status, d.notes,
      d.is_received, d.is_collective, d.collective_doc_ids, d.status_history,
        d.rejection_reason, d.uploaded_by_id AS uploaded_by, COALESCE(d.uploaded_by_role,d.uploaded_by) AS uploaded_by_role,
        d.created_at AS uploaded_at, d.page_range,
        COALESCE((SELECT JSON_ARRAYAGG(adl.application_id) FROM application_document_links adl WHERE adl.document_id=d.id), JSON_ARRAY()) AS application_ids
       FROM student_documents d LEFT JOIN config_values cv ON cv.id=d.doc_value
       WHERE d.is_deleted=0
         AND (d.business_id=? OR (d.business_id IS NULL AND (
           d.student_id=? OR (? > 0 AND d.student_id=?) OR LOWER(TRIM(d.student_email))=?
         )))
         AND (d.student_id=? OR (? > 0 AND d.student_id=?) OR LOWER(TRIM(d.student_email))=?)
         ${req.documentLead ? `AND d.application_id IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM application_document_links scoped_adl
             WHERE scoped_adl.document_id=d.id
           )` : ""}
       ORDER BY d.created_at DESC`,
      [target.businessId, leadId, leadUserId, leadUserId, target.email,
        leadId, leadUserId, leadUserId, target.email],
    );
    res.json({ success: true, documents: (rows || []).map((row) => ({ ...row, status: normalizedStatus(row.status), application_ids: typeof row.application_ids === "string" ? JSON.parse(row.application_ids) : row.application_ids })) });
  } catch (error) {
    console.error("List vault documents error:", error);
    res.status(500).json({ success: false, message: "Could not load documents." });
  }
}

export async function uploadVaultDocuments(req, res) {
  let connection;
  const created = [];
  let storedPaths = [];
  let emailLockName = null;
  try {
    connection = await rawDb.getConnection();
    const target = await resolveTarget(req, res, req.params.email);
    if (!target) return;
    const requestedApplicationId = req.body.applicationId || req.body.application_id || null;
    let applicationId = null;
    if (requestedApplicationId) {
      const appTarget = await authorizedApplication(req, res, requestedApplicationId);
      if (!appTarget) return;
      if (appTarget.email !== target.email) return res.status(403).json({ success: false, message: "This application belongs to another student." });
      applicationId = appTarget.application.id;
    }
    const files = req.files?.length ? req.files : req.file ? [req.file] : [];
    if (!files.length) return res.status(400).json({ success: false, message: "Choose at least one file." });
    let bundleRanges = [];
    if (req.body.bundleRanges) {
      try { bundleRanges = JSON.parse(req.body.bundleRanges); } catch { return res.status(400).json({ success: false, message: "Bundle page ranges are invalid." }); }
      if (!Array.isArray(bundleRanges) || !bundleRanges.length) return res.status(400).json({ success: false, message: "Add at least one document type and page range." });
      if (files.length !== 1) return res.status(400).json({ success: false, message: "A bundle must contain exactly one PDF file." });
      if (bundleRanges.some((item) => !item.documentType || !parseBundlePageRange(item.pageRange))) return res.status(400).json({ success: false, message: "Each bundle row needs a document type and valid page range." });
    }
    let multipleTypes = [];
    if (req.body.documentTypes) {
      try { multipleTypes = JSON.parse(req.body.documentTypes); }
      catch { return res.status(400).json({ success: false, message: "Document types are invalid." }); }
    }
    const isCollective = String(req.body.is_collective || "").toLowerCase() === "true";
    const isReceived = String(req.body.is_received || "").toLowerCase() === "true";
    const notes = String(req.body.notes || "").trim();
    if (notes.length > 255) return res.status(400).json({ success: false, message: "Notes cannot exceed 255 characters." });
    if (isReceived && !["admin", "super_admin", "counsellor", "processing_officer"].includes(req.user.role)) {
      return res.status(403).json({ success: false, message: "Only staff can mark a document as received and verified." });
    }
    let collectiveDocTypes = [];
    if (isCollective) {
      try { collectiveDocTypes = JSON.parse(req.body.collectiveDocTypes || "[]"); }
      catch { return res.status(400).json({ success: false, message: "Selected document types are invalid." }); }
      if (!Array.isArray(collectiveDocTypes) || !collectiveDocTypes.length) return res.status(400).json({ success: false, message: "Select at least one document type included in this PDF." });
      if (files.length !== 1) return res.status(400).json({ success: false, message: "A PDF containing multiple documents must be uploaded as one file." });
      collectiveDocTypes = [...new Set(collectiveDocTypes.map((item) => String(item || "").trim()).filter(Boolean))];
      if (!collectiveDocTypes.length) return res.status(400).json({ success: false, message: "Select at least one document type included in this PDF." });
    }
    if (!bundleRanges.length && files.length > 1 && (!Array.isArray(multipleTypes) || multipleTypes.length !== files.length)) return res.status(400).json({ success: false, message: "Choose a document type for each file." });
    for (let index = 0; index < files.length; index += 1) {
      const error = req.user.role === "student"
        ? validFile(files[index], bundleRanges.length > 0 || isCollective)
        : isCollective || bundleRanges.length > 0
          ? validFile(files[index], true)
          : validStaffShareFile(files[index], false);
      if (error) return res.status(400).json({ success: false, message: error });
    }
    if (isCollective && !/\.pdf$/i.test(files[0].originalname || "")) return res.status(400).json({ success: false, message: "A PDF containing multiple documents must be a PDF file." });

    emailLockName = `document_vault_${crypto.createHash("sha256").update(target.email).digest("hex").slice(0, 40)}`;
    const [lockRows] = await connection.query("SELECT GET_LOCK(?, 10) AS acquired", [emailLockName]);
    if (Number(lockRows?.[0]?.acquired) !== 1) throw Object.assign(new Error("Document uploads are busy for this student. Please try again."), { status: 409 });
    await connection.beginTransaction();
    if (target.lead) await connection.query("SELECT id FROM leads WHERE id=? FOR UPDATE", [target.lead.id]);
    const fileTypes = bundleRanges.length ? bundleRanges : isCollective ? collectiveDocTypes.map((documentType) => ({ documentType })) : files.map((file, index) => ({ documentType: files.length === 1 ? req.body.documentType || req.body.doc_type : multipleTypes[index] }));
    const resolvedTypes = [];
    for (const item of fileTypes) {
      const type = await typeIdFor(item.documentType, target.businessId, connection);
      if (!type) throw Object.assign(new Error(`Unknown document type: ${item.documentType || ""}`), { status: 400 });
      const duplicate = await findDuplicate(target.email, type.id, target.businessId, applicationId, connection);
      if (duplicate) throw Object.assign(new Error(`Remove the previous ${type.name} first, then add the new one.`), { status: 409 });
      resolvedTypes.push({ type, pageRange: item.pageRange || null });
    }
    const collectiveTypeIds = isCollective ? resolvedTypes.map(({ type }) => type.id) : [];
    let sharedFile = null;
    for (let i = 0; i < resolvedTypes.length; i += 1) {
      const { type, pageRange } = resolvedTypes[i];
      const sharesSingleFile = bundleRanges.length > 0 || isCollective;
      const file = sharesSingleFile ? files[0] : files[i];
      const stored = sharesSingleFile && sharedFile ? sharedFile : await uploadVaultFile(file, target.email, type.name);
      if (sharesSingleFile) {
        if (!sharedFile) { sharedFile = stored; storedPaths.push(stored.fileKey); }
      } else storedPaths.push(stored.fileKey);
      const document = await insertVaultRecord({ file, type, pageRange, target, req, storedFile: stored, applicationId, connection, notes, isReceived, isCollective, collectiveDocIds: collectiveTypeIds });
      if (applicationId) {
        await connection.query("INSERT IGNORE INTO application_document_links (application_id, document_id, attached_by, attached_by_role) VALUES (?, ?, ?, ?)", [applicationId, document.id, req.user.id, req.user.role]);
        await audit({ documentId: document.id, email: target.email, applicationId, action: "attach", req, connection });
        await logApplicationActivity({
          applicationId, studentId: target.lead?.user_id,
          actionType: "document_uploaded", note: `${type.name} uploaded to application`,
          performedBy: req.user.id, performedByRole: req.user.role, performedByName: req.user.name,
          metadata: { documentId: Number(document.id), documentTypeId: type.id }, connection,
        });
      }
      if (sharesSingleFile) document.__stored = stored;
      created.push(document);
    }
    created.forEach((document) => { delete document.__stored; });
    await connection.commit();
    if (target.lead) {
      const summary = isCollective ? `Uploaded one PDF for ${resolvedTypes.map(({ type }) => type.name).join(", ")}` : `Uploaded ${resolvedTypes.map(({ type }) => type.name).join(", ")}`;
      await logActivity({ leadId: target.lead.id, actionType: "document_uploaded", note: `${summary}${notes ? ` — Note: ${notes}` : ""}`, performedBy: req.user.id, performedByRole: req.user.role });
      if (bundleRanges.length || isCollective) {
        await notifyDocumentUploaded({
          lead: target.lead,
          applicationId,
          documentId: created[0]?.id,
          documentIds: created.map(({ id }) => id),
          docType: "document",
          includedDocTypes: resolvedTypes.map(({ type }) => type.name),
          uploaderRole: req.user.role,
          uploaderName: req.user.name,
          uploaderId: req.user.id,
        });
      } else {
        await Promise.all(created.map((document) => notifyDocumentUploaded({
          lead: target.lead,
          applicationId,
          documentId: document.id,
          docType: document.documentType,
          uploaderRole: req.user.role,
          uploaderName: req.user.name,
          uploaderId: req.user.id,
        })));
      }
    }
    res.status(201).json({ success: true, documents: created });
  } catch (error) {
    try { await connection?.rollback(); } catch {}
    for (const fileKey of storedPaths) await deleteFile(fileKey);
    console.error("Upload vault documents error:", error);
    res.status(error.status || 500).json({ success: false, message: error.message || "Could not upload documents." });
  } finally {
    if (emailLockName) {
      try { await connection?.query("SELECT RELEASE_LOCK(?)", [emailLockName]); } catch {}
    }
    connection?.release();
  }
}

export async function deleteVaultDocument(req, res) {
  try {
    const scope = businessScope(req, "d");
    const [rows] = await rawDb.query(`SELECT * FROM student_documents d WHERE d.id=? AND d.is_deleted=0 AND ${scope.sql} LIMIT 1`, [req.params.id, ...scope.params]);
    const document = rows?.[0];
    if (!document) return res.status(404).json({ success: false, message: "Document not found." });
    const email = normalizeEmail(document.student_email);
    const lead = await getLead(req, email);
    if (!(await canAccessEmail(req, email, lead))) return res.status(403).json({ success: false, message: "You are not allowed to remove this document." });
    if (normalizedStatus(document.status) === "verified" && !["admin", "super_admin", "processing_officer"].includes(req.user.role)) return res.status(403).json({ success: false, message: "Verified documents can only be removed by an admin or processing officer." });
    await rawDb.query(`UPDATE student_documents SET is_deleted=1, updated_at=NOW() WHERE id=? AND business_id=?`, [document.id, document.business_id]);
    await audit({ documentId: document.id, email, action: "delete", req, details: { documentTypeId: document.doc_value, fileName: document.original_file_name || document.file_path, note: document.notes || null } });
    if (document.application_id) {
      const [applications] = await rawDb.query("SELECT user_id FROM applications WHERE id=? AND is_deleted=0 LIMIT 1", [document.application_id]);
      await logApplicationActivity({
        applicationId: document.application_id, studentId: applications?.[0]?.user_id || lead?.user_id,
        actionType: "document_deleted", note: "Document deleted from application",
        performedBy: req.user.id, performedByRole: req.user.role, performedByName: req.user.name,
        metadata: { documentId: Number(document.id), documentTypeId: document.doc_value },
      });
    }
    if (lead) await logActivity({ leadId: lead.id, actionType: "document_removed", note: `Removed ${document.original_file_name || "document"}${document.notes ? ` — Note: ${document.notes}` : ""}`, performedBy: req.user.id, performedByRole: req.user.role });
    const [references] = await rawDb.query("SELECT id FROM student_documents WHERE file_path=? AND is_deleted=0 LIMIT 1", [document.file_path]);
    if (!references.length && document.file_path) {
      const fileKey = document.file_path.split("/uploads/documents/")[1];
      if (fileKey) await deleteFile(fileKey);
    }
    broadcastDocumentChanged({ documentId: document.id, leadId: lead?.id, applicationId: document.application_id, action: "deleted" });
    res.json({ success: true, message: "Document removed." });
  } catch (error) {
    console.error("Delete vault document error:", error);
    res.status(500).json({ success: false, message: "Could not remove document." });
  }
}

async function authorizedApplication(req, res, applicationId) {
  const application = await getApplication(req, applicationId);
  if (!application) {
    res.status(404).json({ success: false, message: "Application not found." });
    return null;
  }
  const email = normalizeEmail(application.student_email);
  const lead = await getLead(req, email);
  if (!(await canAccessEmail(req, email, lead))) {
    res.status(403).json({ success: false, message: "You are not allowed to access this application." });
    return null;
  }
  return { application, email, lead };
}

export async function listAvailableApplicationDocuments(req, res) {
  try {
    const target = await authorizedApplication(req, res, req.params.id);
    if (!target) return;
    const [rows] = await rawDb.query(
      `SELECT d.id, cv.name AS document_type, d.original_file_name, d.file_path, d.status,
        d.uploaded_by_role, d.created_at AS uploaded_at, d.page_range
       FROM student_documents d LEFT JOIN config_values cv ON cv.id=d.doc_value
       WHERE LOWER(TRIM(d.student_email))=? AND d.is_deleted=0
        AND NOT EXISTS (SELECT 1 FROM application_document_links x WHERE x.application_id=? AND x.document_id=d.id)
        AND d.application_id IS NULL
        AND (d.business_id = ? OR (d.business_id IS NULL AND ? IS NULL))
        AND ${businessScope(req, "d").sql}
       ORDER BY d.created_at DESC`,
      [target.email, target.application.id, target.application.business_id, target.application.business_id, ...businessScope(req, "d").params],
    );
    const [checklist] = await rawDb.query("SELECT name FROM config_values WHERE type='document_type' AND is_deleted=0");
    const required = checklist.map((row) => row.name);
    res.json({ success: true, documents: rows.map((row) => ({ ...row, status: normalizedStatus(row.status), matchesChecklist: matchesDocumentChecklist(row.document_type, required) })) });
  } catch (error) {
    console.error("Available application documents error:", error);
    res.status(500).json({ success: false, message: "Could not load available documents." });
  }
}

export async function attachApplicationDocuments(req, res) {
  let connection;
  try {
    connection = await rawDb.getConnection();
    const target = await authorizedApplication(req, res, req.params.id);
    if (!target) return;
    const documentIds = [...new Set((Array.isArray(req.body.documentIds) ? req.body.documentIds : []).map(Number).filter(Number.isInteger))];
    // Only attach profile uploads. Clone the row for this application so
    // verification/deletion in the application cannot mutate the profile file.
    const applicationIds = [Number(target.application.id)];
    if (!documentIds.length) return res.status(400).json({ success: false, message: "Select at least one document." });
    const [docs] = await rawDb.query(
      `SELECT d.id, d.student_id, d.student_email, d.application_id, d.business_id, d.doc_value,
         d.file_path, d.original_file_name, d.mime_type, d.size_bytes, d.status, d.is_received,
         d.notes, d.is_collective, d.collective_doc_ids, d.uploaded_by, d.uploaded_by_id,
         d.uploaded_by_role, d.reviewed_by, d.reviewed_at, d.page_range, d.status_history,
         cv.name AS document_type
       FROM student_documents d LEFT JOIN config_values cv ON cv.id=d.doc_value
       WHERE d.id IN (${documentIds.map(() => "?").join(",")}) AND d.is_deleted=0 AND ${businessScope(req, "d").sql}`,
      [...documentIds, ...businessScope(req, "d").params],
    );
    if (docs.length !== documentIds.length || docs.some((doc) => normalizeEmail(doc.student_email) !== target.email)) return res.status(403).json({ success: false, message: "One or more selected documents do not belong to this student." });
    if (docs.some((doc) => doc.application_id != null)) return res.status(409).json({ success: false, message: "Only profile documents can be assigned here." });
    await connection.beginTransaction();
    let attachedCount = 0;
    const newLinks = [];
    for (const document of docs) {
      const [existing] = await connection.query(
        `SELECT id FROM student_documents
         WHERE student_email=? AND business_id=? AND application_id=? AND doc_value=? AND is_deleted=0
           AND LOWER(status)<>'rejected' LIMIT 1 FOR UPDATE`,
        [target.email, target.application.business_id ?? document.business_id, target.application.id, document.doc_value],
      );
      if (existing.length) continue;
      const serializeJson = (value) => value == null ? null : typeof value === "string" ? value : JSON.stringify(value);
      const [result] = await connection.query(
        `INSERT INTO student_documents
          (student_id, student_email, application_id, business_id, doc_value, file_path,
           original_file_name, mime_type, size_bytes, status, is_received, notes, is_collective,
           collective_doc_ids, uploaded_by, uploaded_by_id, uploaded_by_role, reviewed_by,
           reviewed_at, page_range, status_history, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
        [document.student_id, document.student_email, target.application.id, target.application.business_id ?? document.business_id,
          document.doc_value, document.file_path, document.original_file_name, document.mime_type,
          document.size_bytes, document.status, document.is_received, document.notes,
          document.is_collective, serializeJson(document.collective_doc_ids), document.uploaded_by,
          document.uploaded_by_id, document.uploaded_by_role, document.reviewed_by,
          document.reviewed_at, document.page_range, serializeJson(document.status_history)],
      );
      const applicationDocumentId = result.insertId;
      await connection.query(
        `INSERT INTO application_document_links (application_id, document_id, attached_by, attached_by_role) VALUES (?, ?, ?, ?)`,
        [target.application.id, applicationDocumentId, req.user.id, req.user.role],
      );
      attachedCount += 1;
      const applicationDocument = { ...document, id: applicationDocumentId };
      newLinks.push({ applicationId: target.application.id, document: applicationDocument });
      await audit({ documentId: applicationDocumentId, email: target.email, applicationId: target.application.id, action: "attach", req, details: { sourceDocumentId: document.id }, connection });
      await logApplicationActivity({
        applicationId: target.application.id, studentId: target.application.user_id || target.lead?.user_id,
        actionType: "document_attached", note: `${document.document_type || "Document"} attached to application`,
        performedBy: req.user.id, performedByRole: req.user.role, performedByName: req.user.name,
        metadata: { documentId: Number(applicationDocumentId), sourceDocumentId: Number(document.id) }, connection,
      });
    }
    await connection.commit();
    await Promise.all(newLinks.map(({ applicationId, document }) => notifyDocumentUploaded({
      lead: target.lead,
      applicationId,
      documentId: document.id,
      docType: document.document_type || "Document",
      uploaderRole: req.user.role,
      uploaderName: req.user.name,
      uploaderId: req.user.id,
    })));
    res.json({ success: true, attachedCount, totalAttachedCount: attachedCount, applicationIds });
  } catch (error) {
    try { await connection?.rollback(); } catch {}
    console.error("Attach documents error:", error);
    res.status(500).json({ success: false, message: "Could not attach documents." });
  } finally { connection?.release(); }
}

export async function detachApplicationDocuments(req, res) {
  let connection;
  try {
    connection = await rawDb.getConnection();
    const target = await authorizedApplication(req, res, req.params.id);
    if (!target) return;
    const documentIds = [...new Set((Array.isArray(req.body.documentIds) ? req.body.documentIds : []).map(Number).filter(Number.isInteger))];
    if (!documentIds.length) return res.status(400).json({ success: false, message: "Select at least one document." });
    const [docs] = await connection.query(`SELECT id, status FROM student_documents WHERE id IN (${documentIds.map(() => "?").join(",")}) AND LOWER(TRIM(student_email))=? AND is_deleted=0 AND ${businessScope(req).sql}`, [...documentIds, target.email, ...businessScope(req).params]);
    if (docs.length !== documentIds.length) return res.status(403).json({ success: false, message: "One or more selected documents do not belong to this student." });
    if (req.user.role === "student" && docs.some((doc) => normalizedStatus(doc.status) === "verified")) return res.status(403).json({ success: false, message: "Students cannot detach verified documents." });
    await connection.beginTransaction();
    let detachedCount = 0;
    for (const doc of docs) {
      const [result] = await connection.query("DELETE FROM application_document_links WHERE application_id=? AND document_id=?", [target.application.id, doc.id]);
      if (!result.affectedRows) continue;
      detachedCount += 1;
      // Preserve the legacy fallback for shared rows: when one application is
      // detached, point the row at any remaining linked application.
      await connection.query(
        `UPDATE student_documents SET application_id=(SELECT MIN(remaining.application_id) FROM application_document_links remaining WHERE remaining.document_id=?)
         WHERE id=? AND application_id=?`, [doc.id, doc.id, target.application.id],
      );
      await logApplicationActivity({
        applicationId: target.application.id, studentId: target.application.user_id || target.lead?.user_id,
        actionType: "document_detached", note: "Document removed from application checklist",
        performedBy: req.user.id, performedByRole: req.user.role, performedByName: req.user.name,
        metadata: { documentId: Number(doc.id) }, connection,
      });
      await audit({ documentId: doc.id, email: target.email, applicationId: target.application.id, action: "detach", req, connection });
    }
    await connection.commit();
    if (detachedCount) broadcastDocumentChanged({ leadId: target.lead?.id, applicationId: target.application.id, action: "detached" });
    res.json({ success: true, detachedCount });
  } catch (error) {
    try { await connection?.rollback(); } catch {}
    console.error("Detach documents error:", error);
    res.status(500).json({ success: false, message: "Could not detach documents." });
  } finally { connection?.release(); }
}

export async function listLeadDocuments(req, res) {
  try {
    const leadScope = businessScope(req, "l");
    const [leads] = await rawDb.query(
      `SELECT l.id, l.user_id, l.business_id,
              COALESCE(NULLIF(TRIM(l.email), ''), u.email) AS email,
              u.email AS user_email
       FROM leads l LEFT JOIN users u ON u.id = l.user_id AND u.is_deleted = 0
       WHERE l.id = ? AND l.is_deleted = 0 AND ${leadScope.sql}
       LIMIT 1`,
      [req.params.id, ...leadScope.params],
    );
    const lead = leads?.[0];
    if (!lead) return res.status(404).json({ success: false, message: "Lead not found." });
    // Lead details are available to counsellors within their business. Match
    // that read access here, while keeping the requested lead ID and business
    // as the document owner so same-email records in another business cannot
    // be substituted or exposed.
    const counsellorCanViewBusinessLead = req.user?.role === "counsellor"
      && Number.isInteger(Number(req.user?.businessId))
      && Number(req.user.businessId) > 0
      && Number(lead.business_id) === Number(req.user.businessId);
    if (!counsellorCanViewBusinessLead && !(await canAccessEmail(req, normalizeEmail(lead.email), lead))) {
      return res.status(403).json({ success: false, message: "You are not allowed to access documents for this student." });
    }
    req.documentLead = lead;
    req.params.email = lead.email;
    return listVaultDocuments(req, res);
  } catch (error) {
    console.error("Lead documents error:", error);
    res.status(500).json({ success: false, message: "Could not load lead documents." });
  }
}

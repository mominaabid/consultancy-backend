import db from "../../models/mysql/index.js";
import { deleteFile, uploadVaultFile } from "../../services/fileUpload.service.js";
import { validateVaultFile } from "../../services/documentVaultRules.js";
import { logActivity } from "../../services/activityLog.service.js";
import { logApplicationActivity } from "../../services/applicationActivityLog.service.js";
import sseManager from "../../utils/sseManager.js";
import { storeNotification } from "../../utils/notificationHelper.js";
import { notifyDocumentUploaded } from "../../services/documentNotification.service.js";
import { businessScope } from "../../utils/businessScope.js";
import rawDb from "../../config/db.js";
const { Document, Lead, User, Application } = db;

async function findLeadForDocument(req, document) {
  const scope = businessScope(req, "l");
  const studentId = Number(document.student_id) || null;
  const [rows] = await rawDb.query(
    `SELECT l.* FROM leads l
       LEFT JOIN users u ON u.id = l.user_id AND u.is_deleted = 0
      WHERE l.is_deleted = 0 AND ${scope.sql}
        AND (
          l.id = ? OR l.user_id = ?
          OR LOWER(TRIM(COALESCE(NULLIF(l.email, ''), u.email))) = LOWER(TRIM(?))
          OR EXISTS (
            SELECT 1 FROM applications a
            LEFT JOIN application_document_links adl ON adl.application_id = a.id
            WHERE a.is_deleted = 0
              AND (a.id = ? OR adl.document_id = ?)
              AND (a.lead_id = l.id OR (l.user_id IS NOT NULL AND a.user_id = l.user_id))
          )
        )
      ORDER BY (l.id = ?) DESC, l.id DESC LIMIT 1`,
    [...scope.params, studentId, studentId, document.student_email || "", document.application_id || null, document.id, studentId],
  );
  return rows?.[0] || null;
}

async function canReviewDocument(req, document, lead) {
  const role = String(req.user?.role || "").toLowerCase();
  const businessId = req.user?.businessId == null ? null : Number(req.user.businessId);
  const documentBusinessId = document.business_id == null ? null : Number(document.business_id);
  const leadBusinessId = lead?.business_id == null ? null : Number(lead.business_id);
  const inBusiness = businessId == null || (documentBusinessId == null
    ? leadBusinessId === businessId
    : documentBusinessId === businessId);

  if (role === "super_admin") return true;
  if (!inBusiness) return false;
  if (role === "admin") return true;

  if (role === "counsellor") {
    const [rows] = await rawDb.query(
      "SELECT id FROM counsellors WHERE user_id = ? AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1",
      [req.user.id],
    );
    return Boolean(rows?.[0]?.id && lead && Number(lead.counsellor_id) === Number(rows[0].id));
  }

  if (role === "processing_officer") {
    const [rows] = await rawDb.query(
      "SELECT id FROM processing_officers WHERE user_id = ? AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1",
      [req.user.id],
    );
    const officerId = rows?.[0]?.id;
    if (!officerId) return false;
    if (lead && Number(lead.assigned_processing_officer_id) === Number(officerId)) return true;

    const scope = businessScope(req, "a");
    const [applications] = await rawDb.query(
      `SELECT 1 FROM applications a
       LEFT JOIN application_document_links adl ON adl.application_id = a.id
       WHERE a.is_deleted = 0 AND ${scope.sql} AND a.processing_officer_id = ?
         AND (a.id = ? OR adl.document_id = ?)
         AND (? IS NULL OR a.lead_id = ? OR a.user_id = ?)
       LIMIT 1`,
      [...scope.params, officerId, document.application_id || null, document.id, lead?.id ?? null, lead?.id ?? null, lead?.user_id ?? null],
    );
    return applications.length > 0;
  }

  return false;
}

export async function getAllDocuments(req, res) {
  try {
    // ✅ Rewritten with raw SQL: lead.counsellor_id stores the COUNSELLORS-table
    // record ID, so we must resolve the logged-in counsellor's own record ID
    // before filtering (comparing req.user.id here always failed / crashed,
    // since db.Sequelize is null in this project's model layer).
    if (req.user.role === "counsellor") {
      const [counsellorRows] = await rawDb.query(
        'SELECT id FROM counsellors WHERE user_id = ? AND is_deleted = 0 LIMIT 1',
        [req.user.id]
      );
      const counsellorRecordId = counsellorRows?.[0]?.id;

      if (!counsellorRecordId) {
        return res.json([]);
      }

      const [rows] = await rawDb.query(
        `SELECT d.*, 
                l.name AS student_name, 
                COALESCE(NULLIF(l.email, ''), u.email, d.student_email) AS student_email,
                cv.name AS doc_type_name
         FROM student_documents d
         LEFT JOIN leads l ON (l.id = d.student_id OR l.user_id = d.student_id) AND l.is_deleted = 0
         LEFT JOIN users u ON u.id = l.user_id AND u.is_deleted = 0
         LEFT JOIN config_values cv ON cv.id = d.doc_value
         WHERE d.is_deleted = 0 AND EXISTS (
           SELECT 1 FROM leads access_lead
           LEFT JOIN users access_user ON access_user.id=access_lead.user_id AND access_user.is_deleted=0
           WHERE access_lead.is_deleted=0 AND access_lead.counsellor_id=?
             AND (
               d.business_id=access_lead.business_id
               OR (d.business_id IS NULL AND (
                 d.student_id=access_lead.id
                 OR (access_lead.user_id IS NOT NULL AND d.student_id=access_lead.user_id)
                 OR EXISTS (
                   SELECT 1 FROM applications a
                   WHERE a.is_deleted=0
                     AND (a.business_id=access_lead.business_id OR a.business_id IS NULL)
                     AND (a.lead_id=access_lead.id OR (access_lead.user_id IS NOT NULL AND a.user_id=access_lead.user_id))
                     AND (a.id=d.application_id OR EXISTS (
                       SELECT 1 FROM application_document_links adl
                       WHERE adl.application_id=a.id AND adl.document_id=d.id
                     ))
                 )
               ))
             )
             AND (
               d.student_id=access_lead.id
               OR (access_lead.user_id IS NOT NULL AND d.student_id=access_lead.user_id)
               OR LOWER(TRIM(d.student_email))=LOWER(TRIM(COALESCE(NULLIF(access_lead.email,''), access_user.email)))
               OR (access_user.email IS NOT NULL AND LOWER(TRIM(d.student_email))=LOWER(TRIM(access_user.email)))
               OR EXISTS (
                 SELECT 1 FROM applications a
                 WHERE a.is_deleted=0
                   AND (a.business_id=access_lead.business_id OR a.business_id IS NULL)
                   AND (a.lead_id=access_lead.id OR (access_lead.user_id IS NOT NULL AND a.user_id=access_lead.user_id))
                   AND (a.id=d.application_id OR EXISTS (
                     SELECT 1 FROM application_document_links adl
                     WHERE adl.application_id=a.id AND adl.document_id=d.id
                   ))
               )
             )
         )
         ORDER BY d.created_at DESC`,
        [counsellorRecordId]
      );
      return res.json(rows);
    }

    // ✅ Processing officer: scope to documents on applications assigned to
    // them (via applications.processing_officer_id), same authorization
    // model used in uploadForStudent below. Without this branch, a PO would
    // fall through to the "see everything" branch below and receive every
    // document in the system — a data leak.
    if (req.user.role === "processing_officer") {
      const [officerRows] = await rawDb.query(
        'SELECT id FROM processing_officers WHERE user_id = ? AND is_deleted = 0 LIMIT 1',
        [req.user.id]
      );
      const officerRecordId = officerRows?.[0]?.id;

      if (!officerRecordId) {
        return res.json([]);
      }

      const [rows] = await rawDb.query(
        `SELECT d.*,
                l.name AS student_name,
                COALESCE(NULLIF(l.email, ''), u.email, d.student_email) AS student_email,
                cv.name AS doc_type_name,
                COALESCE((
                  SELECT JSON_ARRAYAGG(adl.application_id)
                  FROM application_document_links adl
                  WHERE adl.document_id = d.id
                ), JSON_ARRAY()) AS application_ids
         FROM student_documents d
         LEFT JOIN leads l ON (l.id = d.student_id OR l.user_id = d.student_id) AND l.is_deleted = 0
         LEFT JOIN users u ON u.id = l.user_id AND u.is_deleted = 0
         LEFT JOIN config_values cv ON cv.id = d.doc_value
         WHERE d.is_deleted = 0
           AND EXISTS (
             SELECT 1
             FROM leads access_lead
             LEFT JOIN users access_user
               ON access_user.id = access_lead.user_id AND access_user.is_deleted = 0
             WHERE access_lead.is_deleted = 0
               AND (
                 d.student_id = access_lead.id
                 OR (access_lead.user_id IS NOT NULL AND d.student_id=access_lead.user_id)
                 OR LOWER(TRIM(d.student_email)) = LOWER(TRIM(COALESCE(NULLIF(access_lead.email, ''), access_user.email)))
                 OR (access_user.email IS NOT NULL AND LOWER(TRIM(d.student_email))=LOWER(TRIM(access_user.email)))
                 OR EXISTS (
                   SELECT 1 FROM applications owned_app
                   WHERE owned_app.is_deleted=0
                     AND (owned_app.business_id=access_lead.business_id OR owned_app.business_id IS NULL)
                     AND (owned_app.lead_id=access_lead.id OR (access_lead.user_id IS NOT NULL AND owned_app.user_id=access_lead.user_id))
                     AND (owned_app.id=d.application_id OR EXISTS (
                       SELECT 1 FROM application_document_links adl
                       WHERE adl.application_id=owned_app.id AND adl.document_id=d.id
                     ))
                 )
               )
               AND (
                 d.business_id=access_lead.business_id
                 OR (d.business_id IS NULL AND (
                   d.student_id=access_lead.id
                   OR (access_lead.user_id IS NOT NULL AND d.student_id=access_lead.user_id)
                   OR EXISTS (
                     SELECT 1 FROM applications owned_app
                     WHERE owned_app.is_deleted=0
                       AND (owned_app.business_id=access_lead.business_id OR owned_app.business_id IS NULL)
                       AND (owned_app.lead_id=access_lead.id OR (access_lead.user_id IS NOT NULL AND owned_app.user_id=access_lead.user_id))
                       AND (owned_app.id=d.application_id OR EXISTS (
                         SELECT 1 FROM application_document_links adl
                         WHERE adl.application_id=owned_app.id AND adl.document_id=d.id
                       ))
                   )
                 ))
               )
               AND (
                 access_lead.assigned_processing_officer_id = ?
                 OR EXISTS (
                   SELECT 1 FROM applications a
                   WHERE a.is_deleted = 0
                     AND a.processing_officer_id = ?
                     AND (a.lead_id = access_lead.id OR (access_lead.user_id IS NOT NULL AND a.user_id = access_lead.user_id))
                 )
               )
           )
         ORDER BY d.created_at DESC`,
        [officerRecordId, officerRecordId]
      );
      return res.json((rows || []).map((row) => ({
        ...row,
        application_ids: typeof row.application_ids === "string"
          ? JSON.parse(row.application_ids)
          : row.application_ids,
      })));
    }

    // Admins are limited to their business; Super Admin remains tenant-wide.
    const scope = businessScope(req, "d");
    const [rows] = await rawDb.query(
      `SELECT d.*, 
              l.name AS student_name, 
              COALESCE(NULLIF(l.email, ''), u.email, d.student_email) AS student_email,
              cv.name AS doc_type_name
       FROM student_documents d
       LEFT JOIN leads l ON (l.id = d.student_id OR l.user_id = d.student_id) AND l.is_deleted = 0
       LEFT JOIN users u ON u.id = l.user_id AND u.is_deleted = 0
       LEFT JOIN config_values cv ON cv.id = d.doc_value
       WHERE d.is_deleted = 0 AND ${scope.sql}
       ORDER BY d.created_at DESC`,
      scope.params
    );
    res.json(rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: error.message });
  }
}

export async function verifyDocument(req, res) {
  try {
    const documentId = req.params.id;

    // ✅ Get document
    const [docRows] = await rawDb.query(
      'SELECT * FROM student_documents WHERE id = ? AND is_deleted = 0',
      [documentId]
    );

    if (!docRows || docRows.length === 0) {
      return res.status(404).json({ message: "Document not found" });
    }

    const document = docRows[0];
    const lead = await findLeadForDocument(req, document);
    if (!(await canReviewDocument(req, document, lead))) {
      return res.status(404).json({ message: "Document not found" });
    }

    await rawDb.query(
      `UPDATE student_documents
       SET status = 'verified', reviewed_by = ?, reviewed_at = NOW(), updated_at = NOW()
       WHERE id = ?`,
      [req.user.id, documentId]
    );
    await rawDb.query(
      `INSERT INTO document_audit_logs (document_id, student_email, application_id, action, user_id, user_role)
       VALUES (?, LOWER(TRIM(?)), ?, 'verify', ?, ?)`,
      [documentId, document.student_email || lead?.email || "", document.application_id || null, req.user.id, req.user.role],
    );
    if (document.application_id) {
      const [apps] = await rawDb.query("SELECT user_id FROM applications WHERE id=? AND is_deleted=0 LIMIT 1", [document.application_id]);
      await logApplicationActivity({
        applicationId: document.application_id, studentId: apps?.[0]?.user_id || lead?.user_id,
        actionType: "document_verified", note: "Document verified",
        performedBy: req.user.id, performedByRole: req.user.role, performedByName: req.user.name,
        metadata: { documentId: Number(documentId), documentTypeId: document.doc_value },
      });
    }

    // ✅ Send notification
    if (lead && lead.user_id) {
      const [docTypeRows] = await rawDb.query(
        'SELECT name FROM config_values WHERE id = ? AND type = "document_type" AND is_deleted = 0 LIMIT 1',
        [document.doc_value]
      );
      const docTypeName = docTypeRows?.[0]?.name || "document";
      const docTypeLabel = String(docTypeName)
        .replace(/_/g, " ")
        .replace(/\b\w/g, (l) => l.toUpperCase());

      const message = `Your document (${docTypeLabel}) has been verified.`;
      const notification = String(lead.user_id) === String(req.user.id) ? null : await storeNotification(
        lead.user_id, "document_verified", message,
        { documentId: parseInt(documentId), applicationId: document.application_id, docType: docTypeName, reviewerId: req.user.id },
      );
      if (notification) sseManager.sendToUser(lead.user_id, {
        id: notification.id,
        type: "document_verified",
        documentId: parseInt(documentId),
        applicationId: document.application_id,
        leadId: lead.id,
        message,
        timestamp: new Date().toISOString(),
      });
    }

    res.json({ success: true, message: "Document verified successfully" });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: error.message });
  }
}

export async function rejectDocument(req, res) {
  try {
    const documentId = req.params.id;
    const { reason } = req.body;

    // ✅ Get document
    const [docRows] = await rawDb.query(
      'SELECT * FROM student_documents WHERE id = ? AND is_deleted = 0',
      [documentId]
    );

    if (!docRows || docRows.length === 0) {
      return res.status(404).json({ message: "Document not found" });
    }

    const document = docRows[0];
    const lead = await findLeadForDocument(req, document);
    if (!(await canReviewDocument(req, document, lead))) {
      return res.status(404).json({ message: "Document not found" });
    }

    await rawDb.query(
      `UPDATE student_documents 
       SET status = 'rejected', rejection_reason = ?, reviewed_by = ?, reviewed_at = NOW(), updated_at = NOW() 
       WHERE id = ?`,
      [reason || null, req.user.id, documentId]
    );
    await rawDb.query(
      `INSERT INTO document_audit_logs (document_id, student_email, application_id, action, user_id, user_role, details)
       VALUES (?, LOWER(TRIM(?)), ?, 'reject', ?, ?, JSON_OBJECT('reason', ?))`,
      [documentId, document.student_email || lead?.email || "", document.application_id || null, req.user.id, req.user.role, reason || null],
    );
    if (document.application_id) {
      const [apps] = await rawDb.query("SELECT user_id FROM applications WHERE id=? AND is_deleted=0 LIMIT 1", [document.application_id]);
      await logApplicationActivity({
        applicationId: document.application_id, studentId: apps?.[0]?.user_id || lead?.user_id,
        actionType: "document_rejected", note: `Document rejected${reason ? `: ${reason}` : ""}`,
        performedBy: req.user.id, performedByRole: req.user.role, performedByName: req.user.name,
        metadata: { documentId: Number(documentId), documentTypeId: document.doc_value, reason: reason || null },
      });
    }

    // ✅ Send notification
    if (lead && lead.user_id) {
      const [docTypeRows] = await rawDb.query(
        'SELECT name FROM config_values WHERE id = ? AND type = "document_type" AND is_deleted = 0 LIMIT 1',
        [document.doc_value]
      );
      const docTypeName = docTypeRows?.[0]?.name || "document";
      const docTypeLabel = String(docTypeName)
        .replace(/_/g, " ")
        .replace(/\b\w/g, (l) => l.toUpperCase());

      const message = `Your document (${docTypeLabel}) was rejected. Reason: ${reason || "No reason provided"}`;
      const notification = String(lead.user_id) === String(req.user.id) ? null : await storeNotification(
        lead.user_id, "document_rejected", message,
        { documentId: parseInt(documentId), applicationId: document.application_id, docType: docTypeName, rejectionReason: reason || null, reviewerId: req.user.id },
      );
      if (notification) sseManager.sendToUser(lead.user_id, {
        id: notification.id,
        type: "document_rejected",
        documentId: parseInt(documentId),
        applicationId: document.application_id,
        leadId: lead.id,
        message,
        timestamp: new Date().toISOString(),
      });
    }

    res.json({ success: true, message: "Document rejected successfully" });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: error.message });
  }
}
export async function uploadForStudent(req, res) {
  try {
    const { 
      student_email, 
      application_id, 
      doc_type, 
      notes,
      is_received,
      is_collective,
      collective_doc_ids
    } = req.body;
    const file = req.file;
    const userRole = req.user.role;
    const userId = req.user.id;

    if (!file) {
      return res.status(400).json({ message: "No file uploaded" });
    }
    const validationMessage = validateVaultFile(file, false);
    if (validationMessage) return res.status(400).json({ message: validationMessage });
    if (!application_id) {
      return res.status(400).json({ message: "Application ID is required" });
    }
    if (!doc_type) {
      return res.status(400).json({ message: "Document type is required" });
    }

    // ✅ Get lead using raw SQL
    let lead;
    if (userRole === "admin") {
      const [leadRows] = await rawDb.query(
        'SELECT * FROM leads WHERE email = ? AND is_deleted = 0',
        [student_email]
      );
      lead = leadRows?.[0];
    } else if (userRole === "processing_officer") {
      // A processing officer's access is scoped to applications assigned to
      // them, not a counsellor_id relationship — resolve via the
      // application's own lead_id and ownership instead.
      const [officerRows] = await rawDb.query(
        'SELECT id FROM processing_officers WHERE user_id = ? AND is_deleted = 0 LIMIT 1',
        [userId]
      );
      const officerRecordId = officerRows?.[0]?.id;

      if (!officerRecordId) {
        return res.status(403).json({ message: "Student not found or not accessible" });
      }

      const [ownedAppRows] = await rawDb.query(
        'SELECT lead_id FROM applications WHERE id = ? AND processing_officer_id = ? AND is_deleted = 0',
        [parseInt(application_id), officerRecordId]
      );
      const ownedLeadId = ownedAppRows?.[0]?.lead_id;

      if (!ownedLeadId) {
        return res.status(403).json({ message: "This application is not assigned to you" });
      }

      const [leadRows] = await rawDb.query(
        'SELECT * FROM leads WHERE id = ? AND is_deleted = 0',
        [ownedLeadId]
      );
      lead = leadRows?.[0];
    } else {
      // Resolve counsellor's own record ID from their logged-in user ID
      const [counsellorRows] = await rawDb.query(
        'SELECT id FROM counsellors WHERE user_id = ? AND is_deleted = 0 LIMIT 1',
        [userId]
      );
      const counsellorRecordId = counsellorRows?.[0]?.id;

      if (!counsellorRecordId) {
        return res.status(403).json({ message: "Student not found or not accessible" });
      }

      const [leadRows] = await rawDb.query(
        'SELECT * FROM leads WHERE email = ? AND counsellor_id = ? AND is_deleted = 0',
        [student_email, counsellorRecordId]
      );
      lead = leadRows?.[0];
    }

    if (!lead) {
      return res
        .status(403)
        .json({ message: "Student not found or not accessible" });
    }

   

    // ✅ Get doc_type ID from config_values
 // ✅ Get doc_type ID from config_values
const [configRows] = await rawDb.query(
  `SELECT id FROM config_values 
   WHERE type = "document_type" 
   AND (LOWER(name) = LOWER(?) OR LOWER(REPLACE(name, ' ', '_')) = LOWER(?))
   AND business_id = ? AND is_active = 1 AND is_deleted = 0`,
  [doc_type, doc_type, lead.business_id]
);

if (!configRows || configRows.length === 0) {
  return res.status(400).json({ message: "Invalid document type" });
}

const docValueId = configRows[0].id;

    const [existingVaultDocs] = await rawDb.query(
      `SELECT cv.name FROM student_documents d LEFT JOIN config_values cv ON cv.id=d.doc_value
       WHERE LOWER(TRIM(d.student_email))=LOWER(TRIM(?)) AND d.doc_value=? AND d.business_id=? AND d.is_deleted=0
        AND LOWER(d.status) NOT IN ('rejected')
        AND (d.application_id=? OR EXISTS (
          SELECT 1 FROM application_document_links adl
          WHERE adl.application_id=? AND adl.document_id=d.id
        )) LIMIT 1`,
      [lead.email, docValueId, lead.business_id, Number(application_id), Number(application_id)],
    );
    if (existingVaultDocs?.[0]) {
      return res.status(409).json({ message: `Remove the previous ${existingVaultDocs[0].name || doc_type} first, then add the new one.` });
    }

    // ✅ Check application exists using raw SQL
    const [appRows] = await rawDb.query(
      'SELECT * FROM applications WHERE id = ? AND lead_id = ? AND is_deleted = 0',
      [parseInt(application_id), lead.id]
    );

    if (!appRows || appRows.length === 0) {
      return res
        .status(404)
        .json({ message: "Application not found for this student" });
    }

    const application = appRows[0];

    // Upload file
    const { fileUrl, fileMime, fileSize, originalName } = await uploadVaultFile(file, lead.email, doc_type);

    // ✅ Determine status: if admin/counsellor AND is_received is true → verified
    let status = 'pending';
    const isAdminOrCounsellor = ["admin", "super_admin", "counsellor", "processing_officer"].includes(userRole);
    
    if (isAdminOrCounsellor && is_received === 'true') {
      status = 'verified';
    } else if (isAdminOrCounsellor) {
      status = 'pending'; // Admin uploaded but didn't mark as received
    }

    // ✅ Handle collective vs single document
    let isCollective = 0;
    let collectiveDocIds = null;
    
    if (is_collective === 'true' && collective_doc_ids) {
      isCollective = 1;
      collectiveDocIds = collective_doc_ids; // JSON array
    }

    // ✅ Insert document
  // ✅ Insert document
    const [docResult] = await rawDb.query(
      `INSERT INTO student_documents 
        (student_id, student_email, application_id, business_id, doc_value, file_path, original_file_name, mime_type, size_bytes, status,
         uploaded_by, uploaded_by_id, uploaded_by_role, notes,
         is_collective, collective_doc_ids, is_received,
         created_at, updated_at) 
       VALUES (?, LOWER(TRIM(?)), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
      [
        lead.id,
        lead.email,
        parseInt(application_id),
        lead.business_id,
        docValueId,
        fileUrl,
        originalName,
        fileMime,
        fileSize,
        status,
        userRole,
        userId,
        userRole,
        notes || null,
        isCollective,
        collectiveDocIds,
        isAdminOrCounsellor && is_received === 'true' ? 1 : 0,
      ]
    );

    const documentId = docResult.insertId;
    await rawDb.query(
      "INSERT IGNORE INTO application_document_links (application_id, document_id, attached_by, attached_by_role) VALUES (?, ?, ?, ?)",
      [parseInt(application_id), documentId, userId, userRole],
    );
    await rawDb.query(
      `INSERT INTO document_audit_logs (document_id, student_email, application_id, action, user_id, user_role, details)
       VALUES (?, LOWER(TRIM(?)), ?, 'upload', ?, ?, JSON_OBJECT('documentType', ?))`,
      [documentId, lead.email, parseInt(application_id), userId, userRole, doc_type],
    );

    // ✅ Log activity
    await rawDb.query(
      `INSERT INTO lead_activity_logs
        (lead_id, action_type, note, user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, NOW(), NOW())`,
      [
        lead.id,
        'document_shared',
        `${userRole} uploaded ${doc_type} document for ${lead.name}`,
        userId,
      ]
    );

    await logApplicationActivity({
      applicationId: parseInt(application_id),
      studentId: lead.user_id,
      actionType: "document_uploaded",
      note: `${doc_type.replace(/_/g, " ")} document uploaded`,
      performedBy: userId,
      performedByRole: userRole,
      performedByName: req.user.name,
    });

    await notifyDocumentUploaded({
      lead,
      applicationId: parseInt(application_id),
      documentId,
      docType: doc_type,
      uploaderRole: userRole,
      uploaderName: req.user.name,
      uploaderId: req.user.id,
    });

    // ✅ Get the created document with doc_type_name
    const [docRows] = await rawDb.query(
      `SELECT d.*, cv.name as doc_type_name 
       FROM student_documents d
       LEFT JOIN config_values cv ON d.doc_value = cv.id
       WHERE d.id = ?`,
      [documentId]
    );

    res.status(201).json({
      success: true,
      message: "Document uploaded and shared successfully",
      document: docRows[0],
    });
  } catch (error) {
    console.error("Upload error:", error);
    res.status(500).json({
      success: false,
      message: error.message || "Failed to upload document",
    });
  }
}

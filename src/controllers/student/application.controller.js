import rawDb from "../../config/db.js";
import { uploadVaultFile } from "../../services/fileUpload.service.js";
import { validateVaultFile } from "../../services/documentVaultRules.js";
import { notifyDocumentUploaded } from "../../services/documentNotification.service.js";

// ✅ Helper: resolve the logged-in student's lead record
async function getLeadForUser(userId) {
  const [leadRows] = await rawDb.query(
    "SELECT * FROM leads WHERE user_id = ? AND is_deleted = 0",
    [userId]
  );
  return leadRows?.[0] || null;
}

async function getLeadIdsForUser(userId, userName, userEmail, businessId) {
  const values = [userId];
  const conditions = ["user_id = ?"];

  if (userEmail) {
    conditions.push("LOWER(TRIM(email)) = LOWER(TRIM(?))");
    values.push(userEmail);
  }

  const [leadRows] = await rawDb.query(
    `SELECT id FROM leads WHERE is_deleted = 0 AND business_id = ? AND (${conditions.join(" OR ")})`,
    [...values, Number(businessId)]
  );

  return (leadRows || []).map((row) => row.id);
}

// ✅ GET /student/applications - student sees their own applications
// ✅ GET /student/applications - student sees their own applications
export const getMyApplications = async (req, res) => {
  try {
    const userId = req.user.id;
    const lead = await getLeadForUser(userId);
    const leadId = lead?.id || null;
    const leadIds = await getLeadIdsForUser(userId, req.user?.name, req.user?.email, req.user.businessId);
    const leadIdList = [...new Set([leadId, ...leadIds].filter(Boolean))];

    const query = `
      SELECT
        a.id,
        a.lead_id,
        a.user_id,
        a.country_id,
        a.city_id,
        a.university_id,
        a.course_id,
        u.name AS target_university,
        cv.name AS course,
        c.name AS target_country,
        a.deadline,
        a.status,
        a.consultancy_fee,
        a.counsellor_notes,
        a.created_at,
        COALESCE(
          (SELECT JSON_ARRAYAGG(
            JSON_OBJECT(
              'id', d.id,
              'application_id', d.application_id,
              'doc_type', dcv.name,
              'doc_type_id', d.doc_value,
              'file_path', d.file_path,
              'file_url', d.file_path,
              'status', d.status,
              'submitted_at', d.created_at,
              'created_at', d.created_at,
              'reviewed_at', d.reviewed_at,
              'rejection_reason', d.rejection_reason,
              'notes', d.notes,
              'uploaded_by', d.uploaded_by
            )
          )
          FROM student_documents d
          LEFT JOIN config_values dcv ON d.doc_value = dcv.id
          WHERE (d.application_id = a.id OR EXISTS (
            SELECT 1 FROM application_document_links adl WHERE adl.application_id = a.id AND adl.document_id = d.id
          )) AND d.is_deleted = 0
          ), JSON_ARRAY()
        ) AS documents
      FROM applications a
      LEFT JOIN universities u ON a.university_id = u.id
      LEFT JOIN countries c ON a.country_id = c.id
      LEFT JOIN config_values cv ON a.course_id = cv.id
      WHERE a.is_deleted = 0 AND (
        a.user_id = ? OR ${leadIdList.length > 0 ? `a.lead_id IN (${leadIdList.map(() => '?').join(',')})` : '0'}
      )
      ORDER BY a.created_at DESC
    `;

    const [rows] = await rawDb.query(query, [userId, ...leadIdList]);

    const applications = rows.map((app) => {
      let documents = [];
      if (app.documents) {
        documents =
          typeof app.documents === "string"
            ? JSON.parse(app.documents)
            : app.documents;
        documents = Array.isArray(documents)
          ? documents.filter((d) => d && d.id)
          : [];
      }
      return { ...app, documents };
    });

    res.json({ success: true, applications });
  } catch (error) {
    console.error("Error fetching student applications:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch applications",
      error: error.message,
    });
  }
};

// ✅ GET /student/documents?application_id=X - student sees docs for one application
export const getMyDocuments = async (req, res) => {
  try {
    const { application_id } = req.query;

    if (!application_id) {
      return res.status(400).json({
        success: false,
        message: "application_id is required",
      });
    }

    const lead = await getLeadForUser(req.user.id);
    if (!lead) {
      return res.json({ success: true, documents: [] });
    }

    // ✅ Ownership check - application must belong to this student
    const [appRows] = await rawDb.query(
      "SELECT id FROM applications WHERE id = ? AND lead_id = ? AND is_deleted = 0",
      [application_id, lead.id]
    );

    if (!appRows || appRows.length === 0) {
      return res.status(403).json({
        success: false,
        message: "Application not found or not yours",
      });
    }

    const [docs] = await rawDb.query(
      `SELECT
         d.id,
         d.application_id,
         dcv.name AS doc_type,
         d.doc_value AS doc_type_id,
         d.file_path,
         d.file_path AS file_url,
         d.status,
         d.created_at AS submitted_at,
         d.created_at,
         d.reviewed_at,
         d.rejection_reason,
         d.notes,
         d.uploaded_by
       FROM student_documents d
       LEFT JOIN config_values dcv ON d.doc_value = dcv.id
       WHERE (d.application_id = ? OR EXISTS (
         SELECT 1 FROM application_document_links adl WHERE adl.application_id=? AND adl.document_id=d.id
       )) AND d.is_deleted = 0
       ORDER BY d.created_at DESC`,
      [application_id, application_id]
    );

    res.json({ success: true, documents: docs || [] });
  } catch (error) {
    console.error("Error fetching student documents:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch documents",
      error: error.message,
    });
  }
};

// ✅ POST /student/documents/upload - student uploads for their OWN application
export const uploadDocument = async (req, res) => {
  try {
    const { application_id, doc_type, notes } = req.body;
    const file = req.file;
    const userId = req.user.id;

    if (!file) {
      return res.status(400).json({ success: false, message: "No file uploaded" });
    }
    const fileError = validateVaultFile(file, false);
    if (fileError) return res.status(400).json({ success: false, message: fileError });
    if (!application_id) {
      return res.status(400).json({ success: false, message: "application_id is required" });
    }
    if (!doc_type) {
      return res.status(400).json({ success: false, message: "Document type is required" });
    }

    const lead = await getLeadForUser(userId);
    if (!lead) {
      return res.status(403).json({
        success: false,
        message: "Student record not found for this account",
      });
    }

    // ✅ Ownership check - application must be theirs
    const [appRows] = await rawDb.query(
      "SELECT * FROM applications WHERE id = ? AND lead_id = ? AND is_deleted = 0",
      [parseInt(application_id), lead.id]
    );

    if (!appRows || appRows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Application not found or not yours",
      });
    }

    // ✅ Resolve doc_type name -> config_values id (same lookup as counsellor upload)
    const [configRows] = await rawDb.query(
      'SELECT id FROM config_values WHERE type = "document_type" AND LOWER(name) = LOWER(?) AND business_id = ? AND is_active = 1 AND is_deleted = 0',
      [doc_type, lead.business_id]
    );

    if (!configRows || configRows.length === 0) {
      return res.status(400).json({ success: false, message: "Invalid document type" });
    }

    const docValueId = configRows[0].id;

    const [activeVaultDocs] = await rawDb.query(
      `SELECT d.id, cv.name FROM student_documents d LEFT JOIN config_values cv ON cv.id=d.doc_value
       WHERE LOWER(TRIM(d.student_email))=LOWER(TRIM(?)) AND d.doc_value=? AND d.business_id=? AND d.is_deleted=0
        AND LOWER(d.status) NOT IN ('rejected')
        AND (d.application_id=? OR EXISTS (
          SELECT 1 FROM application_document_links adl
          WHERE adl.application_id=? AND adl.document_id=d.id
        )) LIMIT 1`,
      [lead.email, docValueId, lead.business_id, Number(application_id), Number(application_id)],
    );
    if (activeVaultDocs?.[0]) {
      return res.status(409).json({ success: false, message: `Remove the previous ${activeVaultDocs[0].name || doc_type} first, then add the new one.` });
    }

    const { fileUrl, fileMime, fileSize, originalName } = await uploadVaultFile(file, lead.email, doc_type);

    // ✅ Student uploads go in as 'pending' — NOT auto-verified like counsellor uploads
    const [result] = await rawDb.query(
      `INSERT INTO student_documents
        (student_id, student_email, application_id, business_id, doc_value, file_path, original_file_name, mime_type, size_bytes,
         status, uploaded_by, uploaded_by_id, uploaded_by_role, notes, created_at, updated_at)
       VALUES (?, LOWER(TRIM(?)), ?, ?, ?, ?, ?, ?, ?, 'pending', 'student', ?, 'student', ?, NOW(), NOW())`,
      [lead.id, lead.email, parseInt(application_id), lead.business_id, docValueId, fileUrl, originalName, fileMime, fileSize, userId, notes || null]
    );

    const documentId = result.insertId;
    await rawDb.query(
      `INSERT IGNORE INTO application_document_links (application_id, document_id, attached_by, attached_by_role)
       VALUES (?, ?, ?, 'student')`,
      [parseInt(application_id), documentId, userId],
    );
    await rawDb.query(
      `INSERT INTO document_audit_logs (document_id, student_email, application_id, action, user_id, user_role, details)
       VALUES (?, LOWER(TRIM(?)), ?, 'upload', ?, 'student', JSON_OBJECT('documentType', ?))`,
      [documentId, lead.email, parseInt(application_id), userId, doc_type],
    );

    await rawDb.query(
      `INSERT INTO lead_activity_logs
        (lead_id, action_type, note, user_id, created_at, updated_at)
       VALUES (?, 'document_uploaded', ?, ?, NOW(), NOW())`,
      [lead.id, `Student uploaded ${doc_type} document`, userId]
    );

    await notifyDocumentUploaded({
      lead,
      applicationId: parseInt(application_id),
      documentId,
      docType: doc_type,
      uploaderRole: req.user.role,
      uploaderName: req.user.name || lead.name,
      uploaderId: req.user.id,
    });

    const [docRows] = await rawDb.query(
      "SELECT * FROM student_documents WHERE id = ?",
      [documentId]
    );

    res.status(201).json({
      success: true,
      message: "Document uploaded successfully",
      document: docRows[0],
    });
  } catch (error) {
    console.error("Student upload error:", error);
    res.status(500).json({
      success: false,
      message: error.message || "Failed to upload document",
    });
  }
};

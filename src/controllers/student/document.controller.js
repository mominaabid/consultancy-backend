// src/controllers/student/document.controller.js

import rawDb from "../../config/db.js";
import { uploadVaultFile, deleteFile } from "../../services/fileUpload.service.js";
import { validateVaultFile, normalizeEmail } from "../../services/documentVaultRules.js";
import { logActivity } from "../../services/activityLog.service.js";
import { logApplicationActivity } from "../../services/applicationActivityLog.service.js";
import { broadcastDocumentChanged, notifyDocumentReviewed, notifyDocumentUploaded } from "../../services/documentNotification.service.js";

const ALLOWED_MIMES = [
  "image/jpeg",
  "image/png",
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
];
const MAX_SIZE = 5 * 1024 * 1024;

async function getLeadForUser(userId, userEmail, businessId) {
  const normalizedBusinessId = Number(businessId);
  if (!Number.isSafeInteger(normalizedBusinessId) || normalizedBusinessId < 1) {
    throw new Error("A valid business context is required to look up student documents.");
  }
  const [leadRows] = await rawDb.query(
    "SELECT * FROM leads WHERE (user_id = ? OR LOWER(TRIM(email)) = LOWER(TRIM(?))) AND business_id = ? AND is_deleted = 0 LIMIT 1",
    [userId, userEmail, normalizedBusinessId],
  );
  return leadRows?.[0] || null;
}

// ============================================
// ✅ 1. GET DOCUMENT TYPES (For Dynamic Dropdown)
// ============================================
export async function getDocumentTypes(req, res) {
  try {
    const businessId = Number(req.user?.businessId ?? req.query.businessId);
    if (!Number.isInteger(businessId) || businessId < 1) {
      return res.json({ success: true, data: [] });
    }
    const [types] = await rawDb.query(
      `SELECT 
        id, 
        name, 
        type, 
        value, 
        is_active 
       FROM config_values 
       WHERE type = 'document_type' 
       AND is_deleted = 0 
       AND is_active = 1
       AND business_id = ?
       ORDER BY name ASC`
      , [businessId]
    );

    // Format for frontend
    const formattedTypes = types.map((t) => ({
      id: t.id,
      name: t.name,
      label: t.name,
      key: t.name.toLowerCase().replace(/\s+/g, "_"),
      is_active: t.is_active !== 0,
    }));

    res.json({
      success: true,
      data: formattedTypes,
    });
  } catch (error) {
    console.error("Get document types error:", error);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
}

// ============================================
// ✅ 2. GET STUDENTS WITH APPLICATIONS & DOCUMENTS
// ============================================
export async function getStudentsWithApplications(req, res) {
  try {
    const role = req.user.role;

    let students = [];

    // If admin, get all students
    if (role === "admin") {
      const [allStudents] = await rawDb.query(
        `SELECT 
          l.id,
          l.user_id,
          l.name,
          l.email,
          l.phone,
          l.status,
          l.created_at
         FROM leads l
         WHERE l.is_deleted = 0
         ORDER BY l.created_at DESC`
      );
      students = allStudents;
    } else {
      // ✅ Resolve counsellor's own record ID from their logged-in user ID
      const [counsellorRows] = await rawDb.query(
        "SELECT id FROM counsellors WHERE user_id = ? AND is_deleted = 0 LIMIT 1",
        [req.user.id]
      );
      const counsellorId = counsellorRows?.[0]?.id;

      if (!counsellorId) {
        return res.json({ success: true, students: [] });
      }

      // Counsellor gets assigned students
      const [assignedStudents] = await rawDb.query(
        `SELECT 
          l.id,
          l.user_id,
          l.name,
          l.email,
          l.phone,
          l.status,
          l.created_at
         FROM leads l
         WHERE l.counsellor_id = ? 
         AND l.is_deleted = 0
         ORDER BY l.created_at DESC`,
        [counsellorId]
      );
      students = assignedStudents;
    }

   

    // For each student, get their applications and documents
    const result = [];
    for (const student of students) {
      const [applications] = await rawDb.query(
        `SELECT 
          a.id,
          a.target_university,
          a.course,
          a.target_country,
          a.deadline,
          a.status,
          a.created_at,
          a.consultancy_fee,
          a.study_level,
          a.grades_cgpa,
          a.english_proficiency_test,
          a.english_test_overall_score,
          a.counselor_notes,
          a.full_name,
          a.email,
          a.phone
         FROM applications a
         WHERE a.lead_id = ? 
         AND a.is_deleted = 0
         ORDER BY a.created_at DESC`,
        [student.id]
      );

      // For each application, get documents
      for (const app of applications) {
        const [documents] = await rawDb.query(
          `SELECT 
            d.id,
            d.doc_value,
            cv.name as doc_type,
            cv.name as doc_type_name,
            d.file_path,
            d.file_path as file_url,
            d.status,
            d.is_received,
            d.is_collective,
            d.collective_doc_ids,
            d.created_at as submitted_at,
            d.created_at,
            d.rejection_reason,
            d.notes,
            d.uploaded_by,
            d.uploaded_by_id,
            d.reviewed_at,
            d.reviewed_by
           FROM student_documents d
           LEFT JOIN config_values cv ON d.doc_value = cv.id
           WHERE (d.application_id = ? OR EXISTS (
             SELECT 1 FROM application_document_links adl WHERE adl.application_id=? AND adl.document_id=d.id
           ))
           AND d.is_deleted = 0
           ORDER BY d.created_at DESC`,
          [app.id, app.id]
        );

        app.documents = documents || [];
      }

      result.push({
        ...student,
        applications: applications || [],
      });
    }

    res.json({
      success: true,
      students: result,
    });
  } catch (error) {
    console.error("Get students with applications error:", error);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
}

// ============================================
// ✅ 3. VERIFY DOCUMENT
// ============================================
export async function verifyDocument(req, res) {
  try {
    const { id } = req.params;

    const [docRows] = await rawDb.query(
      "SELECT * FROM student_documents WHERE id = ? AND is_deleted = 0 LIMIT 1",
      [id]
    );

    if (!docRows || docRows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Document not found",
      });
    }

    await rawDb.query(
      `UPDATE student_documents 
       SET status = 'verified', 
           reviewed_by = ?, 
           reviewed_at = NOW(),
           updated_at = NOW()
       WHERE id = ?`,
      [req.user.id, id]
    );

    if (docRows[0].application_id) {
      const [applications] = await rawDb.query(
        "SELECT user_id FROM applications WHERE id = ? AND is_deleted = 0 LIMIT 1",
        [docRows[0].application_id],
      );
      await logApplicationActivity({
        applicationId: docRows[0].application_id,
        studentId: applications?.[0]?.user_id || docRows[0].student_id,
        performedBy: req.user.id,
        performedByName: req.user.name || req.user.full_name || "Staff",
        performedByRole: req.user.role,
        actionType: "document_verified",
        note: `Verified ${docRows[0].document_type || "document"}`,
        metadata: { documentId: Number(id) },
      });
    }

    await notifyDocumentReviewed({ leadId: docRows[0].student_id, applicationId: docRows[0].application_id, documentId: id, documentTypeId: docRows[0].doc_value, status: "verified", reviewerId: req.user.id, reviewerName: req.user.name || req.user.full_name || req.user.role, reviewerRole: req.user.role });
    broadcastDocumentChanged({ documentId: id, leadId: docRows[0].student_id, applicationId: docRows[0].application_id, action: "verified" });

    res.json({
      success: true,
      message: "Document verified successfully",
    });
  } catch (error) {
    console.error("Verify document error:", error);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
}

// ============================================
// ✅ 4. REJECT DOCUMENT
// ============================================
export async function rejectDocument(req, res) {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    if (!reason) {
      return res.status(400).json({
        success: false,
        message: "Rejection reason is required",
      });
    }

    const [docRows] = await rawDb.query(
      "SELECT * FROM student_documents WHERE id = ? AND is_deleted = 0 LIMIT 1",
      [id]
    );

    if (!docRows || docRows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Document not found",
      });
    }

    await rawDb.query(
      `UPDATE student_documents 
       SET status = 'rejected', 
           rejection_reason = ?, 
           reviewed_by = ?, 
           reviewed_at = NOW(),
           updated_at = NOW()
       WHERE id = ?`,
      [reason, req.user.id, id]
    );

    if (docRows[0].application_id) {
      const [applications] = await rawDb.query(
        "SELECT user_id FROM applications WHERE id = ? AND is_deleted = 0 LIMIT 1",
        [docRows[0].application_id],
      );
      await logApplicationActivity({
        applicationId: docRows[0].application_id,
        studentId: applications?.[0]?.user_id || docRows[0].student_id,
        performedBy: req.user.id,
        performedByName: req.user.name || req.user.full_name || "Staff",
        performedByRole: req.user.role,
        actionType: "document_rejected",
        note: `Rejected ${docRows[0].document_type || "document"}: ${reason}`,
        metadata: { documentId: Number(id), reason },
      });
    }

    await notifyDocumentReviewed({ leadId: docRows[0].student_id, applicationId: docRows[0].application_id, documentId: id, documentTypeId: docRows[0].doc_value, status: "rejected", reason, reviewerId: req.user.id, reviewerName: req.user.name || req.user.full_name || req.user.role, reviewerRole: req.user.role });
    broadcastDocumentChanged({ documentId: id, leadId: docRows[0].student_id, applicationId: docRows[0].application_id, action: "rejected" });

    res.json({
      success: true,
      message: "Document rejected successfully",
    });
  } catch (error) {
    console.error("Reject document error:", error);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
}

// ============================================
// ✅ 5. TOGGLE RECEIVED STATUS (Admin Only)
// ============================================
export async function toggleReceivedStatus(req, res) {
  try {
    const { id } = req.params;
    const { is_received } = req.body;

    if (typeof is_received !== "boolean") {
      return res.status(400).json({
        success: false,
        message: "is_received must be a boolean value",
      });
    }

    // Check if document exists
    const [docRows] = await rawDb.query(
      "SELECT * FROM student_documents WHERE id = ? AND is_deleted = 0 LIMIT 1",
      [id]
    );

    if (!docRows || docRows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Document not found",
      });
    }

    // Update received status
    await rawDb.query(
      `UPDATE student_documents 
       SET is_received = ?,
           updated_at = NOW()
       WHERE id = ?`,
      [is_received ? 1 : 0, id]
    );

    // Get updated document with doc_type name
    const [updatedDoc] = await rawDb.query(
      `SELECT 
        d.*,
        cv.name as doc_type,
        cv.name as doc_type_name
       FROM student_documents d
       LEFT JOIN config_values cv ON d.doc_value = cv.id
       WHERE d.id = ?`,
      [id]
    );

    broadcastDocumentChanged({ documentId: id, leadId: docRows[0].student_id, applicationId: docRows[0].application_id, action: "received_status_changed" });

    res.json({
      success: true,
      message: `Document ${
        is_received ? "marked as received" : "marked as not received"
      }`,
      document: updatedDoc[0],
    });
  } catch (error) {
    console.error("Toggle received status error:", error);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
}

// ============================================
// ✅ 6. UPLOAD DOCUMENT (Updated with Dynamic Support)
// ============================================
export async function uploadDocument(req, res) {
  try {
    const {
      student_email,
      application_id,
      doc_type,
      notes,
      is_received,
      is_collective,
      collective_doc_ids, // This comes as JSON string: ["passport", "transcript"]
    } = req.body;
    const file = req.file;

    if (!file) {
      return res
        .status(400)
        .json({ success: false, message: "No file uploaded" });
    }
    const applicationId = Number(application_id);
    if (!application_id) {
      return res
        .status(400)
        .json({ success: false, message: "application_id is required" });
    }
    if (!Number.isSafeInteger(applicationId) || applicationId < 1) {
      return res.status(400).json({ success: false, message: "Invalid application_id" });
    }

    // Get lead by email or user ID
    let lead;
    if (req.user.role === "student") {
      const [leadRows] = await rawDb.query("SELECT * FROM leads WHERE user_id = ? AND is_deleted = 0 LIMIT 1", [req.user.id]);
      lead = leadRows?.[0] || null;
    } else if (student_email) {
      const [leadRows] = await rawDb.query(
        "SELECT * FROM leads WHERE LOWER(TRIM(email)) = ? AND is_deleted = 0 LIMIT 1",
        [normalizeEmail(student_email)]
      );
      lead = leadRows?.[0] || null;
    } else {
      const [leadRows] = await rawDb.query(
        "SELECT * FROM leads WHERE user_id = ? AND is_deleted = 0 LIMIT 1",
        [req.user.id]
      );
      lead = leadRows?.[0] || null;
    }

    if (!lead) {
      return res
        .status(404)
        .json({ success: false, message: "Student lead not found" });
    }

    if (req.user.role === "counsellor") {
      const [counsellors] = await rawDb.query("SELECT id FROM counsellors WHERE user_id=? AND is_deleted=0 LIMIT 1", [req.user.id]);
      if (!counsellors?.[0] || Number(lead.counsellor_id) !== Number(counsellors[0].id)) {
        return res.status(403).json({ success: false, message: "You are not assigned to this student." });
      }
    }
    const fileError = validateVaultFile(file, false);
    if (fileError) return res.status(400).json({ success: false, message: fileError });

    // Application documents must belong to this student.
    const [appRows] = await rawDb.query(
      `SELECT id, lead_id, user_id FROM applications WHERE id = ? AND is_deleted = 0`,
      [applicationId]
    );

    if (!appRows || appRows.length === 0) {
      return res.status(404).json({ success: false, message: "Application not found" });
    }

    const app = appRows[0];
    if (app.lead_id !== lead.id && app.user_id !== lead.user_id) {
      return res.status(403).json({ success: false, message: "Access denied to this application" });
    }

    // Get document type ID for the main document
    let docValueId;
    if (isNaN(doc_type)) {
      const [configRows] = await rawDb.query(
        `SELECT id FROM config_values 
         WHERE type = 'document_type' 
         AND LOWER(name) = LOWER(?) 
         AND is_deleted = 0 
         AND business_id = ?
         LIMIT 1`,
        [doc_type, lead.business_id]
      );
      if (!configRows || configRows.length === 0) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid document type" });
      }
      docValueId = configRows[0].id;
    } else {
      docValueId = parseInt(doc_type);
    }
    const [ownedTypes] = await rawDb.query(
      "SELECT id FROM config_values WHERE id = ? AND type = 'document_type' AND business_id = ? AND is_deleted = 0 AND is_active = 1 LIMIT 1",
      [docValueId, lead.business_id],
    );
    if (!ownedTypes.length) return res.status(400).json({ success: false, message: "Invalid document type for this business." });

    // ✅ FIX: Process collective_doc_ids - Convert keys to actual config_values IDs
    let processedCollectiveIds = null;
    if (is_collective === "true" || is_collective === true) {
      try {
        // Parse the JSON string from frontend
        let ids = typeof collective_doc_ids === 'string' 
          ? JSON.parse(collective_doc_ids) 
          : collective_doc_ids;
        
        if (Array.isArray(ids) && ids.length > 0) {
          
          // Convert each ID/key to the actual config_values ID
          const convertedIds = [];
          for (const id of ids) {
            // Check if it's already a number (config_values ID)
            if (!isNaN(id)) {
              convertedIds.push(parseInt(id));
            } else {
              // It's a key/name, find the config_values ID
              const [configRow] = await rawDb.query(
                `SELECT id FROM config_values 
                 WHERE type = 'document_type' 
                 AND (LOWER(name) = LOWER(?) OR LOWER(name) = LOWER(?))
                 AND is_deleted = 0 
                 AND business_id = ?
                 LIMIT 1`,
                [id, id.replace(/_/g, ' '), lead.business_id] // Try both "passport" and "pass port"
              );
              
              if (configRow && configRow.length > 0) {
                convertedIds.push(configRow[0].id);
              }
            }
          }
          
          // Store as JSON string of IDs
          processedCollectiveIds = convertedIds;
        }
      } catch (error) {
        console.error('Error processing collective_doc_ids:', error);
      }
    }

    const docTypeName = await getDocTypeName(docValueId);
    const [existingDocs] = await rawDb.query(
      `SELECT * FROM student_documents 
       WHERE student_id = ? 
       AND application_id = ?
      AND business_id = ?
       AND doc_value = ? 
       AND LOWER(status) = 'rejected'
       AND is_deleted = 0 
       LIMIT 1`,
      [lead.id, applicationId, lead.business_id, docValueId]
    );

    const existingDoc = existingDocs?.[0];

    const { fileUrl, fileMime, fileSize, originalName } = await uploadVaultFile(file, lead.email, docTypeName || "document");

    // Determine status
    let status = "pending";
    if (is_received === "true" || is_received === true) {
      status = "verified";
    } else if (existingDoc && existingDoc.status === "rejected") {
      status = "review";
    }

    let documentId;

    if (existingDoc) {
      if (existingDoc.file_path) {
        const [otherReferences] = await rawDb.query(
          "SELECT id FROM student_documents WHERE file_path=? AND id<>? AND is_deleted=0 LIMIT 1",
          [existingDoc.file_path, existingDoc.id],
        );
        const previousFileKey = String(existingDoc.file_path).split("/uploads/documents/")[1];
        if (!otherReferences.length && previousFileKey) await deleteFile(previousFileKey);
      }

      await rawDb.query(
        `UPDATE student_documents 
         SET file_path = ?, 
             student_email = LOWER(TRIM(?)),
             original_file_name = ?, mime_type = ?, size_bytes = ?, uploaded_by_role = ?,
             status = ?, 
             is_received = ?,
             is_collective = ?,
             collective_doc_ids = ?,
             rejection_reason = NULL, 
             reviewed_by = NULL, 
             reviewed_at = NULL, 
             notes = ?,
             uploaded_by = ?,
             uploaded_by_id = ?,
             updated_at = NOW()
         WHERE id = ?`,
        [
          fileUrl,
          lead.email,
          originalName,
          fileMime,
          fileSize,
          req.user.role || "student",
          status,
          is_received === "true" || is_received === true ? 1 : 0,
          is_collective === "true" || is_collective === true ? 1 : 0,
          processedCollectiveIds ? JSON.stringify(processedCollectiveIds) : null,
          notes || null,
          req.user.role || "student",
          req.user.id,
          existingDoc.id,
        ]
      );
      documentId = existingDoc.id;
    } else {
      const [result] = await rawDb.query(
        `INSERT INTO student_documents 
          (student_id, student_email, application_id, business_id, doc_value, file_path, original_file_name, mime_type, size_bytes, status, uploaded_by_role,
           is_received, is_collective, collective_doc_ids,
           uploaded_by, uploaded_by_id, notes, created_at, updated_at)
         VALUES (?, LOWER(TRIM(?)), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
        [
          lead.id,
          lead.email,
          applicationId,
          lead.business_id,
          docValueId,
          fileUrl,
          originalName,
          fileMime,
          fileSize,
          status,
          req.user.role || "student",
          is_received === "true" || is_received === true ? 1 : 0,
          is_collective === "true" || is_collective === true ? 1 : 0,
          processedCollectiveIds ? JSON.stringify(processedCollectiveIds) : null,
          req.user.role || "student",
          req.user.id,
          notes || null,
        ]
      );
      documentId = result.insertId;
    }
    await rawDb.query(
      "INSERT IGNORE INTO application_document_links (application_id, document_id, attached_by, attached_by_role) VALUES (?, ?, ?, ?)",
      [applicationId, documentId, req.user.id, req.user.role || "student"],
    );
    await rawDb.query(
      `INSERT INTO document_audit_logs (document_id, student_email, application_id, action, user_id, user_role, details)
       VALUES (?, LOWER(TRIM(?)), ?, 'upload', ?, ?, JSON_OBJECT('documentType', ?))`,
      [documentId, lead.email, applicationId, req.user.id, req.user.role || "student", docTypeName || "Document"],
    );

    // Get the inserted/updated document
    const [docRows] = await rawDb.query(
      `SELECT 
        d.*,
        cv.name as doc_type,
        cv.name as doc_type_name
       FROM student_documents d
       LEFT JOIN config_values cv ON d.doc_value = cv.id
       WHERE d.id = ?`,
      [documentId]
    );

    await logActivity({
      leadId: lead.id,
      actionType: "document_uploaded",
      note: `${docTypeName || "Document"} uploaded for application ${applicationId}`,
      performedBy: req.user.id,
      performedByRole: req.user.role || "student",
    });

    await logApplicationActivity({
      applicationId,
      studentId: app.user_id || lead.user_id,
      actionType: "document_uploaded",
      note: `${docTypeName || "Document"} uploaded`,
      performedBy: req.user.id,
      performedByRole: req.user.role || "student",
      performedByName: req.user.name,
    });

    await notifyDocumentUploaded({
      lead,
      applicationId,
      documentId,
      docType: docTypeName || "Document",
      collectiveDocIds: processedCollectiveIds || [],
      uploaderRole: req.user.role,
      uploaderName: req.user.name,
      uploaderId: req.user.id,
    });

    res.status(201).json({
      success: true,
      message:
        status === "verified"
          ? "Document uploaded and verified successfully"
          : "Document uploaded successfully and sent for review",
      document: docRows[0],
    });
  } catch (error) {
    console.error("Upload error:", error);
    res.status(500).json({ success: false, message: error.message });
  }
}

// Helper function
async function getDocTypeName(docValueId) {
  const [rows] = await rawDb.query(
    "SELECT name FROM config_values WHERE id = ? AND is_deleted = 0 LIMIT 1",
    [docValueId]
  );
  return rows?.[0]?.name || null;
}

// ============================================
// ✅ 7. GET MY DOCUMENTS (Student View)
// ============================================
export async function getMyDocuments(req, res) {
  try {
    const userId = req.user.id;
    const userEmail = req.user.email;
    const businessId = Number(req.user.businessId);
    const { application_id } = req.query;

    if (!Number.isSafeInteger(businessId) || businessId < 1) {
      return res.status(403).json({ success: false, message: "Your account is not assigned to an active business." });
    }

    const lead = await getLeadForUser(userId, userEmail, businessId);
    if (!lead && application_id) {
      return res.status(404).json({ success: false, message: "Student profile not found" });
    }

    if (application_id) {
      const [appRows] = await rawDb.query(
        "SELECT id FROM applications WHERE id = ? AND is_deleted = 0 AND (user_id = ? OR lead_id = ?) LIMIT 1",
        [parseInt(application_id), userId, lead?.id || -1],
      );

      if (!appRows || appRows.length === 0) {
        return res.status(403).json({ success: false, message: "Access denied to this application" });
      }
    }

    const query = `
      SELECT
        d.id,
        d.application_id,
        d.student_email,
        d.doc_value AS doc_type_id,
        dcv.name AS doc_type,
        dcv.name AS doc_type_label,
        d.file_path,
        d.file_path AS file_url,
        d.status,
        d.is_received,
        d.is_collective,
        d.collective_doc_ids,
        d.created_at AS submitted_at,
        d.created_at,
        d.reviewed_at,
        d.rejection_reason,
        d.notes,
        d.uploaded_by,
        d.uploaded_by_id,
        d.reviewed_by,
        d.updated_at,
        d.original_file_name,
        d.mime_type,
        d.size_bytes,
        d.page_range,
        COALESCE((SELECT JSON_ARRAYAGG(adl.application_id) FROM application_document_links adl WHERE adl.document_id=d.id), JSON_ARRAY()) AS application_ids
      FROM student_documents d
      LEFT JOIN config_values dcv ON d.doc_value = dcv.id
      WHERE d.is_deleted = 0
      ${application_id ? "AND (d.application_id = ? OR EXISTS (SELECT 1 FROM application_document_links adl WHERE adl.document_id=d.id AND adl.application_id=?))" : "AND (d.student_id = ? OR LOWER(TRIM(d.student_email)) = LOWER(TRIM(?)))"}
      ORDER BY d.created_at DESC
    `;

    // Once ownership has been verified above, application_id is the reliable
    // scope for its documents. This also handles older applications linked by
    // user_id where the student's current lead row differs from application.lead_id.
    const params = application_id
      ? [parseInt(application_id), parseInt(application_id)]
      : [lead?.id || -1, normalizeVaultEmail(userEmail)];

    const [rows] = await rawDb.query(query, params);

    res.json({ success: true, documents: (rows || []).map((row) => ({ ...row, application_ids: typeof row.application_ids === "string" ? JSON.parse(row.application_ids) : row.application_ids })) });
  } catch (error) {
    console.error("Get student documents error:", error);
    res.status(500).json({ success: false, message: error.message });
  }
}

const normalizeVaultEmail = (email) => String(email || "").trim().toLowerCase();

// ============================================
// ✅ 8. DELETE DOCUMENT
// ============================================
export async function deleteDocument(req, res) {
  try {
    const [docRows] = await rawDb.query(
      "SELECT * FROM student_documents WHERE id = ? AND is_deleted = 0 LIMIT 1",
      [req.params.id]
    );
    const document = docRows?.[0];

    if (!document) {
      return res.status(404).json({ success: false, message: "Document not found" });
    }

    const lead = await getLeadForUser(req.user.id, req.user.email, req.user.businessId);
    if (!lead || document.student_id !== lead.id) {
      return res.status(403).json({ success: false, message: "Access denied" });
    }

    if (String(document.status).toLowerCase() === "verified") {
      return res.status(403).json({ success: false, message: "Verified documents can only be removed by an admin or processing officer." });
    }

    if (document.file_path) {
      const fileKey = document.file_path.split("/uploads/documents/")[1];
      const [otherReferences] = await rawDb.query("SELECT id FROM student_documents WHERE file_path=? AND is_deleted=0 AND id<>? LIMIT 1", [document.file_path, document.id]);
      if (!otherReferences.length && fileKey) await deleteFile(fileKey);
    }

    await rawDb.query(
      "UPDATE student_documents SET is_deleted = 1, updated_at = NOW() WHERE id = ?",
      [document.id]
    );
    await rawDb.query(
      `INSERT INTO document_audit_logs (document_id, student_email, application_id, action, user_id, user_role)
       VALUES (?, LOWER(TRIM(?)), ?, 'delete', ?, ?)`,
      [document.id, document.student_email || lead.email, document.application_id || null, req.user.id, req.user.role],
    );

    await logActivity({
      leadId: lead.id,
      actionType: "document_deleted",
      note: `Document deleted`,
      performedBy: req.user.id,
      performedByRole: req.user.role,
    });

    if (document.application_id) {
      await logApplicationActivity({
        applicationId: document.application_id,
        studentId: lead.user_id,
        actionType: "document_deleted",
        note: "Document deleted",
        performedBy: req.user.id,
        performedByRole: req.user.role,
        performedByName: req.user.name,
      });
    }

    broadcastDocumentChanged({ documentId: document.id, leadId: lead.id, applicationId: document.application_id, action: "deleted" });

    res.json({ success: true, message: "Document deleted successfully" });
  } catch (error) {
    console.error(error);
    res.status(500).json({ success: false, message: error.message });
  }
}

// ============================================
// ✅ 9. GET MOBILE DOCS
// ============================================
export async function getMobileDocs(req, res) {
  try {
    const businessId = Number(req.user?.businessId ?? req.query.businessId);
    if (!Number.isInteger(businessId) || businessId < 1) {
      return res.status(200).json({ success: true, count: 0, data: [] });
    }
    const [mobileDocs] = await rawDb.query(
      "SELECT id, name, type FROM config_values WHERE type = 'document_type' AND business_id = ? AND is_deleted = 0 AND is_active = 1 ORDER BY name ASC",
      [businessId]
    );

    res.status(200).json({
      success: true,
      count: mobileDocs.length,
      data: mobileDocs,
    });
  } catch (error) {
    console.error("Get Mobile Docs Error:", error);
    res.status(500).json({ success: false, message: error.message });
  }
}

// ============================================
// ✅ 10. GET DOCUMENT STATS
// ============================================
export const getDocumentStats = async (req, res) => {
  try {
    const [docs] = await rawDb.query("SELECT status FROM student_documents WHERE is_deleted = 0");
    const [mobileDocs] = await rawDb.query(
      "SELECT id FROM config_values WHERE type = 'document_type' AND is_deleted = 0"
    );
    const [applications] = await rawDb.query("SELECT id FROM applications WHERE is_deleted = 0");

    const stats = {
      totalUploaded: docs.length,
      verified: 0,
      pending: 0,
      review: 0,
      rejected: 0,
      totalRequired: applications.length * mobileDocs.length,
      applications: applications.length,
      docTypes: mobileDocs.length,
    };

    docs.forEach((doc) => {
      const status = doc.status;
      if (stats.hasOwnProperty(status)) {
        stats[status] += 1;
      }
    });

    return res.status(200).json(stats);
  } catch (error) {
    console.error("getDocumentStats error:", error);
    return res.status(500).json({ message: "Failed to fetch document stats" });
  }
};

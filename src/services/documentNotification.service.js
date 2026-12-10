import rawDb from "../config/db.js";
import { storeNotification } from "../utils/notificationHelper.js";
import sseManager from "../utils/sseManager.js";

export function broadcastDocumentChanged({ documentId = null, leadId = null, applicationId = null, action = "updated" } = {}) {
  sseManager.sendToAll({
    type: "document_changed",
    documentId: documentId == null ? null : Number(documentId),
    leadId: leadId == null ? null : Number(leadId),
    applicationId: applicationId == null ? null : Number(applicationId),
    action,
    timestamp: new Date().toISOString(),
  });
}

export async function notifyDocumentReviewed({
  lead: providedLead = null,
  leadId = null,
  applicationId = null,
  documentId,
  docType = "document",
  documentTypeId = null,
  status,
  reason = null,
  reviewerId = null,
  reviewerRole = "",
  reviewerName = "A staff member",
}) {
  if (!documentId || !["verified", "rejected"].includes(status)) return;

  try {
    let lead = providedLead;
    if (!lead && leadId) {
      const [rows] = await rawDb.query(
        `SELECT id, name, email, user_id, counsellor_id, assigned_processing_officer_id, business_id
         FROM leads WHERE id = ? AND is_deleted = 0 LIMIT 1`,
        [leadId],
      );
      lead = rows?.[0] || null;
    }

    const [linkedApplications] = await rawDb.query(
      `SELECT DISTINCT a.id, a.user_id, a.processing_officer_id
       FROM applications a
       LEFT JOIN application_document_links adl ON adl.application_id = a.id
       WHERE a.is_deleted = 0 AND (a.id = ? OR adl.document_id = ?)`,
      [applicationId || 0, documentId],
    );

    const recipients = new Set();
    const studentUsers = new Set();
    const applicationIds = new Set();
    if (lead?.counsellor_id) {
      const [rows] = await rawDb.query(
        "SELECT user_id FROM counsellors WHERE id = ? AND is_deleted = 0 LIMIT 1",
        [lead.counsellor_id],
      );
      if (rows?.[0]?.user_id) recipients.add(String(rows[0].user_id));
    }
    if (lead?.assigned_processing_officer_id) {
      const [rows] = await rawDb.query(
        "SELECT user_id FROM processing_officers WHERE id = ? AND is_deleted = 0 LIMIT 1",
        [lead.assigned_processing_officer_id],
      );
      if (rows?.[0]?.user_id) recipients.add(String(rows[0].user_id));
    }
    for (const application of linkedApplications || []) {
      applicationIds.add(Number(application.id));
      if (application.user_id) {
        studentUsers.add(String(application.user_id));
        recipients.add(String(application.user_id));
      }
      if (application.processing_officer_id) {
        const [rows] = await rawDb.query(
          "SELECT user_id FROM processing_officers WHERE id = ? AND is_deleted = 0 LIMIT 1",
          [application.processing_officer_id],
        );
        if (rows?.[0]?.user_id) recipients.add(String(rows[0].user_id));
      }
    }
    if (lead?.user_id) {
      studentUsers.add(String(lead.user_id));
      recipients.add(String(lead.user_id));
    } else if (lead?.email) {
      const [rows] = await rawDb.query(
        `SELECT id FROM users WHERE role = 'student' AND is_deleted = 0
         AND LOWER(TRIM(email)) = LOWER(TRIM(?)) LIMIT 1`,
        [lead.email],
      );
      if (rows?.[0]?.id) {
        studentUsers.add(String(rows[0].id));
        recipients.add(String(rows[0].id));
      }
    }
    if (["counsellor", "processing_officer"].includes(String(reviewerRole).toLowerCase())) {
      const [admins] = await rawDb.query(
        "SELECT id FROM users WHERE role IN ('admin', 'super_admin') AND is_deleted = 0",
      );
      admins?.forEach(({ id }) => recipients.add(String(id)));
    }
    if (reviewerId != null) recipients.delete(String(reviewerId));

    if ((!docType || docType === "document") && documentTypeId) {
      const [typeRows] = await rawDb.query(
        "SELECT name FROM config_values WHERE id = ? AND type = 'document_type' AND is_deleted = 0 LIMIT 1",
        [documentTypeId],
      );
      docType = typeRows?.[0]?.name || docType;
    }
    const normalizedType = String(docType || "document").replace(/_/g, " ");
    const titleType = normalizedType.replace(/\b\w/g, (letter) => letter.toUpperCase());
    const action = status === "verified" ? "verified" : "rejected";
    const metadata = {
      documentId: Number(documentId),
      applicationId: applicationId ? Number(applicationId) : [...applicationIds][0] || null,
      applicationIds: [...applicationIds],
      leadId: lead?.id ? Number(lead.id) : leadId ? Number(leadId) : null,
      docType: normalizedType,
      rejectionReason: status === "rejected" ? reason || null : null,
      reviewerId: reviewerId == null ? null : Number(reviewerId),
    };

    await Promise.all([...recipients].map(async (userId) => {
      const isStudent = studentUsers.has(userId);
      const message = isStudent
        ? status === "verified"
          ? `Your ${normalizedType} has been verified.`
          : `Your ${normalizedType} was rejected. Reason: ${reason || "No reason provided"}`
        : `${reviewerName} ${action} ${normalizedType}${lead?.name ? ` for ${lead.name}` : ""}${metadata.applicationId ? ` (Application #${metadata.applicationId})` : ""}${status === "rejected" && reason ? `: ${reason}` : "."}`;
      try {
        const notification = await storeNotification(userId, `document_${status}`, message, metadata);
        sseManager.sendToUser(userId, {
          id: notification.id,
          type: `document_${status}`,
          message,
          timestamp: new Date().toISOString(),
          ...metadata,
        });
      } catch (error) {
        console.error(`Failed to notify user ${userId} about document review:`, error);
      }
    }));
  } catch (error) {
    console.error("Failed to prepare document review notifications:", error);
  }
}

export async function notifyDocumentUploaded({
  lead,
  applicationId = null,
  documentId,
  documentIds = null,
  docType,
  includedDocTypes = null,
  collectiveDocIds = [],
  uploaderRole,
  uploaderName,
  uploaderId,
}) {
  if (!lead?.id || !documentId) return;

  try {
    let application = null;
    if (applicationId) {
      const [rows] = await rawDb.query(
        `SELECT id, user_id, processing_officer_id
         FROM applications WHERE id = ? AND is_deleted = 0 LIMIT 1`,
        [applicationId],
      );
      application = rows?.[0] || null;
    }

    const recipients = new Set();

    if (lead.counsellor_id) {
      const [counsellors] = await rawDb.query(
        "SELECT user_id FROM counsellors WHERE id = ? AND is_deleted = 0 LIMIT 1",
        [lead.counsellor_id],
      );
      if (counsellors?.[0]?.user_id) recipients.add(String(counsellors[0].user_id));
    }

    const officerId = application?.processing_officer_id || lead.assigned_processing_officer_id;
    if (officerId) {
      const [officers] = await rawDb.query(
        "SELECT user_id FROM processing_officers WHERE id = ? AND is_deleted = 0 LIMIT 1",
        [officerId],
      );
      if (officers?.[0]?.user_id) recipients.add(String(officers[0].user_id));
    }

    let studentUserId = application?.user_id || lead.user_id || null;
    // Pre-application shares may have no application.user_id, and older lead
    // rows can also be missing user_id even though the student account exists.
    if (!studentUserId && lead.email) {
      const [students] = await rawDb.query(
        `SELECT id FROM users
         WHERE role = 'student' AND is_deleted = 0
           AND LOWER(TRIM(email)) = LOWER(TRIM(?))
         LIMIT 1`,
        [lead.email],
      );
      studentUserId = students?.[0]?.id || null;
    }
    if (studentUserId) recipients.add(String(studentUserId));

    // Every document share is relevant to the team working on the lead, so
    // notify all active admins as well as the student and assigned staff.
    const [admins] = await rawDb.query(
      "SELECT id FROM users WHERE role IN ('admin', 'super_admin') AND is_deleted = 0",
    );
    admins?.forEach(({ id }) => recipients.add(String(id)));

    // Do not send a user a notification for their own upload/share action.
    if (uploaderId != null) recipients.delete(String(uploaderId));

    let includedTypes = Array.isArray(includedDocTypes)
      ? [...new Set(includedDocTypes.map((value) => String(value || "").replace(/_/g, " ").trim()).filter(Boolean))]
      : [];
    if (!includedTypes.length && Array.isArray(docType)) {
      includedTypes = [...new Set(docType.map((value) => String(value || "").replace(/_/g, " ").trim()).filter(Boolean))];
    }
    if (!includedTypes.length && Array.isArray(collectiveDocIds) && collectiveDocIds.length) {
      const ids = [...new Set(collectiveDocIds.map(Number).filter(Number.isInteger))];
      if (ids.length) {
        const [types] = await rawDb.query(
          `SELECT name FROM config_values WHERE id IN (${ids.map(() => "?").join(",")}) AND type='document_type' AND is_deleted=0`,
          ids,
        );
        includedTypes = (types || []).map(({ name }) => name).filter(Boolean);
      }
    }
    const label = String(Array.isArray(docType) ? "document" : docType || "document").replace(/_/g, " ");
    const uploader = uploaderName || uploaderRole || "A user";
    const sharedDescription = includedTypes.length > 1
      ? `a PDF containing ${includedTypes.join(", ")}`
      : includedTypes.length === 1
        ? `${label} (PDF containing ${includedTypes[0]})`
        : label;
    const message = `${uploader} shared ${sharedDescription} for ${lead.name || "the student"}${applicationId ? ` (Application #${applicationId})` : ""}.`;
    const metadata = {
      documentId: Number(documentId),
      documentIds: Array.isArray(documentIds) ? documentIds.map(Number).filter(Number.isInteger) : [Number(documentId)],
      applicationId: applicationId ? Number(applicationId) : null,
      leadId: Number(lead.id),
      studentId: studentUserId ? Number(studentUserId) : Number(lead.id),
      docType: label,
      includedDocumentTypes: includedTypes,
      uploadedByRole: uploaderRole || null,
      uploadedByName: uploaderName || null,
    };

    await Promise.all([...recipients].map(async (userId) => {
      try {
        const notification = await storeNotification(userId, "document_shared", message, metadata);
        sseManager.sendToUser(userId, {
          id: notification.id,
          type: "document_shared",
          message,
          timestamp: new Date().toISOString(),
          ...metadata,
        });
      } catch (error) {
        console.error(`Failed to notify user ${userId} about document upload:`, error);
      }
    }));
    broadcastDocumentChanged({ documentId, leadId: lead.id, applicationId, action: "shared" });
  } catch (error) {
    console.error("Failed to prepare document upload notifications:", error);
  }
}

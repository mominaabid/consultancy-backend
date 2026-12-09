import rawDb from "../config/db.js";
import { storeNotification } from "../utils/notificationHelper.js";
import sseManager from "../utils/sseManager.js";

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
  } catch (error) {
    console.error("Failed to prepare document upload notifications:", error);
  }
}

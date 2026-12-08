export const normalizeEmail = (email) => String(email || "").trim().toLowerCase();

const expectedMimeByExtension = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
};
const supportedFormats = "PDF, DOC, DOCX, JPG, and PNG";
const normalStatus = (status) => ({ pending: "in_review", review: "in_review" }[String(status || "").toLowerCase()] || String(status || "uploaded").toLowerCase());

export function validateVaultFile(file, isBundle = false) {
  if (!file) return "No file uploaded.";
  const name = String(file.originalname || file.name || "");
  const mime = String(file.mimetype || file.type || "").toLowerCase();
  const extension = name.match(/\.(pdf|doc|docx|jpe?g|png)$/i)?.[1]?.toLowerCase();
  if (!extension) return `Only ${supportedFormats} files are supported.`;
  const expectedMime = expectedMimeByExtension[extension];
  if (mime && mime !== expectedMime) return `Only ${supportedFormats} files are supported.`;
  const isPdf = extension === "pdf";
  const size = Number(file.size || 0);
  if (size > (isBundle ? 20 : 5) * 1024 * 1024) return isBundle ? "PDF bundles must be 20 MB or less." : "Files must be 5 MB or less.";
  if (isBundle && !isPdf) return "Document bundles must be PDF files.";
  return null;
}

export function parseBundlePageRange(value) {
  const match = String(value || "").trim().match(/^(\d+)(?:\s*[-\u2013\u2014]\s*(\d+))?$/);
  if (!match) return null;
  const firstPage = Number(match[1]);
  const lastPage = Number(match[2] || match[1]);
  return firstPage > 0 && lastPage >= firstPage ? { firstPage, lastPage } : null;
}

export function hasActiveDocumentForType(documents, documentTypeId) {
  return documents.some((doc) => String(doc.document_type_id ?? doc.doc_value) === String(documentTypeId)
    && !doc.is_deleted && normalStatus(doc.status) !== "rejected");
}

export function canAccessVaultEmail({ role, userEmail, userId, email, lead, counsellorId }) {
  const normalizedRole = String(role || "").toLowerCase();
  if (["admin", "super_admin", "processing_officer"].includes(normalizedRole)) return true;
  if (normalizedRole === "student") {
    return normalizeEmail(userEmail) === normalizeEmail(email)
      && (!lead?.user_id || Number(lead.user_id) === Number(userId));
  }
  if (normalizedRole === "counsellor") {
    return Boolean(lead && counsellorId && Number(lead.counsellor_id) === Number(counsellorId));
  }
  return false;
}

export function matchesDocumentChecklist(documentType, checklist) {
  const key = String(documentType || "").trim().toLowerCase();
  return Boolean(key) && checklist.some((item) => String(item || "").trim().toLowerCase() === key);
}

export function shouldShowAttachNotice(unattachedDocuments) {
  return Number(unattachedDocuments) > 0;
}

export function countUploadedDocuments(documents) {
  const uploaded = documents.filter((doc) => Boolean(doc.file_path || doc.storage_path));
  return { uploaded: uploaded.length, notVerified: uploaded.filter((doc) => normalStatus(doc.status) !== "verified").length };
}

export { normalStatus };

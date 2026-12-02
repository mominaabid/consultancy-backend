import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const getUploadsDir = () => {
  if (process.env.NODE_ENV === "production") {
    return "/tmp/uploads";
  }
  return path.join(__dirname, "../../uploads");
};

const UPLOADS_DIR = getUploadsDir();
const DOCUMENTS_DIR = path.join(UPLOADS_DIR, "documents");
const PAYMENTS_DIR = path.join(UPLOADS_DIR, "payments");

const getPublicBaseUrl = () => {
  const configuredFileBase = process.env.FILE_BASE_URL?.trim();
  if (configuredFileBase) return configuredFileBase.replace(/\/+$/, "");

  if (process.env.NODE_ENV === "production") {
    return (process.env.BASE_URL || "https://backend.educatia.pk").replace(/\/+$/, "");
  }

  // BASE_URL was previously used here, but in this project it may be left at
  // 3001 while the API server actually runs on PORT=3002.
  return `http://localhost:${Number(process.env.PORT) || 3001}`;
};

const ensureDirectories = () => {
  [DOCUMENTS_DIR, PAYMENTS_DIR].forEach((dir) => {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  });
};

const sanitizeFilePart = (value) => {
  return String(value || "file")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gi, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60) || "file";
};

const writeUploadedFile = (file, targetPath) => {
  // memoryStorage -> file.buffer
  if (file?.buffer) {
    fs.writeFileSync(targetPath, file.buffer);
    return;
  }

  // diskStorage fallback -> file.path
  if (file?.path && fs.existsSync(file.path)) {
    fs.copyFileSync(file.path, targetPath);
    return;
  }

  throw new Error("Uploaded file data is missing (no buffer/path)");
};

ensureDirectories();

export const uploadFile = async (file, studentId, docType) => {
  try {
    const timestamp = Date.now();
    const randomStr = Math.random().toString(36).substring(7);
    const ext = path.extname(file.originalname);
    const filename = `${studentId}_${sanitizeFilePart(docType)}_${timestamp}_${randomStr}${ext}`;

    const filepath = path.join(DOCUMENTS_DIR, filename);

    // Supports both memoryStorage (buffer) and diskStorage (path) multer modes
    writeUploadedFile(file, filepath);

    const fileUrl = `${getPublicBaseUrl()}/uploads/documents/${filename}`;

    return {
      fileUrl,
      fileKey: filename,
      fileSize: file.size,
      fileMime: file.mimetype,
      originalName: file.originalname,
      filePath: filepath,
    };
  } catch (error) {
    console.error("File upload error:", error);
    throw new Error("Failed to upload file");
  }
};

// Vault files are grouped by a one-way digest of the normalized email. This
// preserves per-student storage organization without exposing addresses in paths.
export const uploadVaultFile = async (file, studentEmail, docType) => {
  try {
    const emailHash = crypto
      .createHash("sha256")
      .update(String(studentEmail || "").trim().toLowerCase())
      .digest("hex");
    const timestamp = Date.now();
    const randomStr = Math.random().toString(36).substring(7);
    const ext = path.extname(file.originalname);
    const filename = `${sanitizeFilePart(docType)}_${timestamp}_${randomStr}${ext}`;
    const relativeDirectory = path.join("documents", `student_${emailHash}`);
    const directory = path.join(UPLOADS_DIR, relativeDirectory);
    fs.mkdirSync(directory, { recursive: true });
    const filepath = path.join(directory, filename);
    writeUploadedFile(file, filepath);
    const fileKey = path.posix.join(`student_${emailHash}`, filename);
    return {
      fileUrl: `${getPublicBaseUrl()}/uploads/documents/${fileKey}`,
      fileKey,
      fileSize: file.size,
      fileMime: file.mimetype,
      originalName: file.originalname,
      filePath: filepath,
    };
  } catch (error) {
    console.error("Vault file upload error:", error);
    throw new Error("Failed to upload file");
  }
};

export const uploadPaymentProof = async (file, userId, paymentId) => {
  try {
    const timestamp = Date.now();
    const randomStr = Math.random().toString(36).substring(7);
    const ext = path.extname(file.originalname);
    const filename = `payment_${userId}_${paymentId}_${timestamp}_${randomStr}${ext}`;

    const filepath = path.join(PAYMENTS_DIR, filename);

    // Supports both memoryStorage (buffer) and diskStorage (path) multer modes
    writeUploadedFile(file, filepath);

    const fileUrl = `${getPublicBaseUrl()}/uploads/payments/${filename}`;

    return {
      fileUrl,
      fileKey: filename,
      fileSize: file.size,
      fileMime: file.mimetype,
      originalName: file.originalname,
      filePath: filepath,
    };
  } catch (error) {
    console.error("Payment proof upload error:", error);
    throw new Error("Failed to upload payment proof");
  }
};

export const deleteFile = async (fileKey, type = "document") => {
  try {
    const directory = type === "payment" ? PAYMENTS_DIR : DOCUMENTS_DIR;
    const filepath = path.resolve(directory, String(fileKey || "").replace(/^[/\\]+/, ""));
    if (!filepath.startsWith(path.resolve(directory) + path.sep)) return;

    if (fs.existsSync(filepath)) {
      fs.unlinkSync(filepath);
    }
  } catch (error) {
    console.error("File deletion error:", error);
  }
};

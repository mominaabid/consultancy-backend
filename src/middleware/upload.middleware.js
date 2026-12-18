import multer from "multer";
import path from "path";
import fs from "fs";
import { runWithTenant } from "../config/tenantContext.js";

const getUploadsDir = () => {
  if (process.env.NODE_ENV === "production") {
    return "/tmp/uploads";
  }
  return "./uploads";
};

const UPLOADS_DIR = getUploadsDir();

if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, UPLOADS_DIR);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
    cb(null, uniqueSuffix + path.extname(file.originalname));
  },
});

const fileFilter = (req, file, cb) => {
  const allowedTypes = /jpeg|jpg|png|webp/;
  const extname = allowedTypes.test(
    path.extname(file.originalname).toLowerCase(),
  );
  const mimetype = allowedTypes.test(file.mimetype);
  if (mimetype && extname) return cb(null, true);
  cb(new Error("Only image files are allowed"));
};

export const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter,
});

// Multer's asynchronous file write callback can run outside the tenant's
// AsyncLocalStorage scope established by auth middleware. Re-enter the
// authenticated tenant context before continuing to a controller that queries
// the tenant database.
export const withTenantUpload = (uploadMiddleware) => (req, res, next) =>
  uploadMiddleware(req, res, (error) => {
    if (!req.tenant || !req.tenantDB) {
      return next(error || new Error("Authenticated tenant context is unavailable for file upload"));
    }

    return runWithTenant(
      { ...req.tenant, db: req.tenantDB, businessId: req.user?.businessId },
      () => (error ? next(error) : next()),
    );
  });

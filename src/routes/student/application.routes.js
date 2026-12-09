import express from "express";
import multer from "multer";
import auth from "../../middleware/auth.middleware.js";
import { runWithTenant } from "../../config/tenantContext.js";
import {
  getMyApplications,
  getMyDocuments,
  uploadDocument,
} from "../../controllers/student/application.controller.js";

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = new Set([
      "application/pdf",
      "application/msword",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "image/jpeg",
      "image/png",
    ]);
    const accepted = allowed.has(file.mimetype);
    cb(accepted ? null : new Error("Only PDF, DOC, DOCX, JPG, and PNG files are supported."), accepted);
  },
});

// Multer's asynchronous callback can lose auth middleware's tenant context.
const uploadFile = (req, res, next) => upload.single("file")(req, res, (error) =>
  runWithTenant(
    { ...req.tenant, db: req.tenantDB, businessId: req.user?.businessId },
    () => error ? next(error) : next(),
  ),
);

router.use(auth);

router.use((req, res, next) => {
  if (req.user.role !== "student") {
    return res.status(403).json({ message: "Access denied. Student only." });
  }
  next();
});

router.get("/applications", getMyApplications);
router.get("/documents", getMyDocuments);
router.post("/documents/upload", uploadFile, uploadDocument);

export default router;

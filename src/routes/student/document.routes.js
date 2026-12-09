// src/routes/student/document.routes.js
import express from "express";
import multer from "multer";
import auth from "../../middleware/auth.middleware.js";
import role from "../../middleware/role.middleware.js";
import { runWithTenant } from "../../config/tenantContext.js";

import {
  getMyDocuments,
  uploadDocument,
  deleteDocument,
  getMobileDocs,
  getDocumentStats,
  getDocumentTypes,
  getStudentsWithApplications,
  verifyDocument,
  rejectDocument,
  toggleReceivedStatus,
} from "../../controllers/student/document.controller.js";

const router = express.Router();

// Configure multer for file uploads
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024, // 5MB limit
  },
  fileFilter: (req, file, cb) => {
    const allowedTypes = [
      "application/pdf",
      "application/msword",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "image/jpeg",
      "image/png",
    ];
    if (allowedTypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(
        new Error(
          "Only PDF, DOC, DOCX, JPG, and PNG files are supported."
        ),
        false
      );
    }
  },
});

// Multipart parsing may resume outside the AsyncLocalStorage scope established
// by auth. Re-enter the verified tenant context before controller DB queries.
const uploadFile = (req, res, next) => upload.single("file")(req, res, (error) =>
  runWithTenant(
    { ...req.tenant, db: req.tenantDB, businessId: req.user?.businessId },
    () => error ? next(error) : next(),
  ),
);

// ============================================
// ✅ AUTHENTICATED ROUTES
// ============================================
router.use(auth);

// These lookups read the current company config and require its tenant context.
router.get("/config/document-type", getDocumentTypes);
router.get("/mobile-docs", getMobileDocs);

// Student routes
router.get("/", getMyDocuments);
router.post("/upload", uploadFile, uploadDocument);
router.delete("/:id", deleteDocument);

// ============================================
// ✅ COUNSELLOR ROUTES (For Dynamic Dropdown)
// ============================================
router.get(
  "/counsellor/applications/students",
  role("counsellor", "admin"),
  getStudentsWithApplications
);

router.post(
  "/counsellor/documents/upload-for-student",
  role("counsellor", "admin"),
  uploadFile,
  uploadDocument
);

router.put(
  "/counsellor/documents/:id/verify",
  role("counsellor", "admin"),
  verifyDocument
);

router.put(
  "/counsellor/documents/:id/reject",
  role("counsellor", "admin"),
  rejectDocument
);

// ============================================
// ✅ ADMIN ROUTES (For Received Checkbox)
// ============================================
router.put(
  "/admin/documents/:id/toggle-received",
  role("admin"),
  toggleReceivedStatus
);

// ============================================
// ✅ STATS ROUTE
// ============================================
router.get("/stats", getDocumentStats);

export default router;

import express from 'express';
import multer from 'multer';
import auth from '../../middleware/auth.middleware.js';
import { runWithTenant } from '../../config/tenantContext.js';
import {
  getAllDocuments,
  verifyDocument,
  rejectDocument,
  uploadForStudent,
} from '../../controllers/counsellor/document.controller.js';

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
// Multer's callback chain can leave the request's AsyncLocalStorage scope.
// Re-enter the verified tenant context before running upload handlers that use
// the tenant-aware database proxy.
const uploadFile = (req, res, next) => upload.single('file')(req, res, (error) =>
  runWithTenant(
    { ...req.tenant, db: req.tenantDB, businessId: req.user?.businessId },
    () => error ? next(error) : next(),
  ),
);

router.use(auth);

router.use((req, res, next) => {
  const allowed = ['counsellor', 'admin', 'super_admin', 'processing_officer'];
  if (!allowed.includes(req.user.role)) {
    return res.status(403).json({ message: 'Access denied. Counsellor, admin, super admin, or processing officer only.' });
  }
  next();
});

router.get('/all', getAllDocuments);
router.post('/upload-for-student', uploadFile, uploadForStudent);
router.put('/:id/verify', verifyDocument);
router.put('/:id/reject', rejectDocument);

export default router;

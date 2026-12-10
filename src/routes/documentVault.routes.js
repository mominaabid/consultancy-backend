import express from "express";
import multer from "multer";
import auth from "../middleware/auth.middleware.js";
import role from "../middleware/role.middleware.js";
import { runWithTenant } from "../config/tenantContext.js";
import {
  attachApplicationDocuments,
  deleteVaultDocument,
  detachApplicationDocuments,
  listAvailableApplicationDocuments,
  listLeadDocuments,
  listVaultDocuments,
  uploadVaultDocuments,
} from "../controllers/documentVault.controller.js";
import { toggleReceivedStatus } from "../controllers/student/document.controller.js";

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 20 },
});

const parseVaultUpload = upload.fields([{ name: "files", maxCount: 20 }, { name: "file", maxCount: 1 }]);
const inTenantContext = (req, callback) => runWithTenant(
  { ...req.tenant, db: req.tenantDB, businessId: req.user?.businessId },
  callback,
);
const uploadFields = (req, res, next) => parseVaultUpload(req, res, (error) => inTenantContext(req, () => {
  if (!error) return next();
  const message = error.code === "LIMIT_FILE_SIZE"
    ? "Files must be 5 MB each; a single PDF bundle may be up to 20 MB."
    : error.message || "Could not read the uploaded files.";
  return res.status(400).json({ success: false, message });
}));
const uploadAdapter = (req, res, next) => inTenantContext(req, () => {
  req.files = req.files?.files || req.files?.file || [];
  next();
});

router.get("/students/:email/documents", auth, listVaultDocuments);
router.post("/students/:email/documents", auth, uploadFields, uploadAdapter, uploadVaultDocuments);
router.get("/leads/:id/documents", auth, listLeadDocuments);
router.post("/leads/:id/documents", auth, uploadFields, uploadAdapter, async (req, res, next) => {
  try {
    // auth attaches the verified tenant's pool; use it directly here and
    // re-enter the tenant context after this async adapter before continuing.
    const [rows] = await req.tenantDB.query(
      `SELECT COALESCE(NULLIF(TRIM(l.email), ''), u.email) AS email
       FROM leads l LEFT JOIN users u ON u.id = l.user_id AND u.is_deleted = 0
       WHERE l.id = ? AND l.is_deleted = 0 LIMIT 1`,
      [req.params.id],
    );
    if (!rows?.[0]?.email) return res.status(400).json({ success: false, message: "Add an email address to this lead before uploading documents." });
    req.params.email = rows[0].email;
    return runWithTenant({ ...req.tenant, db: req.tenantDB }, next);
  } catch (error) { next(error); }
}, uploadVaultDocuments);
router.delete("/documents/:id", auth, deleteVaultDocument);
router.put("/admin/documents/:id/toggle-received", auth, role("admin"), toggleReceivedStatus);
router.get("/applications/:id/available-documents", auth, listAvailableApplicationDocuments);
router.post("/applications/:id/documents/attach", auth, express.json(), attachApplicationDocuments);
router.post("/applications/:id/documents/detach", auth, express.json(), detachApplicationDocuments);

export default router;

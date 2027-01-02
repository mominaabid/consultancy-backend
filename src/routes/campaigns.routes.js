import { Router } from "express";
import multer from "multer";
import auth from "../middleware/auth.middleware.js";
import role from "../middleware/role.middleware.js";
import { requireModule } from "../controllers/admin/accessControl.controller.js";
import {
  campaignAction, campaignClick, campaignReports, deleteEmailTemplate, disconnectEmail,
  getCampaign, getCampaignAttachment, getEmailConnection, listCampaigns, previewCampaignAudience,
  listEmailTemplates, saveCampaign, saveEmailTemplate, sendCampaignTest, testAndSaveEmailConnection, unsubscribe,
} from "../controllers/emailCampaigns.controller.js";

const router = Router();
const attachmentTypes = new Map([
  [".pdf", new Set(["application/pdf"])],
  [".doc", new Set(["application/msword", "application/octet-stream"])],
  [".docx", new Set(["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/octet-stream"])],
  [".xls", new Set(["application/vnd.ms-excel", "application/octet-stream"])],
  [".xlsx", new Set(["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/octet-stream"])],
  [".csv", new Set(["text/csv", "application/csv", "application/vnd.ms-excel", "application/octet-stream"])],
  [".png", new Set(["image/png"])],
  [".jpg", new Set(["image/jpeg"])],
  [".jpeg", new Set(["image/jpeg"])],
  [".gif", new Set(["image/gif"])],
  [".webp", new Set(["image/webp"])],
]);
const campaignUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 10, fields: 1, fieldSize: 2 * 1024 * 1024 },
  fileFilter: (req, file, callback) => {
    const extension = String(file.originalname || "").toLowerCase().match(/\.[^.]+$/)?.[0] || "";
    const allowedMimes = attachmentTypes.get(extension);
    if (!allowedMimes || !allowedMimes.has(String(file.mimetype || "").toLowerCase())) return callback(new Error("Use PDF, DOC/DOCX, XLS/XLSX, CSV, PNG, JPG, GIF, or WebP attachments."));
    return callback(null, true);
  },
});
const parseCampaignUpload = (req, res, next) => campaignUpload.array("attachments", 10)(req, res, (error) => {
  if (!error) {
    const totalBytes = (req.files || []).reduce((total, file) => total + Number(file.size || 0), 0);
    if (totalBytes > 25 * 1024 * 1024) return res.status(400).json({ success: false, message: "Campaign attachments must total 25 MB or less." });
    return next();
  }
  const message = error.code === "LIMIT_FILE_SIZE"
    ? "Each campaign attachment must be 10 MB or smaller."
    : error.code === "LIMIT_FILE_COUNT"
      ? "A campaign can have up to 10 attachments."
      : error.message || "Could not read campaign attachments.";
  return res.status(400).json({ success: false, message });
});
router.get("/public/:businessId/unsubscribe", unsubscribe);
router.post("/public/:businessId/unsubscribe", unsubscribe);
router.get("/public/:businessId/click", campaignClick);
router.use(auth, role("admin", "super_admin", "counsellor", "processing_officer"), requireModule("campaigns"));
router.get("/connection", getEmailConnection);
router.put("/connection", role("admin", "super_admin"), testAndSaveEmailConnection);
router.delete("/connection", role("admin", "super_admin"), disconnectEmail);
router.get("/reports", campaignReports);
router.get("/templates", listEmailTemplates);
router.post("/templates", saveEmailTemplate);
router.put("/templates/:id", saveEmailTemplate);
router.delete("/templates/:id", deleteEmailTemplate);
router.post("/audience/preview", previewCampaignAudience);
router.get("/", listCampaigns);
router.post("/", parseCampaignUpload, saveCampaign);
router.post("/test", parseCampaignUpload, sendCampaignTest);
router.get("/:id/attachments/:attachmentId", getCampaignAttachment);
router.get("/:id", getCampaign);
router.put("/:id", parseCampaignUpload, saveCampaign);
router.post("/:id/:action", campaignAction);
export default router;

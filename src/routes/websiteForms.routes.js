import { Router } from "express";
import rateLimit from "express-rate-limit";
import auth from "../middleware/auth.middleware.js";
import role from "../middleware/role.middleware.js";
import {
  createWebsiteFormsRouter,
  getWebsiteFormSettings,
  saveWebsiteFormSettings,
  uploadWebsiteFormLogo,
  uploadWebsiteLogo,
} from "../controllers/websiteForms.controller.js";

const router = Router();
const publicReadLimit = rateLimit({ windowMs: 60_000, limit: 90, standardHeaders: "draft-8", legacyHeaders: false });
const publicWriteLimit = rateLimit({ windowMs: 10 * 60_000, limit: 8, standardHeaders: "draft-8", legacyHeaders: false });

router.get("/", auth, role("admin"), getWebsiteFormSettings);
router.put("/", auth, role("admin"), saveWebsiteFormSettings);
router.post("/logo", auth, role("admin"), (req, res, next) => uploadWebsiteFormLogo(req, res, (error) => {
  if (error) return res.status(error.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ success: false, message: error.message || "Invalid logo upload." });
  return next();
}), uploadWebsiteLogo);
export default router;
export const websiteFormsPublicRoutes = createWebsiteFormsRouter(publicReadLimit, publicWriteLimit);

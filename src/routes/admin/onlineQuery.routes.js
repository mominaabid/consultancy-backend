// src/routes/admin/onlineQuery.routes.js
// Online queries are available to admins and staff roles when enabled in Access Control.
import { Router } from "express";
import {
  getAllOnlineQueries,
  getOnlineQueryStats,
  getOnlineQueryById,
  updateOnlineQueryStatus,
  addOnlineQueryNote,
  convertQueryToLead,
  deleteOnlineQuery,
} from "../../controllers/onlineQuery.controller.js";
import auth from "../../middleware/auth.middleware.js";
import role from "../../middleware/role.middleware.js";
import { requireModule } from "../../controllers/admin/accessControl.controller.js";

const router = Router();

// Admins bypass module checks; staff roles need Online Queries enabled.
router.use(auth, role("admin", "counsellor", "processing_officer"), requireModule("online_queries"));

// ⚠️ /stats ko /:id se PEHLE rakhna zaroori hai, warna "stats" ko id samjha jayega.
router.get("/stats", getOnlineQueryStats);

router.get("/", getAllOnlineQueries);
router.get("/:id", getOnlineQueryById);
router.put("/:id/status", updateOnlineQueryStatus);
router.post("/:id/note", addOnlineQueryNote);
router.put("/:id/note", addOnlineQueryNote);
router.post("/:id/convert", convertQueryToLead);
router.delete("/:id", deleteOnlineQuery);

export default router;

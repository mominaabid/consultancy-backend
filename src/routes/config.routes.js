// src/routes/config.routes.js
import { Router } from "express";
import {
    getAllConfigs,
    getConfigByType,
    createConfig,
    updateConfig,
    deleteConfig,
    restoreConfig  // ✅ Add this import
} from "../controllers/config.controller.js";
import auth from "../middleware/auth.middleware.js";
import { requireAnyModule, requireModule } from "../controllers/admin/accessControl.controller.js";

const router = Router();

// ✅ All routes with auth (both admin AND counsellor can access)
router.get("/", auth, requireAnyModule("misc_config", "applications"), getAllConfigs);
router.get("/:type", auth, requireAnyModule("misc_config", "applications"), getConfigByType);
router.post("/", auth, requireModule("misc_config"), createConfig);
router.put("/:id", auth, requireModule("misc_config"), updateConfig);
router.delete("/:id", auth, requireModule("misc_config"), deleteConfig);
router.put("/:id/restore", auth, requireModule("misc_config"), restoreConfig);

export default router;

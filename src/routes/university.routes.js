// src/routes/university.routes.js
import { Router } from "express";
import {
    getUniversities,
    getUniversityById,
    createUniversity,
    updateUniversity,
    deleteUniversity,
    restoreUniversity  // ✅ Add this import
} from "../controllers/university.controller.js";
import auth from "../middleware/auth.middleware.js";
import { requireModule } from "../controllers/admin/accessControl.controller.js";

const router = Router();

// ✅ All routes with auth (both admin and counsellor)
router.get("/", auth, requireModule("universities"), getUniversities);
router.get("/:id", auth, requireModule("universities"), getUniversityById);
router.post("/", auth, requireModule("universities"), createUniversity);
router.put("/:id", auth, requireModule("universities"), updateUniversity);
router.delete("/:id", auth, requireModule("universities"), deleteUniversity);
router.put("/:id/restore", auth, requireModule("universities"), restoreUniversity);

export default router;

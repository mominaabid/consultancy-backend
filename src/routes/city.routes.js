// src/routes/city.routes.js
import { Router } from "express";
import {
    getCities,
    getCityById,
    createCity,
    updateCity,
    deleteCity,
    restoreCity  // ✅ Add this import
} from "../controllers/city.controller.js";
import auth from "../middleware/auth.middleware.js";
import { requireModule } from "../controllers/admin/accessControl.controller.js";

const router = Router();

// ✅ All routes with auth (both admin and counsellor)
router.get("/", auth, requireModule("cities"), getCities);
router.get("/:id", auth, requireModule("cities"), getCityById);
router.post("/", auth, requireModule("cities"), createCity);
router.put("/:id", auth, requireModule("cities"), updateCity);
router.delete("/:id", auth, requireModule("cities"), deleteCity);
router.put("/:id/restore", auth, requireModule("cities"), restoreCity);

export default router;

// src/routes/country.routes.js
import { Router } from "express";
import {
    getCountries,
    getCountryById,
    createCountry,
    updateCountry,
    deleteCountry,
    restoreCountry,  // ✅ Add this import
    getCitiesByCountry,
    getUniversitiesByCountry
} from "../controllers/country.controller.js";
import auth from "../middleware/auth.middleware.js";
import { requireAnyModule, requireModule } from "../controllers/admin/accessControl.controller.js";

const router = Router();

// ✅ All routes with auth
router.get("/", auth, requireAnyModule("countries", "applications"), getCountries);
router.get("/:id", auth, requireModule("countries"), getCountryById);
router.post("/", auth, requireModule("countries"), createCountry);
router.put("/:id", auth, requireModule("countries"), updateCountry);
router.delete("/:id", auth, requireModule("countries"), deleteCountry);
router.put("/:id/restore", auth, requireModule("countries"), restoreCountry);

// ✅ Nested routes - MUST come before /:id
router.get("/:countryId/cities", auth, requireAnyModule("cities", "applications"), getCitiesByCountry);
router.get("/:countryId/universities", auth, requireAnyModule("universities", "applications"), getUniversitiesByCountry);

export default router;

import { Router } from "express";
import {
  getOfficerApplications,
  getStudentApplications,
  updateApplicationStatusAsCounsellor,
  getApplicationStats,
  createApplication,
  updateApplication,
  deleteApplication,
  getLeadEducation,
  addApplicationNote,
  submitApplication,
} from "../../controllers/counsellor/application.controller.js";
import { getApplicationLogs } from "../../controllers/activityLog.controller.js";
import auth from "../../middleware/auth.middleware.js";
import role from "../../middleware/role.middleware.js";
import { requireModule } from "../../controllers/admin/accessControl.controller.js";

const router = Router();

router.use(auth, role("admin", "processing_officer"));

const requireApplications = requireModule("applications");

router.get("/applications", requireApplications, getOfficerApplications);
router.get("/applications/student/:studentId", requireApplications, getStudentApplications);
router.put("/applications/:applicationId/status", requireApplications, updateApplicationStatusAsCounsellor);
router.get("/applications/stats", requireApplications, getApplicationStats);
router.get("/leads/:leadId/education", requireApplications, getLeadEducation);
router.post("/applications", requireApplications, createApplication);
router.put("/applications/:id/submit", requireApplications, submitApplication);
router.put("/applications/:id", requireApplications, updateApplication);
router.delete("/applications/:id", requireApplications, deleteApplication);
router.get("/applications/:id/logs", requireApplications, getApplicationLogs);
router.post("/applications/:id/notes", requireApplications, addApplicationNote);

export default router;

import { Router } from "express";
import {
  getReadyLeadsForOfficer,
  createLead,
  getAllLeads,
  getLeadById,
  updateStage,
  updateLead,
  getStageNotes,
  addStageNote,
  addNoteOnly,
} from "../../controllers/lead.controller.js";
import { getLeadLogs } from "../../controllers/activityLog.controller.js";
import auth from "../../middleware/auth.middleware.js";
import role from "../../middleware/role.middleware.js";
import { requireModule } from "../../controllers/admin/accessControl.controller.js";
import rawDb from "../../config/db.js";

const router = Router();
router.use(auth, role("admin", "processing_officer"));

const requireAssignedLeadForLogs = async (req, res, next) => {
  try {
    if (req.user.role !== "processing_officer") return next();
    const businessId = Number(req.user.businessId);
    if (!Number.isInteger(businessId) || businessId < 1) {
      return res.status(404).json({ message: "Lead not found." });
    }
    const [rows] = await rawDb.query(
      `SELECT l.id FROM leads l
       JOIN processing_officers po ON po.id = l.assigned_processing_officer_id
       WHERE l.id = ? AND l.business_id = ? AND l.is_deleted = 0
         AND po.user_id = ? AND po.is_deleted = 0 LIMIT 1`,
      [req.params.id, businessId, req.user.id],
    );
    if (!rows.length) return res.status(404).json({ message: "Lead not found." });
    next();
  } catch (error) {
    next(error);
  }
};

router.get("/ready-leads", requireModule("applications"), getReadyLeadsForOfficer);

// Reuse the Leads page APIs while limiting record reads and edits to leads
// assigned to the signed-in processing officer.
router.get("/leads", requireModule("leads"), getAllLeads);
router.post("/leads", requireModule("leads"), createLead);
router.get("/leads/:id/logs", requireModule("leads"), requireAssignedLeadForLogs, getLeadLogs);
router.get("/leads/:id/stage-notes", requireModule("leads"), getStageNotes);
router.post("/leads/:id/stage-notes", requireModule("leads"), addStageNote);
router.put("/leads/:id/note", requireModule("leads"), addNoteOnly);
router.put("/leads/:id/stage", requireModule("leads"), updateStage);
router.put("/leads/:id", requireModule("leads"), updateLead);
router.get("/leads/:id", requireModule("leads"), getLeadById);

export default router;

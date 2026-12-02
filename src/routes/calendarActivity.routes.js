import { Router } from "express";
import auth from "../middleware/auth.middleware.js";
import role from "../middleware/role.middleware.js";
import { listCalendarActivities, updateCalendarActivityCompletion } from "../controllers/calendarActivity.controller.js";

const router = Router();
router.use(auth, role("admin", "counsellor", "processing_officer"));
router.get("/", listCalendarActivities);
router.patch("/:id/completion", updateCalendarActivityCompletion);
export default router;

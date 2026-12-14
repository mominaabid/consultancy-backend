import { Router } from "express";
import auth from "../../middleware/auth.middleware.js";
import {
  createSystemRole,
  createSystemUser,
  deleteSystemRole,
  deleteSystemUser,
  listSystemRoles,
  listSystemUsers,
  resendSystemUserInvitation,
  updateSystemRole,
  updateSystemUser,
} from "../../controllers/admin/systemUsers.controller.js";

const router = Router();
router.use(auth, (req, res, next) => {
  if (!["admin", "super_admin"].includes(req.user.role)) {
    return res.status(403).json({ success: false, message: "Access denied. Admin only." });
  }
  next();
});

router.get("/system-roles", listSystemRoles);
router.post("/system-roles", createSystemRole);
router.put("/system-roles/:id", updateSystemRole);
router.delete("/system-roles/:id", deleteSystemRole);
router.get("/system-users", listSystemUsers);
router.post("/system-users", createSystemUser);
router.put("/system-users/:id", updateSystemUser);
router.delete("/system-users/:id", deleteSystemUser);
router.post("/system-users/:id/resend-invitation", resendSystemUserInvitation);

export default router;

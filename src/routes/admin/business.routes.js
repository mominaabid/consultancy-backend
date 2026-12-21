import { Router } from "express";
import auth from "../../middleware/auth.middleware.js";
import { tenantContext } from "../../middleware/auth.middleware.js";
import {
  assignBusinessAdmin,
  unassignBusinessAdmin,
  businessAdminOverview,
  completeBusinessAdminSetup,
  createBranchAdmin,
  createBusiness,
  currentBusinessContext,
  listBusinesses,
  listAssignableBusinessAdmins,
  listBusinessUsers,
  resendBusinessAdminInvitation,
  selectBusinessContext,
  updateBusiness,
  verifyBusinessAdminInvitation,
} from "../../controllers/admin/business.controller.js";

const router = Router();

// Setup endpoints are tenant-bound by the existing public tenant selector.
router.get("/invitation/verify", tenantContext, verifyBusinessAdminInvitation);
router.post("/invitation/setup-password", tenantContext, completeBusinessAdminSetup);

router.use(auth);
router.get("/context", currentBusinessContext);
router.get("/overview", businessAdminOverview);
router.get("/assignable-admins", listAssignableBusinessAdmins);
router.post("/context", selectBusinessContext);
router.get("/", listBusinesses);
router.post("/", createBusiness);
router.put("/:id", updateBusiness);
router.get("/:id/users", listBusinessUsers);
router.put("/:id/admin", assignBusinessAdmin);
router.post("/:id/admin", createBranchAdmin);
router.delete("/:id/admin", unassignBusinessAdmin);
router.post("/users/:userId/resend-invitation", resendBusinessAdminInvitation);

export default router;

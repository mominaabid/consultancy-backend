import { Router } from "express";
import {
    login,
    getMe,
    verifySetupToken,
    setupPassword,
    verifyCounsellorSetupToken,
    setupCounsellorPassword,
    counsellorLogin,
    changePassword,
    processingOfficerLogin,
    verifyProcessingOfficerSetupToken,
    setupProcessingOfficerPassword,
    requestPasswordReset,
    verifyPasswordResetToken,
    resetPassword,
} from "../controllers/auth.controller.js";
import auth, { tenantContext } from "../middleware/auth.middleware.js";

const router = Router();

router.post("/login", login);
router.post("/forgot-password", tenantContext, requestPasswordReset);
router.get("/verify-password-reset-token", tenantContext, verifyPasswordResetToken);
router.post("/reset-password", tenantContext, resetPassword);
router.get("/me", auth, getMe);
router.get("/verify-setup-token", tenantContext, verifySetupToken);
router.post("/setup-password", tenantContext, setupPassword);

router.post("/counsellor/login", counsellorLogin);
router.get("/counsellor/verify-setup-token", tenantContext, verifyCounsellorSetupToken);
router.post("/counsellor/setup-password", tenantContext, setupCounsellorPassword);

router.post("/processing-officer/login", processingOfficerLogin);
router.get("/processing-officer/verify-setup-token", tenantContext, verifyProcessingOfficerSetupToken);
router.post("/processing-officer/setup-password", tenantContext, setupProcessingOfficerPassword);

router.get("/debug-token", auth, (req, res) => {
    res.json({
        user: req.user,
        headers: req.headers.authorization,
    });
});

router.post("/change-password", auth, changePassword);

export default router;

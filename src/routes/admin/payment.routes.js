import express from "express";
import auth from "../../middleware/auth.middleware.js";
import {
  setTotalFees,
  getOfferLetterStudents,
  getPendingVerifications,
  verifyPayment,
  getAllPayments,
  deletePayment,
  getPaymentProof,
  addPayment,
  getStudentPayments,
} from "../../controllers/admin/payment.controller.js";

const router = express.Router();

// The Accounts permission grants visibility. Existing payment mutations remain
// restricted to administrators even after read-only Accounts access is added.
const adminOnly = (req, res, next) => {
  if (!["admin", "super_admin"].includes(req.user.role)) {
    return res.status(403).json({ message: "Access denied. Admin only." });
  }
  next();
};

router.post("/set-fees", setTotalFees);
router.post("/", addPayment); 
router.get("/offer-letter-students", getOfferLetterStudents);
router.get("/pending-verifications", getPendingVerifications);
router.put("/verify/:id", adminOnly, verifyPayment);
router.get("/", getAllPayments);
router.delete("/:id", adminOnly, deletePayment);
router.get("/:id/proof", getPaymentProof);
router.get("/student/:studentId/application/:applicationId", getStudentPayments);


export default router;

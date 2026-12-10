// src/controllers/processingOfficer.controller.js
import bcrypt from "bcryptjs";
import db from "../models/mysql/index.js";
import rawDb from "../config/db.js";
import { logActivity } from "../services/activityLog.service.js";
import { sendProcessingOfficerPasswordSetupEmail } from "../services/processingOfficerEmail.service.js";
import jwt from "jsonwebtoken";
import { businessScope, businessScopedWhere } from "../utils/businessScope.js";

const { ProcessingOfficer, User } = db;

const emailRegex = /^[a-zA-Z][a-zA-Z0-9._%+-]*@[a-zA-Z.-]+\.[a-zA-Z]{2,}$/;

// ──────────────────────────────────────────────────────────────────────────────
// CREATE PROCESSING OFFICER
// ──────────────────────────────────────────────────────────────────────────────
export async function createProcessingOfficer(req, res) {
  try {
    const { name, father_name, email, phone, cnic, address, status } =
      req.body;
    const businessId = Number(req.user.businessId);
    const normalizedEmail = String(email || "").trim().toLowerCase();
    const normalizedPhone = String(phone || "").trim();
    const normalizedIdentityPhone = normalizedPhone.replace(/\D/g, "") || null;
    const normalizedCnic = String(cnic || "").replace(/\D/g, "") || null;

    if (!emailRegex.test(email)) {
      return res.status(400).json({
        success: false,
        message: "Invalid email format",
      });
    }

    if (cnic) {
      const existingCnic = await ProcessingOfficer.findOne({
        where: { cnic: normalizedCnic, business_id: businessId, is_deleted: false },
      });
      if (existingCnic) {
        return res.status(400).json({
          success: false,
          message: "Processing officer with this CNIC already exists",
        });
      }
    }

    if (phone) {
      const existingPhone = await ProcessingOfficer.findOne({
        where: { phone: normalizedPhone, business_id: businessId, is_deleted: false },
      });
      if (existingPhone) {
        return res.status(400).json({
          success: false,
          message: "Processing officer with this phone number already exists",
        });
      }
    }

    const existingUser = await User.findOne({
      where: { email: normalizedEmail, is_deleted: false },
    });
    if (existingUser) {
      return res.status(400).json({
        success: false,
        message: "User with this email already exists",
      });
    }

    const duplicateIdentity = normalizedPhone ? await User.findOne({ where: { identity_phone: normalizedIdentityPhone, is_deleted: 0 } }) : null;
    if (duplicateIdentity) return res.status(409).json({ success: false, field: "phone", message: "This phone number is already used in this tenant." });
    const duplicateCnic = normalizedCnic ? await User.findOne({ where: { identity_cnic: normalizedCnic, is_deleted: 0 } }) : null;
    if (duplicateCnic) return res.status(409).json({ success: false, field: "cnic", message: "This CNIC is already used in this tenant." });

    const user = await User.create({
      name,
      email: normalizedEmail,
      identity_phone: normalizedIdentityPhone,
      identity_cnic: normalizedCnic,
      role: "processing_officer",
      business_id: businessId,
      is_active: false,
    });

    const officer = await ProcessingOfficer.create({
      user_id: user.id,
      name,
      father_name,
      email: normalizedEmail,
      phone: normalizedPhone,
      cnic: normalizedCnic,
      address,
      role: "processing_officer",
      business_id: businessId,
      status: status || "active",
    });

    const token = jwt.sign(
      { id: user.id, email: user.email, role: "processing_officer", purpose: "setup", tenantId: req.tenant.id, companyCode: req.tenant.code },
      process.env.JWT_SECRET,
      { expiresIn: "24h" },
    );

    const setupLink = `${process.env.FRONTEND_URL}/processingOfficer/setup-password?companyCode=${encodeURIComponent(req.tenant.code)}&token=${token}`;

    // Return as soon as the officer records are saved; email delivery can be
    // slow and should not block the create request.
    void sendProcessingOfficerPasswordSetupEmail({ name, email, companyName: req.tenant.name, companyCode: req.tenant.code, setupLink })
      .catch((emailError) => {
        console.error("Failed to send processing officer setup email:", emailError);
      });

    if (req.user) {
      void logActivity({
        leadId: null,
        actionType: "processing_officer_created",
        toValue: email,
        note: `New processing officer "${name}" (${email}) created. Setup email queued.`,
        performedBy: req.user.id,
        performedByRole: req.user.role,
        performedByName: req.user.name,
      }).catch((activityError) => {
        console.error("Failed to log processing officer creation:", activityError);
      });
    }

    return res.status(201).json({
      success: true,
      message: "Processing officer created successfully. Setup email is being sent.",
      data: officer,
    });
  } catch (error) {
    console.error("❌ Create processing officer error:", error);
    res.status(500).json({ success: false, message: error.message });
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// GET ALL PROCESSING OFFICERS
// ──────────────────────────────────────────────────────────────────────────────
export async function getAllProcessingOfficers(req, res) {
  try {
    const scope = businessScope(req, "p");
    const [officers] = await rawDb.query(`
      SELECT
        p.id as officer_id,
        p.name,
        p.father_name,
        p.email,
        p.phone,
        p.cnic,
        p.address,
        p.role,
        p.status,
        p.profile_image,
        u.id as user_id,
        u.email as user_email,
        u.is_active
      FROM processing_officers p
      LEFT JOIN users u ON p.user_id = u.id
      WHERE p.is_deleted = 0 AND ${scope.sql}
      ORDER BY p.name
    `, scope.params);

    if (!officers || officers.length === 0) {
      return res.json({ success: true, data: { officers: [] } });
    }

    const formatted = officers
      .filter((o) => o && o.officer_id)
      .map((o) => ({
        officer_id: o.officer_id,
        name: o.name || "Unknown",
        father_name: o.father_name || "",
        email: o.email || "",
        phone: o.phone || "",
        cnic: o.cnic || "",
        address: o.address || "",
        role: o.role || "processing_officer",
        status: o.status || "inactive",
        profile_image: o.profile_image || null,
        user_id: o.user_id,
        user_email: o.user_email,
        is_active: o.is_active || 0,
      }));

    res.json({ success: true, data: { officers: formatted } });
  } catch (error) {
    console.error("Get processing officers error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch processing officers",
      error: error.message,
    });
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// GET PROCESSING OFFICER BY ID
// ──────────────────────────────────────────────────────────────────────────────
export async function getProcessingOfficerById(req, res) {
  try {
    const { id } = req.params;

    const [rows] = await rawDb.query(
      `SELECT
        p.id as officer_id,
        p.name,
        p.father_name,
        p.email,
        p.phone,
        p.cnic,
        p.address,
        p.role,
        p.status,
        p.profile_image,
        u.id as user_id,
        u.email as user_email,
        u.is_active
       FROM processing_officers p
       LEFT JOIN users u ON p.user_id = u.id
      WHERE p.id = ? AND p.is_deleted = 0 AND (${businessScope(req, "p").sql})`,
      [id, ...businessScope(req, "p").params],
    );
    const officer = rows?.[0];

    if (!officer) {
      return res.status(404).json({
        success: false,
        message: "Processing officer not found",
      });
    }

    res.json({ success: true, data: officer });
  } catch (error) {
    console.error("Get processing officer error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch processing officer",
      error: error.message,
    });
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// UPDATE PROCESSING OFFICER
// ──────────────────────────────────────────────────────────────────────────────
export async function updateProcessingOfficer(req, res) {
  try {
    const officer = await ProcessingOfficer.findOne({ where: businessScopedWhere(req, req.params.id) });

    if (!officer) {
      return res.status(404).json({
        success: false,
        message: "Processing officer not found",
      });
    }

    if (req.body.email && !emailRegex.test(req.body.email)) {
      return res.status(400).json({
        success: false,
        message: "Invalid email format",
      });
    }

    if (req.body.email) {
      const existing = await ProcessingOfficer.findOne({
        where: { email: String(req.body.email).trim().toLowerCase(), business_id: officer.business_id, is_deleted: false },
      });
      if (existing && existing.id !== officer.id) {
        return res.status(400).json({
          success: false,
          message: "Processing officer with this email already exists",
        });
      }
    }

    if (req.body.phone) {
      const existing = await ProcessingOfficer.findOne({
        where: { phone: String(req.body.phone).trim(), business_id: officer.business_id, is_deleted: false },
      });
      if (existing && existing.id !== officer.id) {
        return res.status(400).json({
          success: false,
          message: "Processing officer with this phone number already exists",
        });
      }
    }

    if (req.body.cnic) {
      const existing = await ProcessingOfficer.findOne({
        where: { cnic: String(req.body.cnic).replace(/\D/g, ""), business_id: officer.business_id, is_deleted: false },
      });
      if (existing && existing.id !== officer.id) {
        return res.status(400).json({
          success: false,
          message: "Processing officer with this CNIC already exists",
        });
      }
    }

    const normalizedUpdateEmail = req.body.email ? String(req.body.email).trim().toLowerCase() : null;
    if (normalizedUpdateEmail) {
      const [rows] = await rawDb.query("SELECT id FROM users WHERE LOWER(TRIM(email)) = ? AND id <> ? LIMIT 1", [normalizedUpdateEmail, officer.user_id]);
      if (rows.length) return res.status(409).json({ success: false, field: "email", message: "This email is already used in this tenant." });
    }
    const updatePhone = req.body.phone === undefined ? null : String(req.body.phone).replace(/\D/g, "");
    if (updatePhone) {
      const [rows] = await rawDb.query("SELECT id FROM users WHERE identity_phone = ? AND id <> ? LIMIT 1", [updatePhone, officer.user_id]);
      if (rows.length) return res.status(409).json({ success: false, field: "phone", message: "This phone number is already used in this tenant." });
    }
    const updateCnic = req.body.cnic === undefined ? null : String(req.body.cnic).replace(/\D/g, "");
    if (updateCnic) {
      const [rows] = await rawDb.query("SELECT id FROM users WHERE identity_cnic = ? AND id <> ? LIMIT 1", [updateCnic, officer.user_id]);
      if (rows.length) return res.status(409).json({ success: false, field: "cnic", message: "This CNIC is already used in this tenant." });
    }

    const oldEmail = officer.email;

    const fields = ["name", "father_name", "email", "phone", "cnic", "address", "status"];
    const changes = [];

    fields.forEach((field) => {
      if (
        req.body[field] !== undefined &&
        String(req.body[field]) !== String(officer[field])
      ) {
        changes.push(`${field}: "${officer[field]}" → "${req.body[field]}"`);
      }
    });

    const { business_id: _ignoredBusinessId, ...officerUpdates } = req.body;
    if (officerUpdates.email) officerUpdates.email = String(officerUpdates.email).trim().toLowerCase();
    if (officerUpdates.phone) officerUpdates.phone = String(officerUpdates.phone).trim();
    if (officerUpdates.cnic) officerUpdates.cnic = String(officerUpdates.cnic).replace(/\D/g, "");
    await ProcessingOfficer.update(officerUpdates, { where: businessScopedWhere(req, officer.id) });

    const updateUserData = {
      name: req.body.name || officer.name,
      email: req.body.email ? String(req.body.email).trim().toLowerCase() : officer.email,
      identity_phone: req.body.phone !== undefined ? String(req.body.phone).replace(/\D/g, "") || null : undefined,
      identity_cnic: req.body.cnic !== undefined ? String(req.body.cnic).replace(/\D/g, "") || null : undefined,
    };
    if (req.body.status !== undefined) {
      updateUserData.is_active = req.body.status === "active";
    }

    Object.keys(updateUserData).forEach((key) => updateUserData[key] === undefined && delete updateUserData[key]);
    await User.update(updateUserData, { where: { id: officer.user_id, business_id: officer.business_id } });

    if (req.user) {
      await logActivity({
        leadId: null,
        actionType: "processing_officer_updated",
        note:
          changes.length > 0
            ? `Processing officer "${officer.name}" updated — ${changes.join(" · ")}`
            : `Processing officer "${officer.name}" updated`,
        performedBy: req.user.id,
        performedByRole: req.user.role,
        performedByName: req.user.name,
      });
    }

    const updatedOfficer = await ProcessingOfficer.findOne({ where: businessScopedWhere(req, officer.id) });
    const [userData] = await rawDb.query(
      "SELECT id, name, email, is_active FROM users WHERE id = ?",
      [updatedOfficer.user_id],
    );

    res.json({
      success: true,
      message: "Processing officer updated successfully",
      data: { ...updatedOfficer, user: userData || null },
    });
  } catch (error) {
    console.error("Update processing officer error:", error);
    res.status(500).json({ success: false, message: error.message });
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// DELETE PROCESSING OFFICER (Soft Delete)
// ──────────────────────────────────────────────────────────────────────────────
export async function deleteProcessingOfficer(req, res) {
  try {
    const officer = await ProcessingOfficer.findOne({ where: businessScopedWhere(req, req.params.id) });
    if (!officer) {
      return res.status(404).json({
        success: false,
        message: "Processing officer not found",
      });
    }

    await ProcessingOfficer.update(
      { is_deleted: true, status: "inactive" },
      { where: businessScopedWhere(req, officer.id) },
    );

    try {
      const user = await User.findOne({
        where: { email: officer.email, role: "processing_officer" },
      });
      if (user) {
        await User.update(
          { is_active: false, is_deleted: true },
          { where: { id: user.id } },
        );
      }
    } catch {
      // koi linked user record nahi mila - deactivate karne ko kuch nahi
    }

    // Unassign from any leads/applications this officer owned.
    await rawDb.query(
      `UPDATE leads SET assigned_processing_officer_id = NULL WHERE assigned_processing_officer_id = ? AND (${businessScope(req, "leads").sql})`,
      [officer.id, ...businessScope(req, "leads").params],
    );
    await rawDb.query(
      `UPDATE applications SET processing_officer_id = NULL WHERE processing_officer_id = ? AND (${businessScope(req, "applications").sql})`,
      [officer.id, ...businessScope(req, "applications").params],
    );

    if (req.user) {
      await logActivity({
        leadId: null,
        actionType: "processing_officer_deleted",
        note: `Processing officer "${officer.name}" soft deleted`,
        performedBy: req.user.id,
        performedByRole: req.user.role,
        performedByName: req.user.name,
      });
    }

    res.json({ success: true, message: "Processing officer deleted successfully" });
  } catch (error) {
    console.error("Error in deleteProcessingOfficer:", error);
    res.status(500).json({
      success: false,
      message: "Failed to delete processing officer",
      error: error.message,
    });
  }
}

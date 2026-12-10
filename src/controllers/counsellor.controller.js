// src/controllers/counsellor.controller.js
import bcrypt from "bcryptjs";
import crypto from "crypto";
import db from "../models/mysql/index.js";
import rawDb from "../config/db.js";
import { logActivity } from "../services/activityLog.service.js";
import { sendCounsellorPasswordSetupEmail } from "../services/email.service.js";
import jwt from "jsonwebtoken";
import { businessScope, businessScopedWhere } from "../utils/businessScope.js";

const { Counsellor, User, Lead } = db;

const emailRegex = /^[a-zA-Z][a-zA-Z0-9._%+-]*@[a-zA-Z.-]+\.[a-zA-Z]{2,}$/;

// ──────────────────────────────────────────────────────────────────────────────
// CREATE COUNSELLOR
// ──────────────────────────────────────────────────────────────────────────────
export async function createCounsellor(req, res) {
  try {
    const { name, father_name, email, phone, cnic, address, role, status } =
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

    // Check duplicate CNIC
    if (cnic) {
      const existingCnic = await Counsellor.findOne({
        where: {
          cnic: normalizedCnic,
          business_id: businessId,
          is_deleted: false,
        },
      });

      if (existingCnic) {
        return res.status(400).json({
          success: false,
          message: "Counsellor with this CNIC already exists",
        });
      }
    }

    // Check duplicate phone
    const existingPhone = await Counsellor.findOne({
        where: {
        phone: normalizedPhone,
        business_id: businessId,
        is_deleted: false,
      },
    });

    if (existingPhone) {
      return res.status(400).json({
        success: false,
        message: "Counsellor with this phone number already exists",
      });
    }

    // Check duplicate email in users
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

    // Create user (INACTIVE initially)
    const user = await User.create({
      name,
      email: normalizedEmail,
      identity_phone: normalizedIdentityPhone,
      identity_cnic: normalizedCnic,
      role: "counsellor",
      business_id: businessId,
      is_active: false, // ✅ Set to false until password is set
    });

    // Create counsellor profile
    const counsellor = await Counsellor.create({
      user_id: user.id,
      name,
      father_name,
      email: normalizedEmail,
      phone: normalizedPhone,
      cnic: normalizedCnic,
      address,
      role: role || "counsellor",
      business_id: businessId,
      status: status || "active",
    });

    // ✅ Generate JWT token for password setup (matches your auth.controller.js)
    // A removed counsellor ID may be reused if AUTO_INCREMENT was reset. Old
    // leads can then appear assigned to this new profile. Clear only links on
    // leads created before the profile existed.
    const [staleAssignments] = await rawDb.query(
      `SELECT l.id FROM leads l
       JOIN counsellors c ON c.id = l.counsellor_id
       WHERE c.id = ? AND l.created_at < c.created_at`,
      [counsellor.id],
    );
    if (staleAssignments.length) {
      await rawDb.query(
        `UPDATE leads l
         JOIN counsellors c ON c.id = l.counsellor_id
         SET l.counsellor_id = NULL
         WHERE c.id = ? AND l.created_at < c.created_at`,
        [counsellor.id],
      );
      for (const lead of staleAssignments) {
        await logActivity({
          leadId: lead.id,
          actionType: "counsellor_unassigned",
          fromValue: String(counsellor.id),
          note: "Cleared a stale counsellor assignment left by a reused counsellor record ID.",
          performedBy: req.user?.id,
          performedByRole: req.user?.role,
          performedByName: req.user?.name,
        });
      }
    }

    const token = jwt.sign(
      { 
        id: user.id, 
        email: user.email,
        role: 'counsellor',
        purpose: 'setup',
        tenantId: req.tenant.id,
        companyCode: req.tenant.code,
      },
      process.env.JWT_SECRET,
      { expiresIn: '24h' }
    );

    const setupLink = `${process.env.FRONTEND_URL}/counsellor/setup-password?companyCode=${encodeURIComponent(req.tenant.code)}&token=${token}`;

    // Don't keep staff creation waiting on the email provider. The user and
    // counsellor records are already persisted, so deliver the setup email in
    // the background and report failures through server logs.
    void sendCounsellorPasswordSetupEmail({
      name,
      email,
      companyName: req.tenant.name,
      companyCode: req.tenant.code,
      setupLink,
    }).catch((emailError) => {
      console.error("Failed to send counsellor setup email:", emailError);
    });

    if (req.user) {
      void logActivity({
        leadId: null,
        actionType: "counsellor_created",
        toValue: email,
        note: `New counsellor "${name}" (${email}) created. Setup email queued.`,
        performedBy: req.user.id,
        performedByRole: req.user.role,
        performedByName: req.user.name,
      }).catch((activityError) => {
        console.error("Failed to log counsellor creation:", activityError);
      });
    }

    return res.status(201).json({
      success: true,
      message: "Counsellor created successfully. Setup email is being sent.",
      data: counsellor,
    });
  } catch (error) {
    console.error("❌ Create counsellor error:", error);
    res.status(500).json({ 
      success: false,
      message: error.message 
    });
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// GET ALL COUNSELLORS
// ──────────────────────────────────────────────────────────────────────────────
export async function getAllCounsellors(req, res) {
  try {
    const scope = businessScope(req, "c");
    const [counsellors] = await rawDb.query(`
      SELECT 
        c.id as counsellor_id,
        c.name,
        c.father_name,
        c.email,
        c.phone,
        c.cnic,
        c.address,
        c.role,
        c.status,
        c.profile_image,
        u.id as user_id,
        u.email as user_email,
        u.is_active
      FROM counsellors c
      LEFT JOIN users u ON c.user_id = u.id
      WHERE c.is_deleted = 0 AND ${scope.sql}
      ORDER BY c.name
    `, scope.params);

    // Check if we got valid data
    if (!counsellors || counsellors.length === 0) {
      return res.json({
        success: true,
        data: {
          counsellors: []
        }
      });
    }

    // Format properly
    const formatted = counsellors
      .filter(c => c && c.counsellor_id)
      .map(c => ({
        counsellor_id: c.counsellor_id,
        name: c.name || 'Unknown',
        father_name: c.father_name || '',
        email: c.email || '',
        phone: c.phone || '',
        cnic: c.cnic || '',
        address: c.address || '',
        role: c.role || 'counsellor',
        status: c.status || 'inactive',
        profile_image: c.profile_image || null,
        user_id: c.user_id,
        user_email: c.user_email,
        is_active: c.is_active || 0
      }));

    res.json({
      success: true,
      data: {
        counsellors: formatted
      }
    });
  } catch (error) {
    console.error("Get counsellors error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch counsellors",
      error: error.message
    });
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// GET COUNSELLOR BY ID
// ──────────────────────────────────────────────────────────────────────────────
export async function getCounsellorById(req, res) {
  try {
    const { id } = req.params;

    const [rows] = await rawDb.query(
      `SELECT
        c.id as counsellor_id,
        c.name,
        c.father_name,
        c.email,
        c.phone,
        c.cnic,
        c.address,
        c.role,
        c.status,
        c.profile_image,
        u.id as user_id,
        u.email as user_email,
        u.is_active
       FROM counsellors c
       LEFT JOIN users u ON c.user_id = u.id
       WHERE c.id = ? AND c.is_deleted = 0`,
      [id]
    );
    const counsellor = rows?.[0];

    if (!counsellor) {
      return res.status(404).json({
        success: false,
        message: "Counsellor not found"
      });
    }

    res.json({
      success: true,
      data: counsellor
    });
  } catch (error) {
    console.error("Get counsellor error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch counsellor",
      error: error.message
    });
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// UPDATE COUNSELLOR
// ──────────────────────────────────────────────────────────────────────────────
export async function updateCounsellor(req, res) {
  try {
    const counsellor = await Counsellor.findOne({ where: businessScopedWhere(req, req.params.id) });

    if (!counsellor) {
      return res.status(404).json({
        success: false,
        message: "Counsellor not found"
      });
    }

    if (req.body.email && !emailRegex.test(req.body.email)) {
      return res.status(400).json({
        success: false,
        message: "Invalid email format",
      });
    }

    // Duplicate email validation
    if (req.body.email) {
      const existingCounsellor = await Counsellor.findOne({
        where: {
          email: String(req.body.email).trim().toLowerCase(),
          business_id: counsellor.business_id,
          is_deleted: false,
        },
      });

      if (existingCounsellor && existingCounsellor.id !== counsellor.id) {
        return res.status(400).json({
          success: false,
          message: "Counsellor with this email already exists",
        });
      }
    }

    // Duplicate phone validation
    if (req.body.phone) {
      const existingPhone = await Counsellor.findOne({
        where: {
          phone: String(req.body.phone).trim(),
          business_id: counsellor.business_id,
          is_deleted: false,
        },
      });

      if (existingPhone && existingPhone.id !== counsellor.id) {
        return res.status(400).json({
          success: false,
          message: "Counsellor with this phone number already exists",
        });
      }
    }

    // Duplicate CNIC validation
    if (req.body.cnic) {
      const existingCnic = await Counsellor.findOne({
        where: {
          cnic: String(req.body.cnic).replace(/\D/g, ""),
          business_id: counsellor.business_id,
          is_deleted: false,
        },
      });

      if (existingCnic && existingCnic.id !== counsellor.id) {
        return res.status(400).json({
          success: false,
          message: "Counsellor with this CNIC already exists",
        });
      }
    }

    const normalizedUpdateEmail = req.body.email ? String(req.body.email).trim().toLowerCase() : null;
    if (normalizedUpdateEmail) {
      const [rows] = await rawDb.query("SELECT id FROM users WHERE LOWER(TRIM(email)) = ? AND id <> ? LIMIT 1", [normalizedUpdateEmail, counsellor.user_id]);
      if (rows.length) return res.status(409).json({ success: false, field: "email", message: "This email is already used in this tenant." });
    }
    const updatePhone = req.body.phone === undefined ? null : String(req.body.phone).replace(/\D/g, "");
    if (updatePhone) {
      const [rows] = await rawDb.query("SELECT id FROM users WHERE identity_phone = ? AND id <> ? LIMIT 1", [updatePhone, counsellor.user_id]);
      if (rows.length) return res.status(409).json({ success: false, field: "phone", message: "This phone number is already used in this tenant." });
    }
    const updateCnic = req.body.cnic === undefined ? null : String(req.body.cnic).replace(/\D/g, "");
    if (updateCnic) {
      const [rows] = await rawDb.query("SELECT id FROM users WHERE identity_cnic = ? AND id <> ? LIMIT 1", [updateCnic, counsellor.user_id]);
      if (rows.length) return res.status(409).json({ success: false, field: "cnic", message: "This CNIC is already used in this tenant." });
    }

    const oldEmail = counsellor.email;

    const fields = ["name", "father_name", "email", "phone", "cnic", "address", "status", "role"];
    const changes = [];

    fields.forEach((field) => {
      if (
        req.body[field] !== undefined &&
        String(req.body[field]) !== String(counsellor[field])
      ) {
        changes.push(`${field}: "${counsellor[field]}" → "${req.body[field]}"`);
      }
    });

    // Update counsellor
    const { business_id: _ignoredBusinessId, ...counsellorUpdates } = req.body;
    if (counsellorUpdates.email) counsellorUpdates.email = String(counsellorUpdates.email).trim().toLowerCase();
    if (counsellorUpdates.phone) counsellorUpdates.phone = String(counsellorUpdates.phone).trim();
    if (counsellorUpdates.cnic) counsellorUpdates.cnic = String(counsellorUpdates.cnic).replace(/\D/g, "");
    await Counsellor.update(counsellorUpdates, { where: businessScopedWhere(req, counsellor.id) });

    // Update associated user
    const updateUserData = {
      name: req.body.name || counsellor.name,
      email: req.body.email ? String(req.body.email).trim().toLowerCase() : counsellor.email,
      identity_phone: req.body.phone !== undefined ? String(req.body.phone).replace(/\D/g, "") || null : undefined,
      identity_cnic: req.body.cnic !== undefined ? String(req.body.cnic).replace(/\D/g, "") || null : undefined,
    };
    
    // Only update is_active if status is explicitly provided
    if (req.body.status !== undefined) {
      updateUserData.is_active = req.body.status === "active";
    }

    Object.keys(updateUserData).forEach((key) => updateUserData[key] === undefined && delete updateUserData[key]);
    await User.update(updateUserData, { where: { id: counsellor.user_id, business_id: counsellor.business_id } });

    if (req.user) {
      await logActivity({
        leadId: null,
        actionType: "counsellor_updated",
        note:
          changes.length > 0
            ? `Counsellor "${counsellor.name}" updated — ${changes.join(" · ")}`
            : `Counsellor "${counsellor.name}" updated`,
        performedBy: req.user.id,
        performedByRole: req.user.role,
        performedByName: req.user.name,
      });
    }

    const updatedCounsellor = await Counsellor.findOne({ where: businessScopedWhere(req, counsellor.id) });
    
    // Get updated user data
    const [userData] = await rawDb.query(
      'SELECT id, name, email, is_active FROM users WHERE id = ?',
      [updatedCounsellor.user_id]
    );

    res.json({
      success: true,
      message: "Counsellor updated successfully",
      data: {
        ...updatedCounsellor,
        user: userData || null
      }
    });
  } catch (error) {
    console.error("Update counsellor error:", error);
    res.status(500).json({ 
      success: false,
      message: error.message 
    });
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// DELETE COUNSELLOR (Soft Delete)
// ──────────────────────────────────────────────────────────────────────────────
export async function deleteCounsellor(req, res) {
  try {
    const counsellor = await Counsellor.findOne({ where: businessScopedWhere(req, req.params.id) });
    if (!counsellor) {
      return res.status(404).json({ 
        success: false,
        message: "Counsellor not found" 
      });
    }

    await Counsellor.update(
      {
        is_deleted: true,
        status: "inactive",
      },
      { where: businessScopedWhere(req, counsellor.id) }
    );

    try {
      const user = await User.findOne({
        where: {
          email: counsellor.email,
          role: "counsellor",
        },
      });

      if (user) {
        await User.update(
          {
            is_active: false,
            is_deleted: true,
          },
          { where: { id: user.id } }
        );
      }
    } catch {
      // koi linked user record nahi mila - deactivate karne ko kuch nahi
    }

    await Lead.update(
      { counsellor_id: null },
      { where: { counsellor_id: counsellor.id, ...(req.user?.role === "admin" ? { business_id: Number(req.user.businessId) } : {}) } }
    );

    if (req.user) {
      await logActivity({
        leadId: null,
        actionType: "counsellor_deleted",
        note: `Counsellor "${counsellor.name}" soft deleted`,
        performedBy: req.user.id,
        performedByRole: req.user.role,
        performedByName: req.user.name,
      });
    }

    res.json({
      success: true,
      message: "Counsellor deleted successfully",
    });
  } catch (error) {
    console.error("Error in deleteCounsellor:", error);
    res.status(500).json({
      success: false,
      message: "Failed to delete counsellor",
      error: error.message,
    });
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// GET COUNSELLOR STATS
// ──────────────────────────────────────────────────────────────────────────────
export async function getCounsellorStats(req, res) {
  try {
    const scope = businessScope(req, "c");
    const [totalResult] = await rawDb.query(`
      SELECT COUNT(*) as total 
      FROM counsellors c
      WHERE c.is_deleted = 0 AND ${scope.sql}
    `, scope.params);

    const [activeResult] = await rawDb.query(`
      SELECT COUNT(*) as active 
      FROM counsellors c
      WHERE c.status = 'active' AND c.is_deleted = 0 AND ${scope.sql}
    `, scope.params);

    const leadScope = businessScope(req, "l");
    const [leadsResult] = await rawDb.query(`
      SELECT COUNT(*) as totalLeads 
      FROM leads l
      WHERE l.is_deleted = 0 AND ${leadScope.sql}
    `, leadScope.params);

    res.json({
      success: true,
      data: {
        total: totalResult?.total || 0,
        active: activeResult?.active || 0,
        totalLeads: leadsResult?.totalLeads || 0,
      },
    });
  } catch (error) {
    console.error("Get counsellor stats error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch stats",
      error: error.message,
    });
  }
}

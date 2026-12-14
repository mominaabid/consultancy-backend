import jwt from "jsonwebtoken";
import db from "../../config/db.js";
import { sendSystemUserSetupEmail } from "../../services/email.service.js";

const PERMISSIONS = new Set(["admin", "counsellor", "processing_officer", "student"]);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PAKISTAN_MOBILE_RE = /^(?:03\d{9}|923\d{9}|00923\d{9})$/;

function businessIdFor(req) {
  return Number(req.user?.businessId);
}

export async function listSystemRoles(req, res) {
  const businessId = businessIdFor(req);
  if (!Number.isSafeInteger(businessId) || businessId < 1) return res.status(400).json({ success: false, message: "Select a business first." });
  try {
    const [roles] = await db.execute(
      `SELECT r.id, r.name, DATE_FORMAT(r.created_at, '%Y-%m-%d %H:%i:%s') AS created_at, COUNT(u.id) AS assigned_users
       FROM system_roles r
       LEFT JOIN users u ON u.job_role_id = r.id AND COALESCE(u.is_deleted, 0) = 0
       WHERE r.business_id = ? GROUP BY r.id, r.name, r.created_at ORDER BY r.name`,
      [businessId],
    );
    return res.json({ success: true, data: roles });
  } catch (error) {
    console.error("List system roles failed:", error);
    return res.status(500).json({ success: false, message: "Could not load roles." });
  }
}

export async function updateSystemRole(req, res) {
  const businessId = businessIdFor(req);
  const roleId = Number(req.params.id);
  const name = String(req.body?.name || "").trim();
  if (!Number.isSafeInteger(businessId) || businessId < 1) return res.status(400).json({ success: false, message: "Select a business first." });
  if (!Number.isSafeInteger(roleId) || roleId < 1) return res.status(400).json({ success: false, message: "Invalid role." });
  if (!name || name.length > 100) return res.status(400).json({ success: false, message: "Enter a role name of 1 to 100 characters." });
  try {
    const [[existing]] = await db.execute("SELECT id FROM system_roles WHERE id = ? AND business_id = ? LIMIT 1", [roleId, businessId]);
    if (!existing) return res.status(404).json({ success: false, message: "Role not found." });
    await db.execute("UPDATE system_roles SET name = ? WHERE id = ? AND business_id = ?", [name, roleId, businessId]);
    return res.json({ success: true, data: { id: roleId, name }, message: "Role updated." });
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY") return res.status(409).json({ success: false, message: "That role already exists." });
    console.error("Update system role failed:", error);
    return res.status(500).json({ success: false, message: "Could not update role." });
  }
}

export async function deleteSystemRole(req, res) {
  const businessId = businessIdFor(req);
  const roleId = Number(req.params.id);
  if (!Number.isSafeInteger(businessId) || businessId < 1) return res.status(400).json({ success: false, message: "Select a business first." });
  if (!Number.isSafeInteger(roleId) || roleId < 1) return res.status(400).json({ success: false, message: "Invalid role." });
  try {
    const [[role]] = await db.execute("SELECT id FROM system_roles WHERE id = ? AND business_id = ? LIMIT 1", [roleId, businessId]);
    if (!role) return res.status(404).json({ success: false, message: "Role not found." });
    const [[assignment]] = await db.execute("SELECT COUNT(*) AS assigned_users FROM users WHERE job_role_id = ? AND COALESCE(is_deleted, 0) = 0", [roleId]);
    if (Number(assignment.assigned_users) > 0) return res.status(409).json({ success: false, message: "This role is assigned to users. Reassign or remove those users before deleting it." });
    await db.execute("DELETE FROM system_roles WHERE id = ? AND business_id = ?", [roleId, businessId]);
    return res.json({ success: true, message: "Role deleted." });
  } catch (error) {
    console.error("Delete system role failed:", error);
    return res.status(500).json({ success: false, message: "Could not delete role." });
  }
}

export async function createSystemRole(req, res) {
  const businessId = businessIdFor(req);
  const name = String(req.body?.name || "").trim();
  if (!Number.isSafeInteger(businessId) || businessId < 1) return res.status(400).json({ success: false, message: "Select a business first." });
  if (!name || name.length > 100) return res.status(400).json({ success: false, message: "Enter a role name of 1 to 100 characters." });
  try {
    const [result] = await db.execute("INSERT INTO system_roles (business_id, name, created_by) VALUES (?, ?, ?)", [businessId, name, req.user.id]);
    const [[role]] = await db.execute("SELECT id, name, DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS created_at, 0 AS assigned_users FROM system_roles WHERE id = ? LIMIT 1", [result.insertId]);
    return res.status(201).json({ success: true, data: role, message: "Role added." });
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY") return res.status(409).json({ success: false, message: "That role already exists." });
    console.error("Create system role failed:", error);
    return res.status(500).json({ success: false, message: "Could not create role." });
  }
}

export async function listSystemUsers(req, res) {
  const businessId = businessIdFor(req);
  if (!Number.isSafeInteger(businessId) || businessId < 1) return res.status(400).json({ success: false, message: "Select a business first." });
  try {
    const [users] = await db.execute(
      `SELECT u.id, u.name, u.email, u.identity_phone AS phone, u.identity_cnic AS cnic,
              u.address, u.role AS permission, u.is_active, u.job_role_id,
              r.name AS role_name, u.created_at
       FROM users u INNER JOIN system_roles r ON r.id = u.job_role_id AND r.business_id = u.business_id
       WHERE u.business_id = ? AND COALESCE(u.is_deleted, 0) = 0
       ORDER BY u.created_at DESC, u.id DESC`,
      [businessId],
    );
    return res.json({ success: true, data: users });
  } catch (error) {
    console.error("List system users failed:", error);
    return res.status(500).json({ success: false, message: "Could not load users." });
  }
}

export async function createSystemUser(req, res) {
  const businessId = businessIdFor(req);
  const name = String(req.body?.name || "").trim();
  const email = String(req.body?.email || "").trim().toLowerCase();
  const phoneInput = String(req.body?.phone || "").trim();
  const phoneDigits = phoneInput.replace(/\D/g, "");
  const phone = phoneDigits.startsWith("0092") ? `0${phoneDigits.slice(4)}` : phoneDigits.startsWith("92") ? `0${phoneDigits.slice(2)}` : phoneDigits;
  const cnic = String(req.body?.cnic || "").replace(/\D/g, "");
  const address = String(req.body?.address || "").trim();
  const permission = String(req.body?.permission || "");
  const jobRoleId = Number(req.body?.jobRoleId);

  if (!Number.isSafeInteger(businessId) || businessId < 1) return res.status(400).json({ success: false, message: "Select a business first." });
  if (!name || name.length > 255) return res.status(400).json({ success: false, field: "name", message: "Enter a valid name." });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ success: false, field: "email", message: "Enter a valid email address." });
  if (!PAKISTAN_MOBILE_RE.test(phone)) return res.status(400).json({ success: false, field: "phone", message: "Enter a valid Pakistan mobile number, such as 03XXXXXXXXX." });
  if (cnic.length !== 13) return res.status(400).json({ success: false, field: "cnic", message: "CNIC must contain 13 digits." });
  if (!address || address.length > 1000) return res.status(400).json({ success: false, field: "address", message: "Enter an address (up to 1,000 characters)." });
  if (!PERMISSIONS.has(permission)) return res.status(400).json({ success: false, field: "permission", message: "Choose a valid permission." });
  if (!Number.isSafeInteger(jobRoleId) || jobRoleId < 1) return res.status(400).json({ success: false, field: "jobRoleId", message: "Choose a role." });

  const connection = await db.getConnection();
  let createdUserId;
  try {
    await connection.beginTransaction();
    const [[roleRow]] = await connection.execute("SELECT id FROM system_roles WHERE id = ? AND business_id = ? LIMIT 1", [jobRoleId, businessId]);
    if (!roleRow) {
      await connection.rollback();
      return res.status(400).json({ success: false, field: "jobRoleId", message: "Choose a role from this business." });
    }
    const [[duplicate]] = await connection.execute(
      "SELECT id, email, identity_phone, identity_cnic FROM users WHERE is_deleted = 0 AND (LOWER(email) = ? OR identity_phone = ? OR identity_cnic = ?) LIMIT 1",
      [email, phone, cnic],
    );
    if (duplicate) {
      await connection.rollback();
      const field = duplicate.email?.toLowerCase() === email ? "email" : duplicate.identity_phone === phone ? "phone" : "cnic";
      return res.status(409).json({ success: false, field, message: `A user with this ${field} already exists.` });
    }

    const [insert] = await connection.execute(
      `INSERT INTO users (name, email, password_hash, role, is_active, business_id, is_deleted,
                          identity_phone, identity_cnic, job_role_id, address)
       VALUES (?, ?, 'PENDING_SETUP', ?, 0, ?, 0, ?, ?, ?, ?)`,
      [name, email, permission, businessId, phone, cnic, jobRoleId, address],
    );
    createdUserId = insert.insertId;

    if (permission === "counsellor") {
      await connection.execute(
        `INSERT INTO counsellors (user_id, name, father_name, email, phone, cnic, address, role, business_id, status)
         VALUES (?, ?, NULL, ?, ?, ?, ?, 'counsellor', ?, 'active')`,
        [createdUserId, name, email, phone, cnic, address, businessId],
      );
    } else if (permission === "processing_officer") {
      await connection.execute(
        `INSERT INTO processing_officers (user_id, name, father_name, email, phone, cnic, address, role, business_id, status)
         VALUES (?, ?, NULL, ?, ?, ?, ?, 'processing_officer', ?, 'active')`,
        [createdUserId, name, email, phone, cnic, address, businessId],
      );
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback().catch(() => {});
    if (error.code === "ER_DUP_ENTRY") return res.status(409).json({ success: false, message: "A user with this email, phone, or CNIC already exists." });
    console.error("Create system user failed:", error);
    return res.status(500).json({ success: false, message: "Could not create user." });
  } finally {
    connection.release();
  }

  const token = jwt.sign(
    { id: createdUserId, email, role: permission, purpose: "setup", systemUserInvite: true, tenantId: req.tenant.id, companyCode: req.tenant.code },
    process.env.JWT_SECRET,
    { expiresIn: "24h" },
  );
  const setupLink = `${(process.env.FRONTEND_URL || "http://localhost:5173").replace(/\/$/, "")}/setup-password?companyCode=${encodeURIComponent(req.tenant.code)}&token=${encodeURIComponent(token)}`;
  setImmediate(async () => {
    try {
      await sendSystemUserSetupEmail({ name, email, companyName: req.tenant.name, companyCode: req.tenant.code, permission, businessId, setupLink });
    } catch (error) {
      console.error("System user setup email failed:", error);
    }
  });
  return res.status(201).json({
    success: true,
    data: { id: createdUserId, name, email, phone, cnic, address, permission, job_role_id: jobRoleId, invitation_pending: true },
    message: "User added. Password setup email is being sent.",
  });
}

export async function updateSystemUser(req, res) {
  const businessId = businessIdFor(req);
  const userId = Number(req.params.id);
  const name = String(req.body?.name || "").trim();
  const email = String(req.body?.email || "").trim().toLowerCase();
  const phoneDigits = String(req.body?.phone || "").replace(/\D/g, "");
  const phone = phoneDigits.startsWith("0092") ? `0${phoneDigits.slice(4)}` : phoneDigits.startsWith("92") ? `0${phoneDigits.slice(2)}` : phoneDigits;
  const cnic = String(req.body?.cnic || "").replace(/\D/g, "");
  const address = String(req.body?.address || "").trim();
  const jobRoleId = Number(req.body?.jobRoleId);
  if (!Number.isSafeInteger(businessId) || businessId < 1) return res.status(400).json({ success: false, message: "Select a business first." });
  if (!Number.isSafeInteger(userId) || userId < 1) return res.status(400).json({ success: false, message: "Invalid user." });
  if (!name || name.length > 255) return res.status(400).json({ success: false, message: "Enter a valid name." });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ success: false, message: "Enter a valid email address." });
  if (!PAKISTAN_MOBILE_RE.test(phone)) return res.status(400).json({ success: false, message: "Enter a valid Pakistan mobile number, such as 03XXXXXXXXX." });
  if (cnic.length !== 13) return res.status(400).json({ success: false, message: "CNIC must contain 13 digits." });
  if (!address || address.length > 1000) return res.status(400).json({ success: false, message: "Enter an address (up to 1,000 characters)." });
  if (!Number.isSafeInteger(jobRoleId) || jobRoleId < 1) return res.status(400).json({ success: false, message: "Choose a role." });

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [[user]] = await connection.execute(
      "SELECT id, role FROM users WHERE id = ? AND business_id = ? AND COALESCE(is_deleted, 0) = 0 LIMIT 1",
      [userId, businessId],
    );
    if (!user) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: "User not found." });
    }
    const [[roleRow]] = await connection.execute("SELECT id FROM system_roles WHERE id = ? AND business_id = ? LIMIT 1", [jobRoleId, businessId]);
    if (!roleRow) {
      await connection.rollback();
      return res.status(400).json({ success: false, message: "Choose a role from this business." });
    }
    const [[duplicate]] = await connection.execute(
      "SELECT id, email, identity_phone, identity_cnic FROM users WHERE id <> ? AND COALESCE(is_deleted, 0) = 0 AND (LOWER(email) = ? OR identity_phone = ? OR identity_cnic = ?) LIMIT 1",
      [userId, email, phone, cnic],
    );
    if (duplicate) {
      await connection.rollback();
      const field = duplicate.email?.toLowerCase() === email ? "email" : duplicate.identity_phone === phone ? "phone" : "cnic";
      return res.status(409).json({ success: false, message: `A user with this ${field} already exists.` });
    }
    await connection.execute(
      "UPDATE users SET name = ?, email = ?, identity_phone = ?, identity_cnic = ?, address = ?, job_role_id = ? WHERE id = ? AND business_id = ?",
      [name, email, phone, cnic, address, jobRoleId, userId, businessId],
    );
    if (user.role === "counsellor") {
      await connection.execute("UPDATE counsellors SET name = ?, email = ?, phone = ?, cnic = ?, address = ? WHERE user_id = ?", [name, email, phone, cnic, address, userId]);
    } else if (user.role === "processing_officer") {
      await connection.execute("UPDATE processing_officers SET name = ?, email = ?, phone = ?, cnic = ?, address = ? WHERE user_id = ?", [name, email, phone, cnic, address, userId]);
    }
    await connection.commit();
    return res.json({ success: true, message: "User updated." });
  } catch (error) {
    await connection.rollback().catch(() => {});
    if (error.code === "ER_DUP_ENTRY") return res.status(409).json({ success: false, message: "A user with this email, phone, or CNIC already exists." });
    console.error("Update system user failed:", error);
    return res.status(500).json({ success: false, message: "Could not update user." });
  } finally {
    connection.release();
  }
}

export async function deleteSystemUser(req, res) {
  const businessId = businessIdFor(req);
  const userId = Number(req.params.id);
  if (!Number.isSafeInteger(businessId) || businessId < 1) return res.status(400).json({ success: false, message: "Select a business first." });
  if (!Number.isSafeInteger(userId) || userId < 1) return res.status(400).json({ success: false, message: "Invalid user." });
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [[user]] = await connection.execute("SELECT id, role FROM users WHERE id = ? AND business_id = ? AND COALESCE(is_deleted, 0) = 0 LIMIT 1", [userId, businessId]);
    if (!user) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: "User not found." });
    }
    await connection.execute("UPDATE users SET is_active = 0, is_deleted = 1 WHERE id = ? AND business_id = ?", [userId, businessId]);
    if (user.role === "counsellor") await connection.execute("UPDATE counsellors SET is_deleted = 1, status = 'inactive' WHERE user_id = ?", [userId]);
    if (user.role === "processing_officer") await connection.execute("UPDATE processing_officers SET is_deleted = 1, status = 'inactive' WHERE user_id = ?", [userId]);
    await connection.commit();
    return res.json({ success: true, message: "User deleted." });
  } catch (error) {
    await connection.rollback().catch(() => {});
    console.error("Delete system user failed:", error);
    return res.status(500).json({ success: false, message: "Could not delete user." });
  } finally {
    connection.release();
  }
}

export async function resendSystemUserInvitation(req, res) {
  const businessId = businessIdFor(req);
  const userId = Number(req.params.id);
  if (!Number.isSafeInteger(businessId) || businessId < 1) return res.status(400).json({ success: false, message: "Select a business first." });
  if (!Number.isSafeInteger(userId) || userId < 1) return res.status(400).json({ success: false, message: "Invalid user." });
  try {
    const [[user]] = await db.execute(
      "SELECT id, name, email, role FROM users WHERE id = ? AND business_id = ? AND COALESCE(is_deleted, 0) = 0 LIMIT 1",
      [userId, businessId],
    );
    if (!user) return res.status(404).json({ success: false, message: "User not found." });
    if (!PERMISSIONS.has(user.role)) return res.status(400).json({ success: false, message: "This account cannot use the setup invitation flow." });
    const [[state]] = await db.execute("SELECT password_hash, is_active FROM users WHERE id = ? LIMIT 1", [userId]);
    if (Number(state.is_active) === 1 || state.password_hash !== "PENDING_SETUP") {
      return res.status(409).json({ success: false, message: "This user has already set up their password." });
    }
    const token = jwt.sign(
      { id: user.id, email: user.email, role: user.role, purpose: "setup", systemUserInvite: true, tenantId: req.tenant.id, companyCode: req.tenant.code },
      process.env.JWT_SECRET,
      { expiresIn: "24h" },
    );
    const setupLink = `${(process.env.FRONTEND_URL || "http://localhost:5173").replace(/\/$/, "")}/setup-password?companyCode=${encodeURIComponent(req.tenant.code)}&token=${encodeURIComponent(token)}`;
    await sendSystemUserSetupEmail({ name: user.name, email: user.email, companyName: req.tenant.name, companyCode: req.tenant.code, permission: user.role, businessId, setupLink });
    return res.json({ success: true, message: "Setup invitation resent." });
  } catch (error) {
    console.error("Resend system user invitation failed:", error);
    return res.status(500).json({ success: false, message: "Could not resend the setup invitation." });
  }
}

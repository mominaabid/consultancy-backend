import { randomBytes, createHash } from "node:crypto";
import bcrypt from "bcryptjs";
import db from "../../config/db.js";
import { sendBusinessAdminInvitationEmail } from "../../services/email.service.js";

const invitationHash = (token) => createHash("sha256").update(token).digest("hex");
const isSuperAdmin = (req) => req.user?.role === "super_admin";

function requireSuperAdmin(req, res) {
  if (isSuperAdmin(req)) return true;
  res.status(403).json({ success: false, message: "Super Admin access is required." });
  return false;
}

function makeBusinessCode(name) {
  const prefix = String(name).normalize("NFKD").replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "").toUpperCase().slice(0, 30) || "BUSINESS";
  return `${prefix}-${randomBytes(3).toString("hex").toUpperCase()}`;
}

async function issueInvitation({ connection, user, business, tenant, frontendUrl }) {
  const rawToken = randomBytes(32).toString("base64url");
  const tokenHash = invitationHash(rawToken);
  // Resend queries return a user row with business_id, while create flows pass
  // a business row with id. Prefer the explicit business_id when present.
  const businessId = business.business_id ?? business.id;
  await connection.execute(
    `INSERT INTO business_admin_invitations (user_id, business_id, token_hash, expires_at, created_by)
     VALUES (?, ?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 24 HOUR), ?)
     ON DUPLICATE KEY UPDATE business_id = VALUES(business_id), token_hash = VALUES(token_hash),
       expires_at = VALUES(expires_at), used_at = NULL, created_by = VALUES(created_by), created_at = UTC_TIMESTAMP()`,
    [user.id, businessId, tokenHash, user.invited_by],
  );
  const setupLink = `${frontendUrl.replace(/\/$/, "")}/business-admin/setup-password?companyCode=${encodeURIComponent(tenant.code)}&token=${encodeURIComponent(rawToken)}`;
  await sendBusinessAdminInvitationEmail({ name: user.name, email: user.email, companyName: tenant.name, companyCode: tenant.code, businessId: business.id, businessName: business.business_name, setupLink });
}

export async function listBusinesses(req, res) {
  if (!requireSuperAdmin(req, res)) return;
  try {
    const search = String(req.query.search || "").trim();
    const status = ["active", "inactive"].includes(req.query.status) ? req.query.status : null;
    const params = [];
    const clauses = [];
    if (search) {
      clauses.push("(b.business_name LIKE ? OR b.business_code LIKE ? OR b.email LIKE ? OR b.phone LIKE ?)");
      params.push(...Array(4).fill(`%${search}%`));
    }
    if (status) { clauses.push("b.status = ?"); params.push(status); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const [rows] = await db.execute(
      `SELECT b.*,
        (SELECT au.id FROM users au WHERE au.business_id = b.id AND au.role = 'admin' AND au.is_deleted = 0 ORDER BY au.id LIMIT 1) AS admin_id,
        (SELECT au.name FROM users au WHERE au.business_id = b.id AND au.role = 'admin' AND au.is_deleted = 0 ORDER BY au.id LIMIT 1) AS admin_name,
        (SELECT au.email FROM users au WHERE au.business_id = b.id AND au.role = 'admin' AND au.is_deleted = 0 ORDER BY au.id LIMIT 1) AS admin_email,
        (SELECT au.identity_phone FROM users au WHERE au.business_id = b.id AND au.role = 'admin' AND au.is_deleted = 0 ORDER BY au.id LIMIT 1) AS admin_phone,
        (SELECT COUNT(*) FROM users bu WHERE bu.business_id = b.id AND bu.is_deleted = 0) AS user_count
       FROM businesses b ${where} ORDER BY b.created_at DESC, b.id DESC LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    const [[{ total }]] = await db.execute(`SELECT COUNT(*) AS total FROM businesses b ${where}`, params);
    res.json({ success: true, data: rows, pagination: { total, limit, offset } });
  } catch (error) {
    console.error("List businesses failed:", error);
    res.status(500).json({ success: false, message: "Could not load branches." });
  }
}

export async function createBusiness(req, res) {
  if (!requireSuperAdmin(req, res)) return;
  const businessName = String(req.body?.businessName || "").trim();
  const email = String(req.body?.email || "").trim().toLowerCase();
  const adminName = String(req.body?.adminName || "").trim();
  const adminEmail = String(req.body?.adminEmail || "").trim().toLowerCase();
  if (!businessName || !adminName || !/^\S+@\S+\.\S+$/.test(adminEmail)) {
    return res.status(400).json({ success: false, message: "Branch name, administrator name, and valid administrator email are required." });
  }
  const connection = await db.getConnection();
  let business;
  let invitationUser;
  try {
    await connection.beginTransaction();
    const [duplicateBusinesses] = await connection.execute(
      "SELECT id FROM businesses WHERE LOWER(business_name) = LOWER(?) OR (? <> '' AND LOWER(email) = LOWER(?)) LIMIT 1",
      [businessName, email, email],
    );
    if (duplicateBusinesses.length) throw Object.assign(new Error("A branch with this name or email already exists."), { status: 409 });
    const code = makeBusinessCode(businessName);
    const [result] = await connection.execute(
      `INSERT INTO businesses (business_name, business_code, email, phone, address, status, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [businessName, code, email || null, req.body.phone || null, req.body.address || null, req.body.status === "inactive" ? "inactive" : "active", req.user.id],
    );
    business = { id: result.insertId, business_name: businessName, business_code: code };
    const [adminResult] = await connection.execute(
      "INSERT INTO users (name, email, password_hash, role, is_active, business_id, is_deleted) VALUES (?, ?, 'PENDING_SETUP', 'admin', 0, ?, 0)",
      [adminName, adminEmail, business.id],
    );
    invitationUser = { id: adminResult.insertId, name: adminName, email: adminEmail };
    invitationUser.invited_by = req.user.id;
    await connection.commit();
  } catch (error) {
    await connection.rollback().catch(() => {});
    if (error.status) return res.status(error.status).json({ success: false, message: error.message });
    if (error.code === "ER_DUP_ENTRY" || Number(error.errno) === 1062) return res.status(409).json({ success: false, message: "A branch with this name or email already exists." });
    console.error("Create business failed:", error);
    return res.status(500).json({ success: false, message: "Could not create business." });
  } finally {
    connection.release();
  }

  let invitationSent = false;
  try {
    await issueInvitation({ connection: db, user: invitationUser, business, tenant: req.tenant, frontendUrl: process.env.FRONTEND_URL || "http://localhost:5173" });
    invitationSent = true;
  } catch (error) {
    console.error("Business invitation email failed:", error);
  }
  return res.status(201).json({ success: true, data: { ...business, admin: { id: invitationUser.id, name: invitationUser.name, email: invitationUser.email }, invitationSent }, message: invitationSent ? "Branch created and invitation sent." : "Branch created; invitation email could not be sent. Use Resend invitation to retry." });
}

export async function updateBusiness(req, res) {
  if (!requireSuperAdmin(req, res)) return;
  const { id } = req.params;
  const { businessName, email, phone, address, status } = req.body || {};
  if (status != null && !["active", "inactive"].includes(status)) return res.status(400).json({ success: false, message: "Status must be active or inactive." });
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [[current]] = await connection.execute("SELECT id FROM businesses WHERE id = ? FOR UPDATE", [id]);
    if (!current) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: "Business not found." });
    }
    if (businessName?.trim()) {
      const [[duplicate]] = await connection.execute("SELECT id FROM businesses WHERE LOWER(business_name) = LOWER(?) AND id <> ? LIMIT 1", [businessName.trim(), id]);
      if (duplicate) {
        await connection.rollback();
        return res.status(409).json({ success: false, message: "A branch with this name already exists." });
      }
    }
    await connection.execute(
      `UPDATE businesses SET business_name = COALESCE(?, business_name), email = COALESCE(?, email), phone = COALESCE(?, phone), address = COALESCE(?, address), status = COALESCE(?, status)
       WHERE id = ?`,
      [businessName?.trim() || null, email == null ? null : (email.trim() || null), phone == null ? null : (phone || null), address == null ? null : (address || null), status || null, id],
    );
    await connection.commit();
    res.json({ success: true, message: "Branch updated." });
  } catch (error) {
    await connection.rollback().catch(() => {});
    if (error.code === "ER_DUP_ENTRY" || Number(error.errno) === 1062) return res.status(409).json({ success: false, message: "A branch with this name or email already exists." });
    console.error("Update business failed:", error);
    res.status(500).json({ success: false, message: "Could not update business." });
  } finally { connection.release(); }
}

export async function listBusinessUsers(req, res) {
  if (!requireSuperAdmin(req, res)) return;
  try {
    const [rows] = await db.execute(
      "SELECT id, name, email, role, is_active, business_id, created_at FROM users WHERE business_id = ? AND is_deleted = 0 ORDER BY created_at DESC",
      [req.params.id],
    );
    res.json({ success: true, data: rows });
  } catch (error) {
    console.error("List business users failed:", error);
    res.status(500).json({ success: false, message: "Could not load business users." });
  }
}

export async function listAssignableBusinessAdmins(req, res) {
  if (!requireSuperAdmin(req, res)) return;
  try {
    const businessId = Number(req.query.businessId) || 0;
    const [rows] = await db.execute(
      `SELECT u.id, u.name, u.email, u.identity_phone AS phone, u.role, u.business_id,
              u.is_active, b.business_name AS assigned_business_name
       FROM users u LEFT JOIN businesses b ON b.id = u.business_id
       WHERE u.role = 'admin' AND u.is_deleted = 0 AND (u.business_id IS NULL OR u.business_id = ?)
       ORDER BY u.business_id IS NULL, u.name, u.id`,
      [businessId],
    );
    res.json({ success: true, data: rows });
  } catch (error) {
    console.error("List assignable admins failed:", error);
    res.status(500).json({ success: false, message: "Could not load admin accounts." });
  }
}

export async function assignBusinessAdmin(req, res) {
  if (!requireSuperAdmin(req, res)) return;
  const userId = Number(req.body?.userId);
  const businessId = Number(req.params.id);
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [[business]] = await connection.execute("SELECT id, business_name, status FROM businesses WHERE id = ? FOR UPDATE", [businessId]);
    if (!business) { await connection.rollback(); return res.status(404).json({ success: false, message: "Business not found." }); }
    if (business.status !== "active") { await connection.rollback(); return res.status(400).json({ success: false, message: "Activate the business before assigning an administrator." }); }
    const [currentAdmins] = await connection.execute("SELECT id FROM users WHERE business_id = ? AND role = 'admin' AND is_deleted = 0 FOR UPDATE", [businessId]);
    if (currentAdmins.some((admin) => Number(admin.id) !== userId)) {
      await connection.rollback();
      return res.status(409).json({ success: false, message: "Unassign the current administrator before assigning another." });
    }
    const [[user]] = await connection.execute("SELECT id, name, email, role, business_id FROM users WHERE id = ? AND is_deleted = 0 FOR UPDATE", [userId]);
    if (!user || user.role !== "admin") { await connection.rollback(); return res.status(400).json({ success: false, message: "Select an existing Admin account." }); }
    if (user.business_id != null && Number(user.business_id) !== businessId) {
      await connection.rollback();
      return res.status(409).json({ success: false, message: "This administrator is already assigned to another branch." });
    }
    await connection.execute("UPDATE users SET business_id = ? WHERE id = ?", [businessId, userId]);
    await connection.commit();
    res.json({ success: true, message: `Admin assigned to branch ${business.business_name}. They can sign in using their email address.` });
  } catch (error) {
    await connection.rollback().catch(() => {});
    console.error("Assign admin failed:", error);
    if (error.status) return res.status(error.status).json({ success: false, message: error.message });
    res.status(500).json({ success: false, message: error.message || "Could not assign admin." });
  } finally { connection.release(); }
}

export async function createBranchAdmin(req, res) {
  if (!requireSuperAdmin(req, res)) return;
  const businessId = Number(req.params.id);
  const name = String(req.body?.name || "").trim();
  const email = String(req.body?.email || "").trim().toLowerCase();
  if (!name || !/^\S+@\S+\.\S+$/.test(email)) {
    return res.status(400).json({ success: false, message: "Enter an administrator name and a valid email address." });
  }

  const connection = await db.getConnection();
  let business;
  let user;
  try {
    await connection.beginTransaction();
    const [[branch]] = await connection.execute("SELECT id, business_name, status FROM businesses WHERE id = ? FOR UPDATE", [businessId]);
    if (!branch) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: "Branch not found." });
    }
    if (branch.status !== "active") {
      await connection.rollback();
      return res.status(400).json({ success: false, message: "Activate the branch before adding an administrator." });
    }
    const [[assigned]] = await connection.execute("SELECT id FROM users WHERE business_id = ? AND role = 'admin' AND is_deleted = 0 LIMIT 1 FOR UPDATE", [businessId]);
    if (assigned) {
      await connection.rollback();
      return res.status(409).json({ success: false, message: "Unassign the current administrator before adding another." });
    }
    const [[existing]] = await connection.execute("SELECT id FROM users WHERE LOWER(email) = LOWER(?) AND is_deleted = 0 LIMIT 1", [email]);
    if (existing) {
      await connection.rollback();
      return res.status(409).json({ success: false, message: "This email already belongs to an account. Select that admin from the list instead." });
    }
    const [result] = await connection.execute(
      "INSERT INTO users (name, email, password_hash, role, is_active, business_id, is_deleted) VALUES (?, ?, 'PENDING_SETUP', 'admin', 0, ?, 0)",
      [name, email, businessId],
    );
    business = branch;
    user = { id: result.insertId, name, email, invited_by: req.user.id };
    await connection.commit();
  } catch (error) {
    await connection.rollback().catch(() => {});
    if (error.code === "ER_DUP_ENTRY" || Number(error.errno) === 1062) return res.status(409).json({ success: false, message: "This email already belongs to an account." });
    console.error("Create branch admin failed:", error);
    return res.status(500).json({ success: false, message: "Could not add the administrator." });
  } finally {
    connection.release();
  }

  let invitationSent = false;
  try {
    await issueInvitation({ connection: db, user, business, tenant: req.tenant, frontendUrl: process.env.FRONTEND_URL || "http://localhost:5173" });
    invitationSent = true;
  } catch (error) {
    console.error("Branch admin invitation email failed:", error);
  }
  return res.status(201).json({
    success: true,
    data: { admin: { id: user.id, name: user.name, email: user.email }, invitationSent },
    message: invitationSent ? "Administrator added and setup invitation sent." : "Administrator added, but the setup email could not be sent. Use Resend invitation to retry.",
  });
}

export async function unassignBusinessAdmin(req, res) {
  if (!requireSuperAdmin(req, res)) return;
  const businessId = Number(req.params.id);
  const userId = Number(req.body?.userId);
  if (!Number.isInteger(userId) || userId < 1) return res.status(400).json({ success: false, message: "Select the administrator to unassign." });
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [[business]] = await connection.execute("SELECT id, business_name FROM businesses WHERE id = ? FOR UPDATE", [businessId]);
    if (!business) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: "Branch not found." });
    }
    const [[admin]] = await connection.execute(
      "SELECT id FROM users WHERE id = ? AND business_id = ? AND role = 'admin' AND is_deleted = 0 FOR UPDATE",
      [userId, businessId],
    );
    if (!admin) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: "This branch has no assigned administrator." });
    }
    await connection.execute("UPDATE users SET business_id = NULL WHERE id = ? AND business_id = ?", [userId, businessId]);
    await connection.execute("DELETE FROM business_admin_invitations WHERE business_id = ? AND user_id = ?", [businessId, userId]);
    await connection.commit();
    return res.json({ success: true, message: `Administrator unassigned from ${business.business_name}. You can now assign another administrator.` });
  } catch (error) {
    await connection.rollback().catch(() => {});
    console.error("Unassign admin failed:", error);
    return res.status(500).json({ success: false, message: "Could not unassign the administrator." });
  } finally {
    connection.release();
  }
}

export async function resendBusinessAdminInvitation(req, res) {
  if (!requireSuperAdmin(req, res)) return;
  try {
    const [[row]] = await db.execute(
      `SELECT u.id, u.name, u.email, b.id AS business_id, b.business_name
       FROM users u JOIN businesses b ON b.id = u.business_id
       WHERE u.id = ? AND u.role = 'admin' AND u.business_id = b.id AND u.password_hash = 'PENDING_SETUP' AND u.is_deleted = 0`,
      [req.params.userId],
    );
    if (!row) return res.status(404).json({ success: false, message: "Pending admin invitation not found." });
    await issueInvitation({ connection: db, user: { ...row, invited_by: req.user.id }, business: row, tenant: req.tenant, frontendUrl: process.env.FRONTEND_URL || "http://localhost:5173" });
    res.json({ success: true, message: "Invitation sent." });
  } catch (error) {
    console.error("Resend invitation failed:", error);
    res.status(502).json({ success: false, message: "Could not send invitation." });
  }
}

export async function verifyBusinessAdminInvitation(req, res) {
  try {
    const token = String(req.query.token || "");
    if (!token) return res.status(400).json({ success: false, valid: false, message: "Invitation token is required." });
    const [rows] = await db.execute(
      `SELECT i.user_id, i.business_id, i.expires_at, i.used_at, u.name, u.email, b.business_name
       FROM business_admin_invitations i JOIN users u ON u.id = i.user_id JOIN businesses b ON b.id = i.business_id
       WHERE i.token_hash = ? AND i.expires_at > UTC_TIMESTAMP() AND i.used_at IS NULL AND b.status = 'active' AND u.role = 'admin' AND u.business_id = b.id AND u.password_hash = 'PENDING_SETUP' AND u.is_active = 0 LIMIT 1`,
      [invitationHash(token)],
    );
    if (!rows.length) return res.status(400).json({ success: false, valid: false, message: "Invitation is invalid or expired." });
    const { name, email, business_name } = rows[0];
    res.json({ success: true, valid: true, user: { name, email, businessName: business_name, companyName: req.tenant.name } });
  } catch (error) {
    console.error("Verify business invitation failed:", error);
    res.status(500).json({ success: false, valid: false, message: "Could not verify invitation." });
  }
}

export async function completeBusinessAdminSetup(req, res) {
  const token = String(req.body?.token || "");
  const password = req.body?.password;
  if (!token || typeof password !== "string" || password.length < 8) return res.status(400).json({ success: false, message: "A valid invitation and password of at least 8 characters are required." });
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      `SELECT i.user_id FROM business_admin_invitations i JOIN users u ON u.id = i.user_id JOIN businesses b ON b.id = i.business_id
       WHERE i.token_hash = ? AND i.expires_at > UTC_TIMESTAMP() AND i.used_at IS NULL AND b.status = 'active' AND u.role = 'admin' AND u.business_id = b.id AND u.password_hash = 'PENDING_SETUP' AND u.is_active = 0 LIMIT 1 FOR UPDATE`,
      [invitationHash(token)],
    );
    if (!rows.length) { await connection.rollback(); return res.status(400).json({ success: false, message: "Invitation is invalid, expired, or already used." }); }
    const passwordHash = await bcrypt.hash(password, 10);
    await connection.execute("UPDATE users SET password_hash = ?, is_active = 1 WHERE id = ?", [passwordHash, rows[0].user_id]);
    await connection.execute("UPDATE business_admin_invitations SET used_at = UTC_TIMESTAMP() WHERE user_id = ? AND used_at IS NULL", [rows[0].user_id]);
    await connection.commit();
    res.json({ success: true, message: "Password set. You can now sign in with your email address." });
  } catch (error) {
    await connection.rollback().catch(() => {});
    console.error("Complete business admin setup failed:", error);
    res.status(500).json({ success: false, message: "Could not complete account setup." });
  } finally { connection.release(); }
}

export async function currentBusinessContext(req, res) {
  try {
    if (isSuperAdmin(req)) {
      const [businesses] = await db.execute("SELECT id, business_name, business_code, status FROM businesses ORDER BY business_name");
      const business = businesses.find((item) => Number(item.id) === Number(req.user.businessId)) || null;
      return res.json({ success: true, data: { role: req.user.role, businessId: req.user.businessId ?? null, business, businesses } });
    }
    if (req.user.role !== "admin" || !req.user.businessId) return res.status(403).json({ success: false, message: "Business context is unavailable." });
    const [[business]] = await db.execute("SELECT id, business_name, business_code, status FROM businesses WHERE id = ? AND status = 'active'", [req.user.businessId]);
    if (!business) return res.status(403).json({ success: false, message: "Assigned business is inactive or unavailable." });
    res.json({ success: true, data: { role: req.user.role, businessId: business.id, business } });
  } catch (error) {
    console.error("Read business context failed:", error);
    res.status(500).json({ success: false, message: "Could not load business context." });
  }
}

export async function businessAdminOverview(req, res) {
  if (req.user.role !== "admin" || !req.user.businessId) return res.status(403).json({ success: false, message: "An assigned business admin account is required." });
  try {
    const [[business]] = await db.execute("SELECT id, business_name, business_code, email, phone, status FROM businesses WHERE id = ? AND status = 'active'", [req.user.businessId]);
    if (!business) return res.status(403).json({ success: false, message: "Assigned business is inactive or unavailable." });
    const [[users]] = await db.execute("SELECT COUNT(*) AS total FROM users WHERE business_id = ? AND is_deleted = 0", [business.id]);
    const [[leads]] = await db.execute("SELECT COUNT(*) AS total FROM leads WHERE business_id = ? AND is_deleted = 0", [business.id]);
    const [[applications]] = await db.execute("SELECT COUNT(*) AS total FROM applications WHERE business_id = ? AND is_deleted = 0", [business.id]);
    res.json({ success: true, data: { business, statistics: { users: users.total, leads: leads.total, applications: applications.total } } });
  } catch (error) {
    console.error("Branch admin overview failed:", error);
    res.status(500).json({ success: false, message: "Could not load branch dashboard." });
  }
}

export async function selectBusinessContext(req, res) {
  if (!requireSuperAdmin(req, res)) return;
  const businessId = Number(req.body?.businessId);
  if (!Number.isInteger(businessId) || businessId < 1) return res.status(400).json({ success: false, message: "Select a valid business." });
  try {
    const [[business]] = await db.execute("SELECT id FROM businesses WHERE id = ? AND status = 'active'", [businessId]);
    if (!business) return res.status(404).json({ success: false, message: "Active business not found." });
    // Context is server-verified each request and retained client-side only as a filter hint.
    res.json({ success: true, data: { businessId } });
  } catch (error) {
    console.error("Select business context failed:", error);
    res.status(500).json({ success: false, message: "Could not select business." });
  }
}

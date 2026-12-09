import rawDb from "../../config/db.js";

// Canonical module list per role — the source of truth for what CAN be toggled.
// A role/module pair with no row in the DB defaults to enabled, except
// Accounts, which must be explicitly enabled by an administrator.
const ROLE_MODULES = {
  counsellor: ["dashboard", "leads", "applications", "accounts", "chats"],
  processing_officer: ["dashboard", "leads", "applications", "accounts"],
};

function defaultModuleEnabled(role, moduleKey) {
  if ((role === "counsellor" || role === "processing_officer") && moduleKey === "accounts") {
    return false;
  }
  return true;
}

// Business admins always manage their own business. A global Super Admin may
// optionally select a business with ?businessId=...; the default is business 1.
function permissionBusinessId(req) {
  if (req.user?.role !== "super_admin") return Number(req.user?.businessId);
  const requested = req.params.businessId || req.query.businessId || req.body?.businessId;
  return requested == null || requested === "" ? 1 : Number(requested);
}

// GET permissions for a role (admin-only management view)
export async function getRolePermissions(req, res) {
  try {
    const { role } = req.params;
    const modules = ROLE_MODULES[role];
    if (!modules) {
      return res.status(400).json({ success: false, message: "Unknown role" });
    }

    const businessId = permissionBusinessId(req);
    if (!Number.isInteger(businessId) || businessId < 1) return res.status(400).json({ success: false, message: "A valid business is required." });
    const [rows] = await rawDb.query(
      "SELECT module_key, is_enabled FROM role_module_permissions WHERE business_id = ? AND role = ?",
      [businessId, role],
    );
    const stored = new Map(rows.map((r) => [r.module_key, !!r.is_enabled]));
    const permissions = modules.map((m) => ({
      module_key: m,
      is_enabled: stored.has(m) ? stored.get(m) : defaultModuleEnabled(role, m),
    }));

    res.json({ success: true, data: { role, business_id: businessId, permissions } });
  } catch (error) {
    console.error("Get role permissions error:", error);
    res.status(500).json({ success: false, message: error.message });
  }
}

// UPDATE permissions for a role (admin-only)
export async function updateRolePermissions(req, res) {
  try {
    const { role } = req.params;
    const modules = ROLE_MODULES[role];
    if (!modules) {
      return res.status(400).json({ success: false, message: "Unknown role" });
    }

    const { permissions } = req.body;
    if (!permissions || typeof permissions !== "object") {
      return res.status(400).json({ success: false, message: "permissions object is required" });
    }

    const businessId = permissionBusinessId(req);
    if (!Number.isInteger(businessId) || businessId < 1) return res.status(400).json({ success: false, message: "A valid business is required." });
    const [businessRows] = await rawDb.query("SELECT id FROM businesses WHERE id = ? AND status = 'active' LIMIT 1", [businessId]);
    if (!businessRows.length) return res.status(404).json({ success: false, message: "Business not found or inactive." });

    for (const moduleKey of Object.keys(permissions)) {
      if (!modules.includes(moduleKey)) continue;
      const isEnabled = !!permissions[moduleKey];
      await rawDb.query(
        `INSERT INTO role_module_permissions (business_id, role, module_key, is_enabled)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE is_enabled = VALUES(is_enabled)`,
        [businessId, role, moduleKey, isEnabled],
      );
    }

    res.json({ success: true, message: "Permissions updated.", data: { business_id: businessId } });
  } catch (error) {
    console.error("Update role permissions error:", error);
    res.status(500).json({ success: false, message: error.message });
  }
}

// SELF-CHECK — the logged-in user's own module access (any authenticated role)
export async function getMyModuleAccess(req, res) {
  try {
    const role = req.user.role;
    const modules = ROLE_MODULES[role];
    if (!modules) {
      // admin/student aren't gated by this module list — treat as full access
      return res.json({ success: true, data: { role, permissions: {} } });
    }

    const businessId = Number(req.user.businessId);
    if (!Number.isInteger(businessId) || businessId < 1) return res.status(403).json({ success: false, message: "Your account is not assigned to a business." });
    const [rows] = await rawDb.query(
      "SELECT module_key, is_enabled FROM role_module_permissions WHERE business_id = ? AND role = ?",
      [businessId, role],
    );
    const stored = new Map(rows.map((r) => [r.module_key, !!r.is_enabled]));
    const permissions = {};
    modules.forEach((m) => {
      permissions[m] = stored.has(m) ? stored.get(m) : defaultModuleEnabled(role, m);
    });
    res.json({ success: true, data: { role, business_id: businessId, permissions } });
  } catch (error) {
    console.error("Get my module access error:", error);
    res.status(500).json({ success: false, message: error.message });
  }
}

// MIDDLEWARE — block API access to a module if the caller's role has it disabled
export function requireModule(moduleKey) {
  return async (req, res, next) => {
    try {
      const role = req.user?.role;
      if (role === "admin" || role === "super_admin") return next();
      if (!ROLE_MODULES[role]) return next();
      if (!ROLE_MODULES[role].includes(moduleKey)) {
        return res.status(403).json({
          success: false,
          message: `Access to "${moduleKey}" is not available for your role.`,
        });
      }

      const businessId = Number(req.user?.businessId);
      if (!Number.isInteger(businessId) || businessId < 1) return res.status(403).json({ success: false, message: "Your account is not assigned to a business." });
      const [rows] = await rawDb.query(
        "SELECT is_enabled FROM role_module_permissions WHERE business_id = ? AND role = ? AND module_key = ?",
        [businessId, role, moduleKey],
      );
      const isEnabled = rows.length > 0 ? !!rows[0].is_enabled : defaultModuleEnabled(role, moduleKey);
      if (!isEnabled) {
        return res.status(403).json({
          success: false,
          message: `Access to "${moduleKey}" has been disabled for your role by an administrator.`,
        });
      }
      next();
    } catch (error) {
      console.error("requireModule error:", error);
      res.status(500).json({ success: false, message: "Access check failed" });
    }
  };
}

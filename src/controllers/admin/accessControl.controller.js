import rawDb from "../../config/db.js";

// Canonical permission list per role. Child pages are stored independently so
// the admin can enable a whole section or only selected submodules.
const ROLE_MODULES = {
  counsellor: [
    "dashboard", "online_queries", "leads", "applications",
    "accounts", "chats", "staff_hub",
    "countries", "cities", "universities", "misc_config", "ai_management", "campaigns",
  ],
  processing_officer: [
    "dashboard", "online_queries", "leads", "applications",
    "accounts", "chats", "staff_hub",
    "countries", "cities", "universities", "misc_config", "ai_management", "campaigns",
  ],
};

function defaultModuleEnabled(role, moduleKey) {
  if ((role === "counsellor" || role === "processing_officer") && moduleKey === "accounts") {
    return false;
  }
  // Preserve existing defaults for modules these roles currently use.
  if (["dashboard", "leads", "applications"].includes(moduleKey)) return true;
  if (role === "counsellor" && moduleKey === "chats") return true;
  if (moduleKey === "staff_hub") return true;
  // Newly managed modules are opt-in until explicitly enabled.
  return false;
}

// Business admins always manage their own business. Super Admins use the
// currently selected business from auth context, with explicit request values
// taking precedence for callers that pass them directly.
function permissionBusinessId(req) {
  if (req.user?.role !== "super_admin") return Number(req.user?.businessId);
  const requested = req.params.businessId || req.query.businessId || req.body?.businessId;
  return requested == null || requested === "" ? Number(req.user?.businessId) || 1 : Number(requested);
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
export function requireAnyModule(...moduleKeys) {
  return async (req, res, next) => {
    try {
      const role = req.user?.role;
      if (role === "admin" || role === "super_admin") return next();
      if (!ROLE_MODULES[role]) return next();
      const roleModules = moduleKeys.filter((moduleKey) => ROLE_MODULES[role].includes(moduleKey));
      if (roleModules.length === 0) {
        return res.status(403).json({
          success: false,
          message: "Access to this resource is not available for your role.",
        });
      }

      const businessId = Number(req.user?.businessId);
      if (!Number.isInteger(businessId) || businessId < 1) return res.status(403).json({ success: false, message: "Your account is not assigned to a business." });
      const [rows] = await rawDb.query(
        `SELECT module_key, is_enabled FROM role_module_permissions WHERE business_id = ? AND role = ? AND module_key IN (${roleModules.map(() => "?").join(",")})`,
        [businessId, role, ...roleModules],
      );
      const stored = new Map(rows.map((row) => [row.module_key, !!row.is_enabled]));
      const hasAccess = roleModules.some((moduleKey) =>
        stored.has(moduleKey) ? stored.get(moduleKey) : defaultModuleEnabled(role, moduleKey),
      );
      if (!hasAccess) {
        return res.status(403).json({
          success: false,
          message: `Access to the required module has been disabled for your role by an administrator.`,
        });
      }
      next();
    } catch (error) {
      console.error("requireModule error:", error);
      res.status(500).json({ success: false, message: "Access check failed" });
    }
  };
}

export function requireModule(moduleKey) {
  return requireAnyModule(moduleKey);
}

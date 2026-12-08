import jwt from "jsonwebtoken";
import db from "../models/mysql/index.js";
import { findActiveTenantById, findTenantByCode, getTenantPool } from "../config/tenantDatabase.js";
import { runWithTenant } from "../config/tenantContext.js";

function safeTenantContext(tenant, pool) {
    return {
        id: Number(tenant.id),
        name: tenant.name,
        code: tenant.code,
        db: pool,
    };
}

async function tenantFromToken(decoded) {
    if (!decoded?.tenantId || !decoded?.companyCode) throw new Error("Tenant claims missing");
    const tenant = await findActiveTenantById(decoded.tenantId);
    if (!tenant || String(tenant.code) !== String(decoded.companyCode)) throw new Error("Tenant unavailable");
    return safeTenantContext(tenant, await getTenantPool(tenant));
}

export default async function auth(req, res, next) {
    try {
        const authHeader = req.headers.authorization;
        let token = authHeader && authHeader.split(" ")[1];
        if (!token && req.query.token) token = req.query.token;
        if (!token) return res.status(401).json({ success: false, message: "Access denied. No token provided." });

        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const tenant = await tenantFromToken(decoded);
        req.tenant = { id: tenant.id, name: tenant.name, code: tenant.code };
        req.tenantDB = tenant.db;
        const user = await runWithTenant(tenant, () => db.User.findByPk(decoded.userId || decoded.id));
        if (!user) return res.status(401).json({ success: false, message: "User not found. Please login again." });
        if (Number(user.is_active) === 0) return res.status(401).json({ success: false, message: "Account is deactivated." });

        let businessId = user.business_id == null ? null : Number(user.business_id);
        const requestedBusinessHeader = req.headers["x-business-id"];
        if (user.role === "super_admin" && requestedBusinessHeader != null) {
            const selectedBusinessId = Number(String(requestedBusinessHeader).trim());
            if (!Number.isSafeInteger(selectedBusinessId) || selectedBusinessId < 1) {
                return res.status(400).json({ success: false, message: "Invalid selected business." });
            }
            const [selectedBusinesses] = await tenant.db.execute(
                "SELECT id FROM businesses WHERE id = ? AND status = 'active' LIMIT 1",
                [selectedBusinessId],
            );
            if (!selectedBusinesses.length) {
                return res.status(403).json({ success: false, message: "The selected business is inactive or unavailable." });
            }
            businessId = selectedBusinessId;
        }

        req.user = {
            id: user.id,
            name: user.name,
            email: user.email,
            role: user.role,
            businessId,
            selectedBusinessId: user.role === "super_admin" ? businessId : null,
            is_active: user.is_active,
            tenantId: tenant.id,
            companyCode: tenant.code,
        };
        const isWriteRequest = ["POST", "PUT", "PATCH", "DELETE"].includes(req.method);
        const requestPath = String(req.originalUrl || req.path || "").split("?")[0].replace(/\/+$/, "");
        const isCreatingBusiness = req.method === "POST" && requestPath.endsWith("/admin/businesses");
        if (user.role === "super_admin" && isWriteRequest && requestedBusinessHeader == null && !isCreatingBusiness) {
            return res.status(400).json({ success: false, message: "Select a branch before making changes." });
        }
        // Only Super Admin is global. Any account without an assigned business
        // must be repaired/mapped before it can access tenant-owned data.
        if (user.role !== "super_admin" && user.business_id == null) {
            return res.status(403).json({ success: false, message: "This account is not assigned to a business." });
        }
        if (user.role !== "super_admin" && user.business_id != null) {
            const [businesses] = await tenant.db.execute("SELECT id FROM businesses WHERE id = ? AND status = 'active' LIMIT 1", [user.business_id]);
            if (!businesses.length) return res.status(403).json({ success: false, message: "Your assigned business is inactive or unavailable." });
        }
        return runWithTenant({ ...tenant, businessId: req.user.businessId }, next);
    } catch (error) {
        if (error.name === "TokenExpiredError") return res.status(401).json({ success: false, message: "Session expired. Please login again.", code: "TOKEN_EXPIRED" });
        if ((error.code && ["ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND"].includes(error.code)) || /database configuration|database credentials|connection capacity/i.test(error.message || "")) {
            return res.status(503).json({ success: false, message: "Company database is temporarily unavailable." });
        }
        return res.status(401).json({ success: false, message: "Invalid session or company access. Please sign in again." });
    }
}

// Public website submission and account setup/reset routes select a tenant
// using a company code or a tenant-bound, signed token. Never accepts a
// database name or tenant ID from the client as a selector.
export async function tenantContext(req, res, next) {
    try {
        const code = req.body?.companyCode || req.query?.companyCode || req.get("x-company-code");
        let tenant;
        if (code) tenant = await findTenantByCode(code);
        else if (process.env.PUBLIC_TENANT_CODE) tenant = await findTenantByCode(process.env.PUBLIC_TENANT_CODE);
        if (!tenant || Number(tenant.is_active) !== 1) {
            return res.status(400).json({ success: false, message: "A valid company code is required." });
        }
        const context = safeTenantContext(tenant, await getTenantPool(tenant));
        req.tenant = { id: context.id, name: context.name, code: context.code };
        req.tenantDB = context.db;
        return runWithTenant(context, next);
    } catch (error) {
        if ((error.code && ["ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND"].includes(error.code)) || /database configuration|database credentials|connection capacity/i.test(error.message || "")) {
            return res.status(503).json({ success: false, message: "Company database is temporarily unavailable." });
        }
        return res.status(400).json({ success: false, message: "Company database is unavailable." });
    }
}

export function authorize(...roles) {
    return (req, res, next) => {
        if (!req.user) return res.status(401).json({ success: false, message: "Unauthorized" });
        if (!roles.includes(req.user.role) && !(req.user.role === "super_admin" && roles.includes("admin"))) return res.status(403).json({ success: false, message: `Role ${req.user.role} is not authorized` });
        next();
    };
}

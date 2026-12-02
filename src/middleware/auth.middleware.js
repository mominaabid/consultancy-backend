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

        req.user = {
            id: user.id,
            name: user.name,
            email: user.email,
            role: user.role,
            is_active: user.is_active,
            tenantId: tenant.id,
            companyCode: tenant.code,
        };
        return runWithTenant(tenant, next);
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
        if (!roles.includes(req.user.role)) return res.status(403).json({ success: false, message: `Role ${req.user.role} is not authorized` });
        next();
    };
}

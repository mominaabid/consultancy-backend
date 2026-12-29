import { randomBytes } from "node:crypto";
import { findTenantByCode, getTenantPool } from "../config/tenantDatabase.js";
import { runWithTenant } from "../config/tenantContext.js";

export const DEFAULT_FORM_SETTINGS = Object.freeze({
  header_title: "Free Study Abroad Assessment",
  brand_color: "#0068B5",
  font_color: null,
  theme: "light",
  logo_url: null,
  logo_drive_file_id: null,
  button_text: "Apply now",
  button_corner: "bottom-right",
  horizontal_offset: 20,
  vertical_offset: 20,
  allowed_domains: [],
});

export function createPublicFormKey() {
  return randomBytes(32).toString("base64url");
}

export function normalizeAllowedDomain(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw || raw.length > 253 || /[\s/@?#]/.test(raw)) return null;
  const wildcard = raw.startsWith("*.");
  const hostPort = wildcard ? raw.slice(2) : raw;
  if (!/^(?:localhost(?::\d{1,5})?|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?::\d{1,5})?)$/.test(hostPort)) return null;
  const scheme = hostPort.startsWith("localhost") ? "http://" : "https://";
  return `${scheme}${wildcard ? "*." : ""}${hostPort}`;
}

export function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  try { const parsed = JSON.parse(value || "[]"); return Array.isArray(parsed) ? parsed : []; }
  catch { return []; }
}

export function validHexColor(value) {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
}

export function publicFormScopeFromMapping(mapping, tenant, business) {
  if (!mapping || !tenant || !business) return null;
  if (Number(mapping.company_id) !== Number(tenant.id) || Number(mapping.business_id) !== Number(business.id)) return null;
  return Object.freeze({
    companyId: Number(mapping.company_id),
    businessId: Number(mapping.business_id),
    companyName: tenant.name,
    businessName: business.business_name,
  });
}

export async function resolveWebsiteFormKey(companyCode, publicKey) {
  const code = String(companyCode || "").trim();
  const key = String(publicKey || "");
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(code) || !/^[A-Za-z0-9_-]{40,50}$/.test(key)) return null;
  // Company code is only a tenant routing hint. The form key and business
  // mapping are verified inside that tenant's own database.
  const tenant = await findTenantByCode(code);
  if (!tenant || Number(tenant.is_active) !== 1) return null;
  const pool = await getTenantPool(tenant);
  const [rows] = await pool.execute(
    "SELECT business_id FROM public_form_keys WHERE public_key = ? AND is_active = 1 LIMIT 1", [key],
  );
  const mapping = rows[0];
  if (!mapping) return null;
  const [[business]] = await pool.execute(
    "SELECT id, business_name FROM businesses WHERE id = ? AND status = 'active' LIMIT 1",
    [mapping.business_id],
  );
  if (!business) return null;
  const scope = publicFormScopeFromMapping({ company_id: tenant.id, business_id: mapping.business_id }, tenant, business);
  if (!scope) return null;
  return {
    tenant: { id: Number(tenant.id), name: tenant.name, code: tenant.code, db: pool },
    ...scope,
  };
}

export async function runWithPublicFormKey(companyCode, publicKey, callback) {
  const context = await resolveWebsiteFormKey(companyCode, publicKey);
  if (!context) return null;
  return runWithTenant({ ...context.tenant, businessId: context.businessId }, () => callback(context));
}

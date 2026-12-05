import { Resend } from "resend";
import { readFileSync } from "node:fs";
import { getTenantContext } from "../config/tenantContext.js";

const qubixEmailLogo = readFileSync(new URL("../assets/qubix-logo-login.png", import.meta.url));

const escapeHtml = (value) => String(value || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export function createBrandedResend(apiKey) {
  const client = new Resend(apiKey);
  const send = client.emails.send.bind(client.emails);
  client.emails.send = async (message) => {
    const { businessId: explicitBusinessId, businessName: explicitBusinessName, ...payload } = message;
    const context = getTenantContext();
    const businessId = explicitBusinessId ?? context?.businessId;
    let businessName = explicitBusinessName || "";
    if (businessId != null && context?.db) {
      const [rows] = await context.db.query("SELECT business_name FROM businesses WHERE id = ? LIMIT 1", [Number(businessId)]);
      businessName = rows[0]?.business_name || "";
    }
    const businessHeading = businessName ? `<div style="display:inline-block;margin-top:12px;padding:9px 18px;border-radius:8px;background:#1677ff;color:#ffffff;font-size:18px;font-weight:700;line-height:1.4">${escapeHtml(businessName)}</div>` : "";
    const brandedHtml = `<div style="max-width:640px;margin:0 auto;font-family:Arial,sans-serif;color:#172033"><header style="padding:22px 24px;background:#f5f8ff;border-bottom:3px solid #1677ff;text-align:center"><img src="cid:qubix-logo" alt="" width="190" style="display:block;width:190px;max-width:100%;height:auto;margin:0 auto 8px">${businessHeading}</header><main style="padding:18px 0">${payload.html || ""}</main><footer style="padding:16px 20px;background:#f5f8ff;border-top:1px solid #dbe7f7;text-align:center;color:#64748b;font-size:12px">Powered by Qubix</footer></div>`;
    const attachments = [...(payload.attachments || []), {
      filename: "qubix-logo-login.png",
      content: qubixEmailLogo,
      contentId: "qubix-logo",
    }];
    return send({ ...payload, html: brandedHtml, attachments });
  };
  return client;
}

import { Resend } from "resend";

export function createBrandedResend(apiKey) {
  const client = new Resend(apiKey);
  const send = client.emails.send.bind(client.emails);
  client.emails.send = async (message, options) => {
    const { businessId: _businessId, businessName: _businessName, ...payload } = message;
    const frontendUrl = (process.env.FRONTEND_URL || "").replace(/\/+$/, "");
    const logoUrl = `${frontendUrl}/qubix-logo-navy-blue.png`;
    const brandedHtml = `<div style="max-width:640px;margin:0 auto;font-family:Arial,sans-serif;color:#172033"><header style="padding:18px 20px 12px;text-align:center;background:#063B70"><span style="display:inline-block;padding:8px 12px;border-radius:6px;background:#fff"><img src="${logoUrl}" alt="QUBIX — Manage Better. Grow Faster." width="190" style="display:block;width:190px;max-width:80%;height:auto;margin:0 auto"></span><p style="margin:10px 0 0;color:#fff;font-size:14px;font-weight:600">Manage Better. Grow Faster.</p></header><main>${payload.html || ""}</main><footer style="padding:16px 20px;text-align:center;color:#64748b;font-size:12px">Powered by Qubix</footer></div>`;
    const brandedMessage = { ...payload, html: brandedHtml };
    const maxAttempts = options?.idempotencyKey ? 3 : 1;
    let lastResult;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        lastResult = await send(brandedMessage, options);
      } catch (error) {
        lastResult = { error };
      }

      if (!lastResult?.error) return lastResult;

      const statusCode = typeof lastResult.error.statusCode === "number"
        ? lastResult.error.statusCode
        : null;
      const retryable = statusCode === null || statusCode >= 500 || statusCode === 409;
      if (!retryable || attempt === maxAttempts - 1) break;

      await new Promise((resolve) => setTimeout(resolve, 400 * (2 ** attempt)));
    }

    return lastResult;
  };
  return client;
}

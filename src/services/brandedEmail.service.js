import { Resend } from "resend";

export function createBrandedResend(apiKey) {
  const client = new Resend(apiKey);
  const send = client.emails.send.bind(client.emails);
  client.emails.send = async (message, options) => {
    const { businessId: _businessId, businessName: _businessName, ...payload } = message;
    const brandedHtml = `<div style="max-width:640px;margin:0 auto;font-family:Arial,sans-serif;color:#172033"><main>${payload.html || ""}</main><footer style="padding:16px 20px;text-align:center;color:#64748b;font-size:12px">Powered by Qubix</footer></div>`;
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

const escapeHtml = (value) => String(value ?? "").replace(/[&<>\"']/g, (char) => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
})[char]);

// Render credentials as selectable text so recipients can copy them from
// common email clients. Passwords are never sent by email.
export function loginCredentialsEmailHtml({ username, companyCode }) {
  const row = (label, value) => `
    <tr>
      <td style="padding:8px 12px 8px 0;color:#64748b;white-space:nowrap">${label}</td>
      <td style="padding:8px 0;color:#172033;font-family:monospace;font-weight:700;user-select:all;-webkit-user-select:all">${escapeHtml(value || "Not provided")}</td>
    </tr>`;

  return `<div style="margin:18px 0;padding:14px 16px;background:#f5f8ff;border:1px solid #dbe5f3;border-radius:8px">
    <p style="margin:0 0 8px;font-weight:700;color:#172033">Your login details</p>
    <table role="presentation" style="border-collapse:collapse">${row("Username", username)}${row("Company code", companyCode)}</table>
    <p style="margin:8px 0 0;color:#64748b;font-size:12px">Select and copy these values when signing in.</p>
  </div>`;
}

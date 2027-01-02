import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import nodemailer from "nodemailer";

const EMAIL_RE = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;
const campaignKey = () => {
  const key = Buffer.from(process.env.CAMPAIGN_EMAIL_ENCRYPTION_KEY || "", "base64");
  if (key.length !== 32) throw Object.assign(new Error("Email encryption is not configured. Set CAMPAIGN_EMAIL_ENCRYPTION_KEY to a base64 encoded 32-byte key."), { code: "email_encryption_unconfigured" });
  return key;
};

export function encryptSmtpPassword(password) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", campaignKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(String(password), "utf8"), cipher.final()]);
  return `v1:${iv.toString("hex")}:${cipher.getAuthTag().toString("hex")}:${ciphertext.toString("hex")}`;
}

export function decryptSmtpPassword(value) {
  const [, ivHex, tagHex, dataHex] = String(value || "").split(":");
  if (!ivHex || !tagHex || !dataHex) throw Object.assign(new Error("Saved email credential is invalid."), { code: "email_credential_invalid" });
  const decipher = crypto.createDecipheriv("aes-256-gcm", campaignKey(), Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  return Buffer.concat([decipher.update(Buffer.from(dataHex, "hex")), decipher.final()]).toString("utf8");
}

function privateAddress(address) {
  const family = net.isIP(address);
  if (family === 4) {
    const octets = address.split(".").map(Number);
    return octets[0] === 0 || octets[0] === 10 || octets[0] === 127 || octets[0] >= 224
      || (octets[0] === 169 && octets[1] === 254)
      || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
      || (octets[0] === 192 && octets[1] === 168)
      || (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127);
  }
  if (family === 6) {
    const normalized = address.toLowerCase().split("%")[0];
    // Only globally routable 2000::/3 IPv6 is accepted. This also rejects
    // IPv4-mapped, loopback, link-local, ULA, and reserved ranges.
    return !/^[23][0-9a-f]{0,3}:/i.test(normalized);
  }
  return true;
}

export async function validateSmtpHost(host) {
  const normalized = String(host || "").trim().toLowerCase().replace(/\.$/, "");
  if (!normalized || normalized.length > 253 || /[\s/@\\]/.test(normalized) || normalized === "localhost" || normalized.endsWith(".localhost") || normalized.endsWith(".local")) {
    throw Object.assign(new Error("Enter a public SMTP hostname."), { code: "smtp_host_invalid" });
  }
  const addresses = net.isIP(normalized) ? [{ address: normalized }] : await dns.lookup(normalized, { all: true, verbatim: true }).catch(() => []);
  if (!addresses.length) throw Object.assign(new Error("The SMTP hostname could not be resolved. Check the host and try again."), { code: "smtp_host_unresolved" });
  if (addresses.some(({ address }) => privateAddress(address))) throw Object.assign(new Error("SMTP hosts resolving to private or local addresses are blocked."), { code: "smtp_host_private" });
  return normalized;
}

export function sanitizeCampaignHtml(input = "") {
  const maxHtmlLength = 1_800_000;
  let html = String(input);
  if (html.length > maxHtmlLength) {
    html = html.slice(0, maxHtmlLength);
    // Never leave a partially truncated tag in the body. Long inline image
    // data URLs can otherwise be emitted as visible HTML text by mail clients.
    const lastOpenTag = html.lastIndexOf("<");
    if (lastOpenTag > html.lastIndexOf(">")) html = html.slice(0, lastOpenTag);
  }
  const allowedTags = new Set(["p", "br", "div", "span", "strong", "b", "em", "i", "u", "ul", "ol", "li", "a", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "table", "thead", "tbody", "tr", "td", "th", "hr", "img"]);
  html = html.replace(/<!--[\s\S]*?-->/g, "");
  html = html.replace(/<(script|style|iframe|object|embed|form|svg|math)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  html = html.replace(/<(script|style|iframe|object|embed|form|svg|math)\b[^>]*\/?\s*>/gi, "");
  html = html.replace(/<\/?(?!p\b|br\b|div\b|span\b|strong\b|b\b|em\b|i\b|u\b|ul\b|ol\b|li\b|a\b|h[1-6]\b|blockquote\b|table\b|thead\b|tbody\b|tr\b|td\b|th\b|hr\b|img\b)[a-z][^>]*>/gi, "");
  const escapeAttribute = (value) => String(value).replace(/&(?!(?:amp|lt|gt|quot|#\d+|#x[\da-f]+);)/gi, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const safeStyle = (raw) => {
    const output = [];
    for (const declaration of String(raw).split(";")) {
      const separator = declaration.indexOf(":");
      if (separator < 1) continue;
      const key = declaration.slice(0, separator).trim().toLowerCase();
      const value = declaration.slice(separator + 1).trim();
      if (/url\s*\(|expression|javascript|behavior|position|@import/i.test(value)) continue;
      if (["color", "background-color", "border-color"].includes(key) && /^(#[\da-f]{3,8}|(?:rgb|rgba)\([\d\s.,%]+\)|[a-z]{1,20})$/i.test(value)) output.push(`${key}:${value}`);
      else if (key === "font-size" && /^(?:[8-9]|[1-6]\d|7[0-2])px$/i.test(value)) output.push(`${key}:${value}`);
      else if (key === "text-align" && /^(left|center|right|justify)$/i.test(value)) output.push(`${key}:${value}`);
      else if (key === "font-weight" && /^(normal|bold|[1-9]00)$/i.test(value)) output.push(`${key}:${value}`);
      else if (key === "font-style" && /^(normal|italic)$/i.test(value)) output.push(`${key}:${value}`);
      else if (key === "text-decoration" && /^(none|underline|line-through)$/i.test(value)) output.push(`${key}:${value}`);
      else if (["padding", "padding-left", "padding-right", "padding-top", "padding-bottom", "border-radius"].includes(key) && /^(?:0|[0-9]{1,3}px)(?:\s+(?:0|[0-9]{1,3}px)){0,3}$/i.test(value)) output.push(`${key}:${value}`);
      else if (key === "border" && /^(?:1|2)px solid (?:#[\da-f]{3,8}|[a-z]{1,20})$/i.test(value)) output.push(`${key}:${value}`);
      else if (key === "display" && value.toLowerCase() === "inline-block") output.push(`${key}:inline-block`);
      else if (key === "max-width" && value === "100%") output.push(`${key}:100%`);
      else if (key === "height" && value === "auto") output.push(`${key}:auto`);
    }
    return output.join(";");
  };
  return html.replace(/<([a-z][a-z0-9]*)([^>]*)>/gi, (tagText, rawName, rawAttributes) => {
    const name = rawName.toLowerCase();
    if (!allowedTags.has(name)) return "";
    const safe = [];
    for (const match of rawAttributes.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
      const attribute = match[1].toLowerCase();
      const value = match[2] ?? match[3] ?? match[4] ?? "";
      if (["alt", "title"].includes(attribute)) safe.push(`${attribute}="${escapeAttribute(value)}"`);
      else if (attribute === "href" && name === "a" && /^(https?:\/\/|mailto:|tel:)/i.test(value)) safe.push(`${attribute}="${escapeAttribute(value)}"`);
      else if (attribute === "src" && name === "img" && (/^https:\/\//i.test(value) || /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z\d+/]+=*$/i.test(value) && value.length <= 1_500_000)) safe.push(`${attribute}="${escapeAttribute(value)}"`);
      else if (["width", "height"].includes(attribute) && /^\d{1,4}$/.test(value)) safe.push(`${attribute}="${value}"`);
      else if (attribute === "style") { const style = safeStyle(value); if (style) safe.push(`style="${escapeAttribute(style)}"`); }
      else if (attribute === "data-personal-detail" && name === "span" && /^(name|country|course)$/.test(value)) safe.push(`${attribute}="${value}"`);
      else if (attribute === "data-fallback" && name === "span" && value.length <= 160) safe.push(`${attribute}="${escapeAttribute(value)}"`);
      else if (attribute === "class" && name === "span" && /^personal-detail-chip$/.test(value)) safe.push(`class="${value}"`);
    }
    return `<${name}${safe.length ? ` ${safe.join(" ")}` : ""}>`;
  });
}

const htmlEscape = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
const safeBrandColor = (value) => /^#[\da-f]{6}$/i.test(String(value || "")) ? String(value) : "#0068b5";

function inlineDataImages(html, attachments, prefix) {
  return html.replace(/<img\b([^>]*?)src="(data:image\/(?:png|jpeg|gif|webp);base64,[a-z\d+/]+=*)"([^>]*)>/gi, (match, before, data, after) => {
    const [, mime, encoded] = data.match(/^data:(image\/(?:png|jpeg|gif|webp));base64,([a-z\d+/]+=*)$/i) || [];
    if (!mime || !encoded) return "";
    const content = Buffer.from(encoded, "base64");
    if (content.length > 1_048_576) return "";
    const cid = `${prefix}-${attachments.length + 1}@qubix`;
    attachments.push({ filename: `${prefix}-${attachments.length + 1}.${mime.split("/")[1]}`, content, contentType: mime, contentDisposition: "inline", cid });
    return `<img${before}src="cid:${cid}"${after}>`;
  });
}

export function buildBrandedEmailHtml(template, branding = {}, { senderName = "", senderEmail = "", unsubscribeUrl = "" } = {}) {
  const attachments = [];
  let body = sanitizeCampaignHtml(template);
  body = inlineDataImages(body, attachments, "campaign-image");
  const companyName = String(branding.name || senderName || "").slice(0, 160);
  const contactEmail = normalizeEmail(branding.email || senderEmail);
  const color = safeBrandColor(branding.color);
  let logo = "";
  const logoValue = String(branding.logo || "");
  if (/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z\d+/]+=*$/i.test(logoValue) && logoValue.length <= 150_000) {
    const [, mime, encoded] = logoValue.match(/^data:(image\/(?:png|jpeg|gif|webp));base64,([a-z\d+/]+=*)$/i) || [];
    if (mime && encoded) {
      const content = Buffer.from(encoded, "base64");
      if (content.length <= 100_000) {
        const cid = "campaign-logo@qubix";
        attachments.push({ filename: `company-logo.${mime.split("/")[1]}`, content, contentType: mime, contentDisposition: "inline", cid });
        logo = `<img src="cid:${cid}" alt="${htmlEscape(companyName)}" style="display:block;max-width:160px;height:auto;border:0">`;
      }
    }
  }
  if (!logo && /^https:\/\//i.test(logoValue)) logo = `<img src="${htmlEscape(logoValue)}" alt="${htmlEscape(companyName)}" style="display:block;max-width:160px;height:auto;border:0">`;
  const footerLink = /^https:\/\//i.test(String(unsubscribeUrl || "")) ? `<br><a href="${htmlEscape(unsubscribeUrl)}" style="color:#667085;text-decoration:underline">Unsubscribe</a>` : "";
  const footerParts = [contactEmail ? `<a href="mailto:${htmlEscape(contactEmail)}" style="color:#667085;text-decoration:underline">${htmlEscape(contactEmail)}</a>` : "", footerLink].filter(Boolean);
  const header = logo || companyName ? `<tr><td style="padding:24px 28px;background:${color};color:#ffffff;font-family:Arial,sans-serif">${logo}${!logo ? `<strong style="font-size:18px">${htmlEscape(companyName)}</strong>` : ""}</td></tr>` : "";
  const footer = footerParts.length ? `<tr><td style="padding:20px 28px;border-top:1px solid #e5e7eb;color:#667085;font-family:Arial,sans-serif;font-size:12px;line-height:1.5">${footerParts.join(" · ")}</td></tr>` : "";
  return {
    html: `<!doctype html><html><body style="margin:0;padding:0;background:#f3f6f9"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#f3f6f9"><tr><td align="center" style="padding:24px 12px"><table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" style="width:100%;max-width:600px;background:#ffffff;border:1px solid #e5e7eb;border-radius:8px">${header}<tr><td style="padding:28px;font-family:Arial,sans-serif;font-size:16px;line-height:1.6;color:#1f2937">${body}</td></tr>${footer}</table></td></tr></table></body></html>`,
    attachments,
  };
}

export function normalizeEmail(email) { return String(email || "").trim().toLowerCase(); }
export function isValidEmail(email) { return EMAIL_RE.test(normalizeEmail(email)); }

export function scheduleTimeToUtc(value, timeZone = "Asia/Karachi") {
  if (!value) return null;
  const raw = String(value).trim();
  if (/[zZ]|[+-]\d\d:?\d\d$/.test(raw)) {
    const absolute = new Date(raw);
    if (!Number.isFinite(absolute.getTime())) throw Object.assign(new Error("Choose a valid schedule date and time."), { code: "campaign_schedule_invalid" });
    return absolute.toISOString().slice(0, 19).replace("T", " ");
  }
  const match = raw.match(/^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::(\d\d))?$/);
  if (!match) throw Object.assign(new Error("Choose a valid schedule date and time."), { code: "campaign_schedule_invalid" });
  const wall = match.slice(1).map((part, index) => Number(part || (index === 5 ? 0 : 0)));
  const [year, month, day, hour, minute, second = 0] = wall;
  try {
    const wallUtc = Date.UTC(year, month - 1, day, hour, minute, second);
    let guess = wallUtc;
    const formatter = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
    for (let index = 0; index < 4; index += 1) {
      const parts = Object.fromEntries(formatter.formatToParts(new Date(guess)).map(({ type, value: part }) => [type, part]));
      const represented = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
      const difference = represented - wallUtc;
      if (!difference) break;
      guess -= difference;
    }
    const resolved = new Date(guess);
    const parts = Object.fromEntries(formatter.formatToParts(resolved).map(({ type, value: part }) => [type, part]));
    if ([year, month, day, hour, minute, second].some((part, index) => Number(parts[["year", "month", "day", "hour", "minute", "second"][index]]) !== part)) throw new Error("Invalid local schedule time");
    return resolved.toISOString().slice(0, 19).replace("T", " ");
  } catch {
    throw Object.assign(new Error("Choose a valid schedule date and time and timezone."), { code: "campaign_schedule_invalid" });
  }
}

export function campaignError(error) {
  const code = String(error?.code || "");
  const response = Number(error?.responseCode || 0);
  if (["smtp_host_invalid", "smtp_host_private", "smtp_host_unresolved", "smtp_port_invalid", "email_encryption_unconfigured", "email_credential_invalid"].includes(code)) return { code, message: String(error?.message || "Check the email connection settings.") };
  if (response === 534 || /application-specific password|2.step verification/i.test(String(error?.message || ""))) return { code: "smtp_app_password_required", message: "Gmail requires 2-Step Verification and an app password. Create an app password and try again." };
  if (code === "EAUTH" || response === 535) return { code: "smtp_auth_failed", message: "The SMTP login was rejected. Check the email and app password. Gmail requires an app password when 2-Step Verification is enabled." };
  if (response === 550 || response === 554) return { code: "smtp_blocked", message: "The email provider blocked this sender or recipient. Check provider restrictions and sender verification." };
  if (["ETIMEDOUT", "ECONNREFUSED", "ENOTFOUND", "ECONNECTION", "ESOCKET"].includes(code)) return { code: "smtp_connection_failed", message: "Could not connect to the SMTP server. Check the host, port, TLS setting, and network access." };
  return { code: "smtp_send_failed", message: "The SMTP provider could not send the message. Check the connection settings and try again." };
}

export async function createCampaignTransport(settings, password, { allowLocalhostForTests = false } = {}) {
  const allowLocalhost = allowLocalhostForTests && process.env.NODE_ENV === "test" && process.env.CAMPAIGN_TEST_SMTP_ALLOW_LOCALHOST === "1";
  const host = allowLocalhost
    ? String(settings.smtp_host)
    : await validateSmtpHost(settings.smtp_host);
  const port = Number(settings.smtp_port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Object.assign(new Error("SMTP port must be between 1 and 65535."), { code: "smtp_port_invalid" });
  return nodemailer.createTransport({
    host, port, secure: port === 465 && Boolean(settings.smtp_tls),
    requireTLS: Boolean(settings.smtp_tls) && port !== 465,
    ...(allowLocalhost ? {} : { lookup: (hostname, options, callback) => {
      dns.lookup(hostname, { ...options, all: true, verbatim: true }, (error, addresses) => {
        if (error) return callback(error);
        const resolved = Array.isArray(addresses) ? addresses : [{ address: addresses, family: net.isIP(addresses) }];
        if (!resolved.length || resolved.some(({ address }) => privateAddress(address))) return callback(Object.assign(new Error("Private SMTP resolution is blocked."), { code: "smtp_host_private" }));
        if (options?.all) return callback(null, resolved);
        return callback(null, resolved[0].address, resolved[0].family);
      });
    } }),
    auth: { user: settings.sender_email, pass: password },
    connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
  });
}

export function renderCampaignHtml(template, values, fallbackValues = {}) {
  const escape = htmlEscape;
  const data = String(template || "").replace(/<span\b([^>]*)data-personal-detail="(name|country|course)"([^>]*)>([\s\S]*?)<\/span>/gi, (_all, before, key, after, visible) => {
    const fallback = (before + after).match(/data-fallback="([^"]*)"/i)?.[1] || "";
    return escape(values?.[key.toLowerCase()] || fallbackValues?.[key.toLowerCase()] || fallback || "");
  });
  return sanitizeCampaignHtml(data.replace(/\{\{\s*(name|country|course)\s*\}\}/gi, (_all, key) => escape(values?.[key.toLowerCase()] || fallbackValues?.[key.toLowerCase()] || "")));
}

export function renderCampaignSubject(template, values = {}, fallbackValues = {}) {
  return String(template || "").replace(/\{\{\s*(name|country|course)\s*\}\}/gi, (_all, key) => String(values?.[key.toLowerCase()] || fallbackValues?.[key.toLowerCase()] || "").replace(/[\r\n]+/g, " ").trim());
}

export function parseAudienceSentence(sentence, knownValues = {}) {
  const text = String(sentence || "").trim();
  const filters = {};
  const ignored = [];
  const matchedRanges = [];
  let unresolvedValue = false;
  const patterns = [
    [/(?:status\s+)?(new|contacted|counseling|converted|lost)\s+leads?/i, "status"],
    [/(?:from|in)\s+([\p{L} .'-]+?)(?=\s+(?:interested|with|and|from|in)\b|$)/iu, "city"],
    [/interested\s+in\s+([\p{L} .'-]+?)(?=\s+(?:with|and|from|in)\b|$)/iu, "country"],
    [/(IELTS|PTE|TOEFL|Duolingo)\s*(\d+(?:\.\d+)?)\s*(?:or above|or higher|\+)?/i, "score"],
  ];
  for (const [pattern, type] of patterns) {
    const match = text.match(pattern);
    if (!match) continue;
    matchedRanges.push([match.index, match.index + match[0].length]);
    const raw = type === "score" ? `${match[1]} ${match[2]}` : match[1];
    if (type === "status") filters.status = [raw.toLowerCase()];
    else if (type === "city" || type === "country") {
      const field = type;
      const values = Object.values(knownValues[field] || {}).flat().map(String);
      const resolved = values.find((value) => value.toLowerCase() === raw.trim().toLowerCase());
      if (resolved) filters[field] = [resolved]; else { ignored.push(raw.trim()); unresolvedValue = true; }
    } else { filters.english_test = [match[1].toLowerCase()]; filters.score_min = Number(match[2]); }
  }
  let unmatched = text;
  for (const [start, end] of matchedRanges.sort((a, b) => b[0] - a[0])) unmatched = `${unmatched.slice(0, start)} ${unmatched.slice(end)}`;
  const ignoredStopWords = new Set(["a", "an", "the", "lead", "leads", "from", "in", "interested", "with", "and", "or", "above", "higher", "at", "least", "score", "for", "to", "of", "by", "on", "is", "are", "who", "that"]);
  const remainingWords = unmatched.match(/[\p{L}\p{N}.'-]+/gu) || [];
  ignored.push(...remainingWords.filter((word) => !ignoredStopWords.has(word.toLowerCase())));
  return { filters, ignored: [...new Set(ignored)], unresolvedValue };
}

export function buildUnsubscribeToken(secret, businessId, email) {
  const normalized = normalizeEmail(email);
  return crypto.createHmac("sha256", secret).update(`${businessId}:${normalized}`).digest("hex");
}

export function verifyUnsubscribeToken(secret, businessId, email, token) {
  const expected = Buffer.from(buildUnsubscribeToken(secret, businessId, email));
  const actual = Buffer.from(String(token || ""));
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

export function campaignClickToken(secret, businessId, campaignId, email, target) {
  const payload = `click:${businessId}:${campaignId}:${normalizeEmail(email)}:${target}`;
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

export function verifyCampaignClickToken(secret, businessId, campaignId, email, target, token) {
  const expected = Buffer.from(campaignClickToken(secret, businessId, campaignId, email, target));
  const actual = Buffer.from(String(token || ""));
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

export function classifyDeliveryFailure(error = {}) {
  const responseCode = Number(error.responseCode || 0);
  if (responseCode >= 400 && responseCode < 500) return "retry";
  if (responseCode >= 500) return "failed";
  const command = String(error.command || "").toUpperCase();
  if (["CONN", "EHLO", "HELO", "AUTH", "MAIL FROM", "RCPT TO"].includes(command)) return "retry";
  // Once DATA may have reached the provider, the outcome cannot be inferred safely.
  return "unknown";
}

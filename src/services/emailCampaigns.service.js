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
  let html = String(input).slice(0, 200_000);
  const allowedTags = new Set(["p", "br", "div", "span", "strong", "b", "em", "i", "u", "ul", "ol", "li", "a", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "table", "thead", "tbody", "tr", "td", "th", "hr"]);
  html = html.replace(/<!--[\s\S]*?-->/g, "");
  html = html.replace(/<(script|style|iframe|object|embed|form|svg|math)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  html = html.replace(/<(script|style|iframe|object|embed|form|svg|math)\b[^>]*\/?\s*>/gi, "");
  html = html.replace(/\s(?:on[a-z]+|srcdoc|style|formaction|srcset|xlink:href)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  html = html.replace(/\s(?:href|src)\s*=\s*(["'])\s*(?!(?:https?:|mailto:|tel:))[^"']*\1/gi, "");
  html = html.replace(/\s(?:href|src)\s*=\s*(?:javascript|data|vbscript):[^\s>]*/gi, "");
  html = html.replace(/<\/?(?!p\b|br\b|div\b|span\b|strong\b|b\b|em\b|i\b|u\b|ul\b|ol\b|li\b|a\b|h[1-6]\b|blockquote\b|table\b|thead\b|tbody\b|tr\b|td\b|th\b|hr\b)[a-z][^>]*>/gi, "");
  return html.replace(/<([a-z][a-z0-9]*)([^>]*)>/gi, (tagText, rawName, rawAttributes) => {
    const name = rawName.toLowerCase();
    if (!allowedTags.has(name)) return "";
    const safe = [];
    for (const match of rawAttributes.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
      const attribute = match[1].toLowerCase();
      const value = match[2] ?? match[3] ?? match[4] ?? "";
      if (["alt", "title"].includes(attribute)) safe.push(`${attribute}="${value.replace(/"/g, "&quot;")}"`);
      else if ((attribute === "href" && name === "a" && /^(https?:|mailto:|tel:)/i.test(value)) || (attribute === "src" && ["img"].includes(name) && /^https:\/\//i.test(value))) safe.push(`${attribute}="${value.replace(/"/g, "&quot;")}"`);
      else if (["width", "height"].includes(attribute) && /^\d{1,4}$/.test(value)) safe.push(`${attribute}="${value}"`);
    }
    return `<${name}${safe.length ? ` ${safe.join(" ")}` : ""}>`;
  });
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
  const escape = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  return sanitizeCampaignHtml(String(template || "").replace(/\{\{\s*(name|country|course)\s*\}\}/gi, (_all, key) => escape(values?.[key.toLowerCase()] || fallbackValues?.[key.toLowerCase()] || "")));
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

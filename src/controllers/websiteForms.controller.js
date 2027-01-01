import { randomBytes } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import multer from "multer";
import { Router } from "express";
import { notifyAdminsOfNewQuery } from "./onlineQuery.controller.js";
import {
  createPublicFormKey,
  DEFAULT_FORM_SETTINGS,
  normalizeAllowedDomain,
  parseJsonArray,
  resolveWebsiteFormKey,
  runWithPublicFormKey,
  validHexColor,
} from "../services/websiteForms.service.js";

const settingsRow = (row, req) => {
  const settings = { ...DEFAULT_FORM_SETTINGS, ...(row || {}), allowed_domains: parseJsonArray(row?.allowed_domains_json) };
  if (typeof settings.logo_url === "string" && settings.logo_url) {
    try {
      const logo = new URL(settings.logo_url);
      if (logo.pathname.startsWith("/uploads/forms/")) {
        settings.logo_url = `${publicApiBaseUrl(req).replace(/\/api\/v1$/i, "")}${logo.pathname}`;
      }
    } catch { /* Keep non-URL logo values unchanged. */ }
  }
  return settings;
};
const CORNERS = new Set(["top-left", "top-right", "bottom-left", "bottom-right"]);
const ENGLISH_MAX = { ielts: 9, toefl: 120, pte: 90, duolingo: 160 };
const controllerDir = path.dirname(fileURLToPath(import.meta.url));
const formLogosDir = path.resolve(controllerDir, "../../uploads/forms");

async function ensurePublicKey(tenantDb, businessId) {
  const [rows] = await tenantDb.execute(
    "SELECT public_key, is_active FROM public_form_keys WHERE business_id = ? LIMIT 1",
    [businessId],
  );
  if (rows[0]) {
    if (Number(rows[0].is_active) !== 1) {
      await tenantDb.execute("UPDATE public_form_keys SET is_active = 1 WHERE business_id = ?", [businessId]);
    }
    return rows[0].public_key;
  }
  const key = createPublicFormKey();
  await tenantDb.execute(
    "INSERT IGNORE INTO public_form_keys (public_key, business_id) VALUES (?, ?)",
    [key, businessId],
  );
  const [saved] = await tenantDb.execute(
    "SELECT public_key FROM public_form_keys WHERE business_id = ? AND is_active = 1 LIMIT 1",
    [businessId],
  );
  return saved[0]?.public_key || null;
}

function publicApiBaseUrl(req) {
  const requestOrigin = req?.get?.("host") ? `${req.protocol}://${req.get("host")}` : `http://localhost:${process.env.PORT || 3001}`;
  let configured = String(
    process.env.PUBLIC_API_BASE_URL
      || (process.env.NODE_ENV === "production" ? "https://backend.educatia.pk/api/v1" : requestOrigin),
  ).replace(/\/+$/, "");
  if (process.env.NODE_ENV === "production") configured = configured.replace(/^http:\/\//i, "https://");
  return /\/api\/v1$/i.test(configured) ? configured : `${configured}/api/v1`;
}

async function getBusinessForUser(req) {
  const businessId = Number(req.user?.businessId);
  if (!Number.isSafeInteger(businessId) || businessId < 1) return null;
  const [[business]] = await req.tenantDB.execute(
    "SELECT id, business_name FROM businesses WHERE id = ? AND status = 'active' LIMIT 1",
    [businessId],
  );
  return business || null;
}

export async function getWebsiteFormSettings(req, res) {
  try {
    const business = await getBusinessForUser(req);
    if (!business) return res.status(403).json({ success: false, message: "Select an active business first." });
    const publicKey = await ensurePublicKey(req.tenantDB, business.id);
    const formData = await publicFormData({
      tenant: { db: req.tenantDB },
      businessId: business.id,
      companyName: req.tenant.name,
      businessName: business.business_name,
    }, req);
    res.json({ success: true, data: {
      company: { id: req.tenant.id, name: req.tenant.name, code: req.tenant.code },
      business: { id: business.id, name: business.business_name },
      settings: formData.settings,
      countries: formData.countries,
      english_tests: formData.english_tests,
      degree_types: formData.degree_types,
      public_key: publicKey,
      app_base_url: String(process.env.FRONTEND_URL || process.env.APP_PUBLIC_BASE_URL || "http://localhost:5173").replace(/\/+$/, ""),
      api_base_url: publicApiBaseUrl(req),
    } });
  } catch (error) {
    console.error("Read website form settings failed:", error);
    res.status(500).json({ success: false, message: "Could not load website form settings." });
  }
}

export async function saveWebsiteFormSettings(req, res) {
  try {
    const business = await getBusinessForUser(req);
    if (!business) return res.status(403).json({ success: false, message: "Select an active business first." });
    const body = req.body || {};
    const title = String(body.header_title || "").trim();
    const buttonText = String(body.button_text || "").trim();
    const domainsIn = Array.isArray(body.allowed_domains) ? body.allowed_domains : [];
    const allowedDomains = [...new Set(domainsIn.map(normalizeAllowedDomain).filter(Boolean))];
    if (!title || title.length > 160) return res.status(400).json({ success: false, message: "Header title is required and must be 160 characters or fewer." });
    if (!buttonText || buttonText.length > 64) return res.status(400).json({ success: false, message: "Button text is required and must be 64 characters or fewer." });
    if (!validHexColor(body.brand_color)) return res.status(400).json({ success: false, message: "Choose a valid six-digit brand color." });
    if (body.font_color && !validHexColor(body.font_color)) return res.status(400).json({ success: false, message: "Choose a valid six-digit font color or reset it." });
    if (!new Set(["light", "dark"]).has(body.theme)) return res.status(400).json({ success: false, message: "Theme must be light or dark." });
    if (!CORNERS.has(body.button_corner)) return res.status(400).json({ success: false, message: "Choose a valid button corner." });
    if (domainsIn.length !== allowedDomains.length) return res.status(400).json({ success: false, message: "One or more website domains are invalid." });
    const x = Math.min(120, Math.max(8, Math.round(Number(body.horizontal_offset) || 20)));
    const y = Math.min(200, Math.max(8, Math.round(Number(body.vertical_offset) || 20)));
    await req.tenantDB.execute(
      `INSERT INTO business_website_forms
        (business_id, header_title, brand_color, font_color, theme, logo_url, logo_drive_file_id,
         button_text, button_corner, horizontal_offset, vertical_offset, allowed_domains_json, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE header_title = VALUES(header_title), brand_color = VALUES(brand_color),
         font_color = VALUES(font_color), theme = VALUES(theme), button_text = VALUES(button_text),
         button_corner = VALUES(button_corner), horizontal_offset = VALUES(horizontal_offset),
         vertical_offset = VALUES(vertical_offset), allowed_domains_json = VALUES(allowed_domains_json),
         updated_by = VALUES(updated_by)`,
      [business.id, title, body.brand_color.toUpperCase(), body.font_color ? body.font_color.toUpperCase() : null,
        body.theme, body.logo_url || null, body.logo_drive_file_id || null, buttonText, body.button_corner,
        x, y, JSON.stringify(allowedDomains), req.user.id],
    );
    const [rows] = await req.tenantDB.execute("SELECT * FROM business_website_forms WHERE business_id = ?", [business.id]);
    res.json({ success: true, data: settingsRow(rows[0], req) });
  } catch (error) {
    console.error("Save website form settings failed:", error);
    res.status(500).json({ success: false, message: "Could not save website form settings." });
  }
}

const logoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 3 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, done) => {
    const allowed = new Set(["image/png", "image/jpeg", "image/webp"]);
    done(allowed.has(String(file.mimetype).toLowerCase()) ? null : new Error("Logo must be a PNG, JPG, or WebP image."), allowed.has(String(file.mimetype).toLowerCase()));
  },
});
export const uploadWebsiteFormLogo = logoUpload.single("logo");

function imageSignature(file) {
  const b = file?.buffer;
  if (!Buffer.isBuffer(b)) return false;
  if (file.mimetype === "image/png") return b.length > 8 && b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (file.mimetype === "image/jpeg") return b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (file.mimetype === "image/webp") return b.length > 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP";
  return false;
}

export async function uploadWebsiteLogo(req, res) {
  let savedPath;
  try {
    const business = await getBusinessForUser(req);
    if (!business) return res.status(403).json({ success: false, message: "Select an active business first." });
    if (!req.file || !imageSignature(req.file)) return res.status(400).json({ success: false, message: "Upload a valid PNG, JPG, or WebP logo under 3 MB." });
    const extensions = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp" };
    const fileName = `qubix-form-${req.tenant.id}-${business.id}-${Date.now()}-${randomBytes(8).toString("hex")}${extensions[req.file.mimetype]}`;
    await mkdir(formLogosDir, { recursive: true });
    savedPath = path.join(formLogosDir, fileName);
    await writeFile(savedPath, req.file.buffer, { flag: "wx" });
    const serverBaseUrl = publicApiBaseUrl(req).replace(/\/api\/v1$/i, "");
    const logoUrl = `${serverBaseUrl}/uploads/forms/${encodeURIComponent(fileName)}`;
    await req.tenantDB.execute(
      `INSERT INTO business_website_forms (business_id, logo_url, logo_drive_file_id, allowed_domains_json)
       VALUES (?, ?, NULL, JSON_ARRAY()) ON DUPLICATE KEY UPDATE logo_url = VALUES(logo_url), logo_drive_file_id = NULL`,
      [business.id, logoUrl],
    );
    res.status(201).json({ success: true, data: { logo_url: logoUrl, logo_drive_file_id: null } });
  } catch (error) {
    if (savedPath) await unlink(savedPath).catch(() => {});
    console.error("Upload website form logo failed:", error);
    res.status(error.code === "LIMIT_FILE_SIZE" ? 413 : 500).json({ success: false, message: error.message || "Could not store the logo." });
  }
}

export async function resolvePublicWebsiteForm(req, res, next) {
  try {
    const context = await resolveWebsiteFormKey(req.params.companyCode, req.params.formKey);
    if (!context) return res.status(404).json({ success: false, message: "This website form is unavailable." });
    req.publicForm = context;
    return next();
  } catch (error) {
    console.error("Resolve public website form failed:", error);
    return res.status(503).json({ success: false, message: "Website form is temporarily unavailable." });
  }
}

async function publicFormData(context, req) {
  const [formRows] = await context.tenant.db.execute("SELECT * FROM business_website_forms WHERE business_id = ? LIMIT 1", [context.businessId]);
  const [countries] = await context.tenant.db.execute(
    `SELECT id, name FROM countries WHERE is_active = 1 AND is_deleted = 0
      AND (business_id = ? OR business_id IS NULL)
      ORDER BY (business_id IS NULL), name`, [context.businessId],
  );
  const [tests] = await context.tenant.db.execute(
    `SELECT id, name FROM config_values WHERE type = 'english_test_type' AND is_active = 1 AND is_deleted = 0
      AND (business_id = ? OR business_id IS NULL)
      ORDER BY (business_id IS NULL), sort_order, name`, [context.businessId],
  );
  const [degrees] = await context.tenant.db.execute(
    `SELECT id, name FROM config_values WHERE type = 'degree_type' AND is_active = 1 AND is_deleted = 0
      AND (business_id = ? OR business_id IS NULL)
      ORDER BY (business_id IS NULL), sort_order, name`, [context.businessId],
  );
  const uniqueByName = (items) => {
    const seen = new Set();
    return items.filter((item) => {
      const key = String(item.name || "").trim().toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  const testNames = uniqueByName(tests).map((item) => item.name).filter((name) => String(name).trim().toLowerCase() !== "yes");
  if (!testNames.some((name) => /not\s+(?:yet\s+taken|taken\s+yet)/i.test(name))) testNames.push("Not yet taken");
  return {
    company: { name: context.companyName }, business: { name: context.businessName },
    settings: settingsRow(formRows[0], req), countries: uniqueByName(countries).filter((item) => !["no preference", "no prference", "nope"].includes(String(item.name || "").trim().toLowerCase())), english_tests: testNames,
    degree_types: uniqueByName(degrees).map((item) => item.name),
  };
}

export async function getPublicWebsiteForm(req, res) {
  try {
    const data = await publicFormData(req.publicForm, req);
    res.set("Cache-Control", "public, max-age=60");
    return res.json({ success: true, data });
  } catch (error) {
    console.error("Get public website form failed:", error);
    return res.status(503).json({ success: false, message: "Website form details are temporarily unavailable." });
  }
}

const cleanText = (value, max = 500) => String(value ?? "").trim().slice(0, max);
const normalizePhone = (value) => String(value || "").replace(/\D/g, "");
const normalizePakistaniMobile = (value) => {
  let digits = normalizePhone(value);
  if (digits.startsWith("0092")) digits = digits.slice(4);
  else if (digits.startsWith("92")) digits = digits.slice(2);
  if (digits.startsWith("0")) digits = digits.slice(1);
  return digits;
};
const validName = (value) => value.length >= 2 && value.length <= 100 && /^[\p{L}\p{M}\s.'’-]+$/u.test(value);

function safeReferer(value, allowedDomains) {
  try {
    const url = new URL(String(value || ""));
    if (!["http:", "https:"].includes(url.protocol)) return null;
    const host = url.host.toLowerCase();
    const allowed = allowedDomains.some((origin) => {
      const pattern = new URL(origin);
      const patternHost = pattern.host.toLowerCase();
      return pattern.protocol === url.protocol && (patternHost.startsWith("*.")
        ? (host.endsWith(patternHost.slice(1)) && host !== patternHost.slice(2))
        : host === patternHost);
    });
    if (!allowed) return null;
    url.search = "";
    url.hash = "";
    return url.href.slice(0, 1000);
  } catch { return null; }
}

function validatedDomainOrigins(value) {
  return parseJsonArray(value).map((entry) => {
    const origin = String(entry || "").trim();
    if (!/^https?:\/\//i.test(origin)) return null;
    const normalized = normalizeAllowedDomain(origin.replace(/^https?:\/\//i, ""));
    return normalized === origin ? normalized : null;
  }).filter(Boolean);
}

export async function submitPublicWebsiteForm(req, res) {
  try {
    const body = req.body || {};
    if (cleanText(body.website, 300)) return res.status(200).json({ success: true, message: "Your request has been received." });
    const name = cleanText(body.name, 100);
    const email = cleanText(body.email, 150).toLowerCase();
    const rawPhone = cleanText(body.phone, 30);
    const phoneDigits = normalizePhone(rawPhone);
    const phone = phoneDigits.startsWith("92") ? `+92 ${phoneDigits.slice(2)}` : `+${phoneDigits}`;
    const city = cleanText(body.city, 100);
    const course = cleanText(body.course, 150);
    const degree = cleanText(body.degree, 100);
    const rawYear = String(body.degree_year ?? "").trim();
    const year = Number(rawYear);
    const grades = cleanText(body.grades, 50);
    const university = cleanText(body.university, 150);
    const test = cleanText(body.english_test, 50);
    const rawCountries = Array.isArray(body.preferred_countries) ? body.preferred_countries : [];
    const countryIds = [...new Set(rawCountries.map((value) => typeof value === "object" ? Number(value?.id) : Number(value)).filter((value) => Number.isSafeInteger(value) && value > 0))];
    const countryNamesRequested = [...new Set(rawCountries.filter((value) => typeof value === "string" && !/^\d+$/.test(value)).map((value) => cleanText(value, 100)).filter(Boolean))];
    const errors = [];
    if (!validName(name)) errors.push("Enter a valid full name.");
    if (!/^[^\s@]+@([^\s@.,]+\.)+[^\s@.,]{2,}$/.test(email)) errors.push("Enter a valid email address.");
    if (phoneDigits.startsWith("92")) {
      if (!/^923\d{9}$/.test(phoneDigits)) errors.push("Enter a valid Pakistan mobile number with 10 digits after +92.");
    } else if (phoneDigits.length < 7 || phoneDigits.length > 15) {
      errors.push("Enter a valid phone number with 7 to 15 digits.");
    }
    if (!city || city.length > 100) errors.push("City is required.");
    if (!countryIds.length && !countryNamesRequested.length) errors.push("Choose at least one valid destination country.");
    if (!degree || degree.length > 100) errors.push("Highest degree is required.");
    if (!/^\d{4}$/.test(rawYear) || !Number.isInteger(year) || year < 1950 || year > new Date().getFullYear()) errors.push("Enter a valid 4-digit degree completion year.");
    if (grades && !/^\d+(?:\.\d+)?%?$/.test(grades)) errors.push("Grades / GPA must be a number, with an optional decimal and trailing % sign.");
    if (!test) errors.push("Choose an English test option.");
    if (errors.length) return res.status(400).json({ success: false, message: errors.join(" ") });

    const data = await runWithPublicFormKey(req.params.companyCode, req.params.formKey, async (context) => {
      const selectedCountries = [...countryIds.map((id) => ({ kind: "id", value: id })), ...countryNamesRequested.map((name) => ({ kind: "name", value: name }))];
      const predicates = selectedCountries.map((country) => country.kind === "id" ? "id = ?" : "LOWER(name) = LOWER(?)").join(" OR ");
      const [countryRows] = await context.tenant.db.execute(
        `SELECT id, name FROM countries WHERE (${predicates})
          AND is_active = 1 AND is_deleted = 0 AND (business_id = ? OR business_id IS NULL)`,
        [...selectedCountries.map((country) => country.value), context.businessId],
      );
      if (countryRows.length !== selectedCountries.length) return { error: "One or more selected countries are unavailable." };
      const [testRows] = await context.tenant.db.execute(
        `SELECT name FROM config_values WHERE type = 'english_test_type' AND is_active = 1 AND is_deleted = 0
          AND (business_id = ? OR business_id IS NULL)`, [context.businessId],
      );
      const allowedTests = testRows.map((item) => item.name).filter((name) => String(name).trim().toLowerCase() !== "yes");
      if (!allowedTests.some((option) => /not\s+(?:yet\s+taken|taken\s+yet)/i.test(option))) allowedTests.push("Not yet taken");
      const selectedTest = allowedTests.find((option) => option.toLowerCase() === test.toLowerCase());
      if (!selectedTest) return { error: "Choose an available English test option." };
      const notTaken = /not\s+(?:yet\s+taken|taken\s+yet)/i.test(selectedTest);
      let score = null;
      if (!notTaken) {
        score = Number(body.english_test_score);
        const max = ENGLISH_MAX[selectedTest.toLowerCase()];
        if (!Number.isFinite(score) || score < 0 || (max && score > max) || (selectedTest.toLowerCase() !== "ielts" && !Number.isInteger(score))) {
          return { error: "Enter a valid score for the selected English test." };
        }
      }
      const settings = await context.tenant.db.execute("SELECT allowed_domains_json FROM business_website_forms WHERE business_id = ?", [context.businessId]);
      const allowedDomains = parseJsonArray(settings[0]?.[0]?.allowed_domains_json);
      const pageUrl = safeReferer(body.page_url || req.get("referer"), allowedDomains);
      if (!pageUrl) return { error: "This website is not allowed to submit this form." };

      const countryNames = selectedCountries.map((country) => countryRows.find((item) => country.kind === "id" ? Number(item.id) === country.value : String(item.name).toLowerCase() === country.value.toLowerCase())?.name).filter(Boolean);
      const formData = await publicFormData(context, req);
      const degreeTypes = formData.degree_types;
      const selectedDegree = degreeTypes.find((option) => option.toLowerCase() === degree.toLowerCase()) || degree;
      if (degreeTypes.length && !degreeTypes.some((option) => option.toLowerCase() === degree.toLowerCase())) return { error: "Choose an available highest degree." };
      const message = cleanText(body.notes, 5000) || null;
      const ip = String(req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.socket?.remoteAddress || "unknown").slice(0, 45);
      const [[{ recent }]] = await context.tenant.db.execute(
        `SELECT COUNT(*) AS recent FROM online_queries WHERE is_deleted = 0 AND business_id = ?
          AND LOWER(email) = ? AND phone = ? AND ip_address = ? AND created_at > DATE_SUB(NOW(), INTERVAL 24 HOUR)`,
        [context.businessId, email, phone, ip],
      );
      const [[duplicate]] = await context.tenant.db.execute(
        `SELECT id FROM online_queries WHERE is_deleted = 0 AND business_id = ? AND source = 'Website Form'
          AND LOWER(email) = ? AND phone = ? AND page_url = ? AND created_at > DATE_SUB(NOW(), INTERVAL 24 HOUR)
          ORDER BY id DESC LIMIT 1`,
        [context.businessId, email, phone, pageUrl],
      );
      if (duplicate) return { duplicate: true, query: duplicate };
      if (Number(recent) >= 3) return { error: "We already received your request. Our team will contact you soon.", limited: true };
      const [result] = await context.tenant.db.execute(
        `INSERT INTO online_queries
          (name, email, phone, city, preferred_country, preferred_countries, course, message,
           english_test, english_test_score, last_degree, degree_year, degree_grades, degree_university,
           source, page_url, ip_address, status, business_id, is_deleted, email_marketing_consent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Website Form', ?, ?, 'new', ?, 0, ?)`,
        [name, email, phone, city, countryNames[0], JSON.stringify(countryNames), course || null, message,
          selectedTest, score, selectedDegree, year, grades || null, university || null, pageUrl, ip, context.businessId, body.email_marketing_consent === true ? 1 : 0],
      );
      const [[query]] = await context.tenant.db.execute("SELECT * FROM online_queries WHERE id = ? AND business_id = ?", [result.insertId, context.businessId]);
      notifyAdminsOfNewQuery(query).catch((error) => console.error("Website form notification failed:", error));
      const [[lead]] = await context.tenant.db.execute(
        "SELECT id FROM leads WHERE is_deleted = 0 AND business_id = ? AND (LOWER(email) = ? OR phone = ?) LIMIT 1",
        [context.businessId, email, phone],
      );
      return { query, already_registered: Boolean(lead) };
    });
    if (!data) return res.status(404).json({ success: false, message: "This website form is unavailable." });
    if (data.error) return res.status(data.limited ? 429 : 400).json({ success: false, message: data.error });
    if (data.duplicate) return res.status(200).json({ success: true, message: "We already received your request. Our team will contact you soon.", duplicate: true, query: { id: data.query.id } });
    return res.status(201).json({ success: true, message: "Your enquiry has been sent.", already_registered: data.already_registered, query: { id: data.query.id } });
  } catch (error) {
    console.error("Website form submission failed:", error);
    return res.status(500).json({ success: false, message: "Could not send your enquiry. Please try again." });
  }
}

const htmlEscape = (value) => String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
export async function serveWebsiteFormFrame(req, res) {
  const [rows] = await req.publicForm.tenant.db.execute("SELECT allowed_domains_json FROM business_website_forms WHERE business_id = ?", [req.publicForm.businessId]);
  const domains = validatedDomainOrigins(rows[0]?.allowed_domains_json);
  const ancestors = domains.length ? domains.join(" ") : "'none'";
  const frontend = String(process.env.FRONTEND_URL || process.env.APP_PUBLIC_BASE_URL || "http://localhost:5173").replace(/\/+$/, "");
  const referringPage = safeReferer(req.query.page || req.get("referer"), domains) || "";
  const url = `${frontend}/embed-form/${encodeURIComponent(req.params.companyCode)}/${encodeURIComponent(req.params.formKey)}?ref=${encodeURIComponent(referringPage)}`;
  res.set({
    "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; frame-src ${frontend}; frame-ancestors ${ancestors}; base-uri 'none'; form-action 'none'`,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Cache-Control": "no-store",
    "Content-Type": "text/html; charset=utf-8",
  });
  return res.status(200).send(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><iframe title="Website enquiry form" src="${htmlEscape(url)}" style="display:block;width:100%;height:100vh;border:0" loading="eager"></iframe></body></html>`);
}

export function createWebsiteFormsRouter(readLimit, writeLimit) {
  const router = Router();
  router.get("/:companyCode/:formKey", readLimit, resolvePublicWebsiteForm, getPublicWebsiteForm);
  router.post("/:companyCode/:formKey", writeLimit, resolvePublicWebsiteForm, submitPublicWebsiteForm);
  router.get("/:companyCode/:formKey/frame", readLimit, resolvePublicWebsiteForm, serveWebsiteFormFrame);
  return router;
}

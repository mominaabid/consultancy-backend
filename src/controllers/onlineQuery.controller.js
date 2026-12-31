// src/controllers/onlineQuery.controller.js
// ─────────────────────────────────────────────────────────────────────────────
// ONLINE QUERIES
//
// Website ("Apply Now") submissions pehle yahan aati hain — `leads` me nahi.
// Admin portal par unhe review karta hai aur "Convert to Lead" par hi `leads`
// me row banti hai.
//
// Leads se do ahem farq:
//   1. Duplicate email/phone par submission BLOCK nahi hoti — save ho jati hai
//      aur bas flag lag jata hai. (Wohi banda dobara poochh sakta hai.)
//   2. Ye rows kabhi Leads Kanban / dashboard stats me nahi ginti.
//
// Admin and permitted staff roles use the shared /admin/online-queries endpoints.
// ─────────────────────────────────────────────────────────────────────────────
import db from "../models/mysql/index.js";
import rawDb from "../config/db.js";
import { logActivity } from "../services/activityLog.service.js";
import sseManager from "../utils/sseManager.js";
import { storeNotification } from "../utils/notificationHelper.js";
import { businessScope, businessScopedWhere } from "../utils/businessScope.js";
import {
  sendNewOnlineQueryEmail,
  sendLeadConfirmationEmail,
} from "../services/email.service.js";
import {
  resolveConfigId,
  validateNoDuplicateDegrees,
  handleLeadEducation,
} from "./lead.controller.js";
import { extractLeadValues } from "../services/metaLeadAds.service.js";

const { OnlineQuery, Lead, User } = db;

function parsePreferredCountries(value) {
  if (Array.isArray(value)) {
    const unique = [];
    const seen = new Set();
    for (const item of value) {
      const country = String(item || "").trim();
      const key = country.toLocaleLowerCase();
      if (country && !seen.has(key)) {
        seen.add(key);
        unique.push(country);
      }
    }
    return unique;
  }
  if (typeof value !== "string" || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsePreferredCountries(parsed);
    if (typeof parsed === "string") return parsePreferredCountries(parsed);
  } catch { /* Older sources may store a plain comma-separated value. */ }
  return parsePreferredCountries(value.split(/[,;\n]/));
}

function normalizeOnlineQuery(row) {
  if (!row) return row;
  const hydrated = { ...row };
  if (String(row.source || "").toLowerCase() === "facebook" && row.meta_field_data) {
    let fieldData = row.meta_field_data;
    if (typeof fieldData === "string") {
      try { fieldData = JSON.parse(fieldData); } catch { fieldData = []; }
    }
    const mapped = extractLeadValues(fieldData);
    for (const key of ["name", "email", "phone", "city", "preferred_country", "course"]) {
      if (!String(hydrated[key] || "").trim() && mapped[key]) hydrated[key] = mapped[key];
    }
  }
  const countries = parsePreferredCountries(hydrated.preferred_countries);
  hydrated.preferred_countries = countries.length
    ? countries
    : parsePreferredCountries(hydrated.preferred_country);
  if (!String(hydrated.preferred_country || "").trim() && hydrated.preferred_countries.length) {
    hydrated.preferred_country = hydrated.preferred_countries[0];
  }
  return hydrated;
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

// In-memory rate limiter: max 5 submissions per IP per 10 minutes.
const queryRateMap = new Map();
const QUERY_RATE_WINDOW_MS = 10 * 60 * 1000;
const QUERY_RATE_MAX = 5;

function isQueryRateLimited(ip) {
  const now = Date.now();
  const entry = queryRateMap.get(ip);
  if (!entry || now - entry.start > QUERY_RATE_WINDOW_MS) {
    queryRateMap.set(ip, { start: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > QUERY_RATE_MAX;
}

function getClientIp(req) {
  return (
    req.headers["x-forwarded-for"]?.split(",")[0]?.trim() ||
    req.socket?.remoteAddress ||
    "unknown"
  );
}

// Phone ko sirf digits par le aata hai taake "+92 300 1234567" aur
// "03001234567" ko ek hi samjha jaye.
function normalizePhone(phone) {
  return String(phone || "").replace(/\D/g, "");
}

const ENGLISH_TEST_MAX = { ielts: 9, toefl: 120, pte: 90, duolingo: 160 };

// Validation rules portal ke leads se bilkul same hain — taake convert ke waqt
// data reject na ho jaye.
function validateQueryPayload(body) {
  const errors = [];
  const {
    name,
    email,
    phone,
    english_test,
    english_test_score,
    education,
  } = body || {};

  const trimmedName = String(name || "").trim();
  if (!trimmedName) errors.push("Full name is required.");
  else if (trimmedName.length < 3 || trimmedName.length > 50)
    errors.push("Name must be 3–50 characters long.");
  else if (!/^[\p{L}\s]+$/u.test(trimmedName))
    errors.push("Name must contain only letters and spaces.");

  const trimmedEmail = String(email || "").trim().toLowerCase();
  if (!trimmedEmail) errors.push("Email is required.");
  else if (!/^[^\s@]+@([^\s@.,]+\.)+[^\s@.,]{2,}$/.test(trimmedEmail))
    errors.push("Email must be a valid format (e.g., name@domain.com).");

  const trimmedPhone = String(phone || "").trim();
  if (!trimmedPhone) errors.push("Phone number is required.");
  else if (normalizePhone(trimmedPhone).length < 11)
    errors.push("Phone number must have at least 11 digits.");

  // ── English test (optional) ──
  const englishTestName = String(english_test || "").trim();
  const hasEnglishTest =
    englishTestName.length > 0 && !/not\s*yet/i.test(englishTestName);
  let englishScoreValue = null;
  if (hasEnglishTest) {
    const max = ENGLISH_TEST_MAX[englishTestName.toLowerCase()];
    englishScoreValue = parseFloat(String(english_test_score ?? "").trim());
    if (isNaN(englishScoreValue)) {
      errors.push(`Please provide your ${englishTestName} overall score.`);
    } else if (max && (englishScoreValue < 0 || englishScoreValue > max)) {
      errors.push(`${englishTestName} score must be between 0 and ${max}.`);
    } else if (
      englishTestName.toLowerCase() !== "ielts" &&
      !Number.isInteger(englishScoreValue)
    ) {
      errors.push(`${englishTestName} score must be a whole number.`);
    }
  }

  // ── Education (optional; website sirf ek "last degree" bhejti hai) ──
  const currentYear = new Date().getFullYear();
  const educationInput = (Array.isArray(education) ? education : []).filter(
    (e) => e && (e.degree || e.degree_id)
  );
  educationInput.forEach((edu, idx) => {
    const year = Number(edu.year_awarded);
    if (!edu.year_awarded || isNaN(year) || year < 1950 || year > currentYear) {
      errors.push(
        `Education #${idx + 1}: year awarded must be between 1950 and ${currentYear}.`
      );
    }
    if (edu.completion_month !== undefined && edu.completion_month !== null && edu.completion_month !== "") {
      const month = Number(edu.completion_month);
      if (!Number.isInteger(month) || month < 1 || month > 12) {
        errors.push(`Education #${idx + 1}: completion month must be between 1 and 12.`);
      }
    }
  });

  return {
    errors,
    clean: {
      name: trimmedName,
      email: trimmedEmail,
      phone: trimmedPhone,
      hasEnglishTest,
      englishTestName,
      englishScoreValue,
      educationInput,
    },
  };
}

// Kya is email/phone se pehle se koi lead mojood hai?
// Phone ko normalize karke compare karte hain taake formatting ka farq na pade.
async function findMatchingLead(email, phone, businessId = null) {
  const trimmedEmail = String(email || "").trim().toLowerCase();
  const phoneDigits = normalizePhone(phone);

  if (trimmedEmail) {
    const byEmail = await Lead.findOne({ where: { email: trimmedEmail, ...(businessId == null ? {} : { business_id: businessId }) } });
    if (byEmail) return { lead: byEmail, field: "email" };
  }

  if (phoneDigits) {
    try {
      const [rows] = await rawDb.query(
        `SELECT * FROM leads
          WHERE is_deleted = 0
            AND (? IS NULL OR business_id = ?)
            AND REPLACE(REPLACE(REPLACE(REPLACE(phone, ' ', ''), '-', ''), '+', ''), '(', '')
                = ?
          LIMIT 1`,
        [businessId, businessId, phoneDigits]
      );
      if (rows?.[0]) return { lead: rows[0], field: "phone" };
    } catch {
      const byPhone = await Lead.findOne({ where: { phone: String(phone).trim(), ...(businessId == null ? {} : { business_id: businessId }) } });
      if (byPhone) return { lead: byPhone, field: "phone" };
    }
  }

  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// PUBLIC — POST /api/v1/public/queries   (no auth, called by the website)
// ─────────────────────────────────────────────────────────────────────────────
export async function createOnlineQuery(req, res) {
  try {
    const ip = getClientIp(req);

    if (isQueryRateLimited(ip)) {
      return res.status(429).json({
        success: false,
        message: "Too many submissions. Please try again later.",
      });
    }

    const { errors, clean } = validateQueryPayload(req.body);
    if (errors.length > 0) {
      return res.status(400).json({ success: false, message: errors.join(" ") });
    }

    const {
      city,
      country,
      course,
      message,
      source,
      page_url,
      website,         // honeypot — sirf bots isay bharte hain
      country_id,
    } = req.body || {};

    let preferredCountryId = null;
    let preferredCountryName = null;
    if (country_id !== undefined && country_id !== null && country_id !== "") {
      const parsedCountryId = Number(country_id);
      if (!Number.isInteger(parsedCountryId) || parsedCountryId < 1) {
        return res.status(400).json({ success: false, message: "Please select a valid destination country." });
      }
      const [[activeCountry]] = await rawDb.query(
        "SELECT id, name FROM countries WHERE id = ? AND is_active = 1 AND is_deleted = 0 LIMIT 1",
        [parsedCountryId]
      );
      if (!activeCountry) return res.status(400).json({ success: false, message: "That destination is no longer available. Please choose an active country." });
      preferredCountryId = activeCountry.id;
      preferredCountryName = activeCountry.name;
    }

    const requestSource = source && String(source).trim() ? String(source).trim() : "Website";
    const requestMessage = message && String(message).trim() ? String(message).trim() : null;

    // Chatbot form retries (including a refresh after a lost response) should
    // return the original enquiry instead of creating a duplicate review item.
    if (requestSource.toLowerCase() === "chatbot") {
      const [[existing]] = await rawDb.query(
        `SELECT id, name FROM online_queries
          WHERE is_deleted = 0 AND source = 'Chatbot' AND email = ? AND phone = ?
            AND business_id = ?
            AND message <=> ? AND created_at > DATE_SUB(NOW(), INTERVAL 24 HOUR)
          ORDER BY id DESC LIMIT 1`,
        [clean.email, clean.phone, Number(process.env.DEFAULT_BUSINESS_ID || 1), requestMessage]
      );
      if (existing) {
        return res.status(200).json({
          success: true,
          duplicate: true,
          message: "We already received this application enquiry. Our team will contact you soon.",
          query: { id: existing.id, name: existing.name, reference: `EDU-Q-${existing.id}` },
        });
      }
    }

    // ── Extra anti-spam: same email + same IP se 24h me max 3 queries ──
    try {
      const [[{ recent } = { recent: 0 }]] = await rawDb.query(
        `SELECT COUNT(*) AS recent FROM online_queries
          WHERE is_deleted = 0 AND email = ? AND ip_address = ?
            AND business_id = ?
            AND created_at > DATE_SUB(NOW(), INTERVAL 24 HOUR)`,
        [clean.email, ip, Number(process.env.DEFAULT_BUSINESS_ID || 1)]
      );
      if (recent >= 3) {
        return res.status(429).json({
          success: false,
          message:
            "We've already received your request. Our team will contact you soon.",
        });
      }
    } catch (err) {
      console.error("⚠️ Online query throttle check failed:", err.message);
    }

    const firstDegree = clean.educationInput[0] || null;

    const data = {
      name: clean.name,
      email: clean.email,
      phone: clean.phone,
      city: city && String(city).trim() ? String(city).trim() : null,
      preferred_country:
        preferredCountryName || (country && String(country).trim() ? String(country).trim() : null),
      preferred_country_id: preferredCountryId,
      course: course && String(course).trim() ? String(course).trim() : null,
      message: requestMessage,
      english_test: clean.englishTestName || null,
      english_test_score: clean.hasEnglishTest ? clean.englishScoreValue : null,
      last_degree: firstDegree ? String(firstDegree.degree).trim() : null,
      degree_year: firstDegree ? Number(firstDegree.year_awarded) : null,
      degree_grades: firstDegree?.grades_cgpa
        ? String(firstDegree.grades_cgpa).trim()
        : null,
      degree_university: firstDegree?.board_university
        ? String(firstDegree.board_university).trim()
        : null,
      source: requestSource,
      page_url: page_url ? String(page_url).slice(0, 255) : null,
      ip_address: ip.slice(0, 45),
      // Honeypot bhara hua hai → chupke se spam mark kar do, visitor ko normal
      // success dikhao taake bot ko pata na chale.
      status: website ? "spam" : "new",
      business_id: Number(process.env.DEFAULT_BUSINESS_ID || 1),
    };

    let query;
    try {
      query = await OnlineQuery.create(data);
    } catch (error) {
      // Keep the public enquiry endpoint compatible with databases that have
      // not yet run the additive preferred_country_id migration. The selected
      // country name is still saved; the ID is saved on later submissions once
      // the additive migration has been applied.
      if (error?.code === "ER_BAD_FIELD_ERROR" && /preferred_country_id/i.test(error.message || "")) {
        const legacyData = { ...data };
        delete legacyData.preferred_country_id;
        query = await OnlineQuery.create(legacyData);
        console.warn("online_queries.preferred_country_id is missing; saved the country name only. Run online_queries_migration.sql to retain destination IDs.");
      } else {
        throw error;
      }
    }

    // Pehle se lead mojood hai? Visitor ko block nahi karte — bas bata dete hain.
    const match = await findMatchingLead(clean.email, clean.phone, Number(process.env.DEFAULT_BUSINESS_ID || 1));

    // Spam ko aage notify nahi karte.
    if (data.status !== "spam") {
      notifyAdminsOfNewQuery(query).catch((err) =>
        console.error("⚠️ Online query admin notification failed:", err)
      );

      sendLeadConfirmationEmail({
        to: query.email,
        name: query.name,
        reference: `EDU-Q-${query.id}`,
      }).catch((err) =>
        console.error("Background query confirmation email error:", err)
      );
    }


    return res.status(201).json({
      success: true,
      message: "Your consultation request has been received!",
      already_registered: !!match,
      query: { id: query.id, name: query.name, reference: `EDU-Q-${query.id}` },
    });
  } catch (error) {
    console.error("❌ Error creating online query:", error);
    return res.status(500).json({
      success: false,
      message:
        "Something went wrong while submitting your request. Please try again.",
    });
  }
}

// Saare admins ko SSE + stored notification + email. Kabhi throw nahi karta.
export async function notifyAdminsOfNewQuery(query) {
  const admins = await User.findAll({
    where: { role: "admin", is_active: true, business_id: query.business_id },
    attributes: ["id", "name", "email"],
  });

  for (const admin of admins) {
    const notifMessage = `🌐 New online query: "${query.name}"${
      query.preferred_country ? ` (${query.preferred_country})` : ""
    } — review it on the Online Queries page.`;

    sseManager.sendToUser(admin.id.toString(), {
      type: "online_query_created",
      message: notifMessage,
      queryId: query.id,
      queryName: query.name,
    });

    await storeNotification(admin.id, "online_query_created", notifMessage, {
      queryId: query.id,
      queryName: query.name,
      source: query.source || "Website",
    });

    if (admin.email) {
      sendNewOnlineQueryEmail({
        adminEmail: admin.email,
        adminName: admin.name,
        query,
      }).catch((err) => console.error("Background email error:", err));
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ADMIN — GET /api/v1/admin/online-queries
// ─────────────────────────────────────────────────────────────────────────────
export async function getAllOnlineQueries(req, res) {
  try {
    const {
      page = 1,
      limit = 10,
      search,
      status,
      source,
      country,
      start,
      end,
    } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    let where = ` WHERE q.is_deleted = 0 AND ${businessScope(req, "q").sql}`;
    const params = [...businessScope(req, "q").params];

    if (search) {
      where += ` AND (q.name LIKE ? OR q.email LIKE ? OR q.phone LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
    if (status) {
      where += ` AND q.status = ?`;
      params.push(status);
    }
    if (source) {
      where += ` AND q.source = ?`;
      params.push(source);
    }
    if (country) {
      where += ` AND (q.preferred_country = ? OR JSON_CONTAINS(COALESCE(q.preferred_countries, JSON_ARRAY()), JSON_QUOTE(?)))`;
      params.push(country);
      params.push(country);
    }
    if (start && end) {
      where += ` AND q.created_at BETWEEN ? AND ?`;
      params.push(new Date(start), new Date(end));
    }

    // existing_lead_id: is query ke email/phone se koi lead pehle se mojood hai?
    // Portal is par "Already a lead" badge dikhata hai.
    const sql = `
      SELECT
        q.*,
        ru.name AS reviewed_by_name,
        cu.name AS converted_by_name,
        (
          SELECT l.id FROM leads l
           WHERE l.is_deleted = 0 AND l.business_id = q.business_id
             AND LOWER(COALESCE(q.source, '')) <> 'whatsapp'
             AND (
               l.email = q.email
               OR REPLACE(REPLACE(REPLACE(REPLACE(l.phone,' ',''),'-',''),'+',''),'(','')
                  = REPLACE(REPLACE(REPLACE(REPLACE(q.phone,' ',''),'-',''),'+',''),'(','')
             )
           LIMIT 1
        ) AS existing_lead_id
      FROM online_queries q
      LEFT JOIN users ru ON q.reviewed_by  = ru.id
      LEFT JOIN users cu ON q.converted_by = cu.id
      ${where}
      ORDER BY
        CASE
          WHEN LOWER(COALESCE(q.source, '')) = 'whatsapp' AND LOWER(COALESCE(q.status, '')) = 'new' THEN 0
          ELSE 1
        END,
        q.updated_at DESC,
        q.id DESC
      LIMIT ? OFFSET ?
    `;

    const [countResult] = await rawDb.query(
      `SELECT COUNT(*) AS total FROM online_queries q ${where}`,
      params
    );
    const total = countResult[0]?.total || 0;

    const [rows] = await rawDb.query(sql, [
      ...params,
      parseInt(limit),
      parseInt(offset),
    ]);

    // WhatsApp query row timestamps can be timezone-normalized differently by
    // MySQL drivers. The inbound event timestamp is the authoritative activity time.
    const whatsappIds = (rows || [])
      .filter((row) => String(row.source || "").toLowerCase() === "whatsapp")
      .map((row) => Number(row.id))
      .filter(Number.isSafeInteger);
    if (whatsappIds.length) {
      try {
        const placeholders = whatsappIds.map(() => "?").join(",");
        const [activityRows] = await rawDb.query(
          `SELECT query_id,
                  DATE_FORMAT(MAX(message_created_at), '%Y-%m-%dT%H:%i:%s.000Z') AS latest_activity_at
             FROM whatsapp_inbound_messages
            WHERE query_id IN (${placeholders})
            GROUP BY query_id`,
          whatsappIds,
        );
        const latestByQuery = new Map(activityRows.map((row) => [Number(row.query_id), row.latest_activity_at]));
        for (const row of rows) {
          row.latest_activity_at = latestByQuery.get(Number(row.id)) || row.updated_at;
        }
      } catch (error) {
        if (error.code !== "ER_NO_SUCH_TABLE") throw error;
      }
    }

    const hydratedRows = (rows || []).map(normalizeOnlineQuery);
    return res.json({
      success: true,
      data: {
        queries: hydratedRows,
        pagination: {
          total,
          page: parseInt(page),
          limit: parseInt(limit),
          totalPages: Math.ceil(total / parseInt(limit)),
        },
      },
    });
  } catch (error) {
    console.error("❌ Error fetching online queries:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to fetch online queries." });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ADMIN — GET /api/v1/admin/online-queries/stats
// ─────────────────────────────────────────────────────────────────────────────
export async function getOnlineQueryStats(req, res) {
  try {
    const [rows] = await rawDb.query(`
      SELECT
        COUNT(*)                                                   AS total,
        SUM(status = 'new')                                        AS new_count,
        SUM(status = 'reviewed')                                   AS reviewed,
        SUM(status = 'converted')                                  AS converted,
        SUM(status = 'spam')                                       AS spam,
        SUM(DATE(created_at) = CURDATE())                          AS today,
        SUM(YEAR(created_at) = YEAR(CURDATE()) AND MONTH(created_at) = MONTH(CURDATE()) AND DAYOFMONTH(created_at) BETWEEN 1 AND 7)   AS created_week_1,
        SUM(YEAR(created_at) = YEAR(CURDATE()) AND MONTH(created_at) = MONTH(CURDATE()) AND DAYOFMONTH(created_at) BETWEEN 8 AND 14)  AS created_week_2,
        SUM(YEAR(created_at) = YEAR(CURDATE()) AND MONTH(created_at) = MONTH(CURDATE()) AND DAYOFMONTH(created_at) BETWEEN 15 AND 21) AS created_week_3,
        SUM(YEAR(created_at) = YEAR(CURDATE()) AND MONTH(created_at) = MONTH(CURDATE()) AND DAYOFMONTH(created_at) BETWEEN 22 AND 28) AS created_week_4,
        SUM(YEAR(created_at) = YEAR(CURDATE()) AND MONTH(created_at) = MONTH(CURDATE()) AND DAYOFMONTH(created_at) >= 29)          AS created_week_5
      FROM online_queries
      WHERE is_deleted = 0 AND ${businessScope(req).sql}
    `, businessScope(req).params);

    const r = rows[0] || {};
    const total = Number(r.total || 0);
    const converted = Number(r.converted || 0);
    // Spam ko conversion rate se bahar rakhte hain — wo kabhi lead banni hi
    // nahi thi, is liye usay denominator me ginna rate ko jhoota kam dikhata.
    const spam = Number(r.spam || 0);
    const considered = total - spam;

    return res.json({
      success: true,
      data: {
        total,
        new: Number(r.new_count || 0),
        reviewed: Number(r.reviewed || 0),
        converted,
        spam,
        today: Number(r.today || 0),
        created_by_week: [1, 2, 3, 4, 5].map((week) => Number(r[`created_week_${week}`] || 0)),
        conversion_rate:
          considered > 0 ? Math.round((converted / considered) * 100) : 0,
      },
    });
  } catch (error) {
    console.error("❌ Error fetching online query stats:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to fetch stats." });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ADMIN — GET /api/v1/admin/online-queries/:id
// ─────────────────────────────────────────────────────────────────────────────
export async function getOnlineQueryById(req, res) {
  try {
    const [rows] = await rawDb.query(
      `SELECT q.*, ru.name AS reviewed_by_name, cu.name AS converted_by_name
         FROM online_queries q
         LEFT JOIN users ru ON q.reviewed_by  = ru.id
         LEFT JOIN users cu ON q.converted_by = cu.id
        WHERE q.id = ? AND q.is_deleted = 0 AND (${businessScope(req, "q").sql})
        LIMIT 1`,
      [req.params.id, ...businessScope(req, "q").params]
    );

    const rawQuery = rows?.[0];
    if (!rawQuery) {
      return res
        .status(404)
        .json({ success: false, message: "Online query not found." });
    }
    const query = normalizeOnlineQuery(rawQuery);

    const match = await findMatchingLead(query.email, query.phone, query.business_id);
    const [notes] = await rawDb.query(
      `SELECT n.id, n.note, n.created_by, n.created_at, u.name AS created_by_name
         FROM online_query_notes n
         LEFT JOIN users u ON u.id = n.created_by
        WHERE n.online_query_id = ? AND n.business_id = ?
        ORDER BY n.created_at ASC, n.id ASC`,
      [query.id, query.business_id]
    );

    return res.json({
      success: true,
      data: {
        ...query,
        notes: notes || [],
        existing_lead: match
          ? {
              id: match.lead.id,
              name: match.lead.name,
              status: match.lead.status,
              matched_on: match.field,
            }
          : null,
      },
    });
  } catch (error) {
    console.error("❌ Error fetching online query:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to fetch online query." });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ADMIN — PUT /api/v1/admin/online-queries/:id/status
// 'converted' is route se set nahi ho sakta — wo sirf convert endpoint karta hai.
// ─────────────────────────────────────────────────────────────────────────────
export async function updateOnlineQueryStatus(req, res) {
  try {
    const { status } = req.body || {};
    const allowed = ["new", "reviewed", "spam"];

    if (!allowed.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Status must be one of: ${allowed.join(", ")}.`,
      });
    }

    const query = await OnlineQuery.findOne({ where: businessScopedWhere(req, req.params.id) });
    if (!query) {
      return res
        .status(404)
        .json({ success: false, message: "Online query not found." });
    }

    if (query.status === "converted") {
      return res.status(409).json({
        success: false,
        message:
          "This query has already been converted to a lead and cannot be changed.",
        converted_lead_id: query.converted_lead_id,
      });
    }

    await rawDb.query(
      `UPDATE online_queries
          SET status = ?, reviewed_by = ?, reviewed_at = NOW()
        WHERE id = ? AND business_id = ?`,
      [status, req.user.id, query.id, query.business_id]
    );

    return res.json({
      success: true,
      message: `Query marked as ${status}.`,
      data: { id: query.id, status },
    });
  } catch (error) {
    console.error("❌ Error updating online query status:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to update status." });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ADMIN — PUT /api/v1/admin/online-queries/:id/note
// ─────────────────────────────────────────────────────────────────────────────
export async function addOnlineQueryNote(req, res) {
  try {
    const note = String(req.body?.note || "").trim();
    if (!note) {
      return res.status(400).json({ success: false, message: "Enter a note before saving." });
    }
    if (note.length > 5000) {
      return res.status(400).json({ success: false, message: "Notes must be 5,000 characters or fewer." });
    }

    const query = await OnlineQuery.findOne({ where: businessScopedWhere(req, req.params.id) });
    if (!query) {
      return res
        .status(404)
        .json({ success: false, message: "Online query not found." });
    }

    const [result] = await rawDb.query(
      `INSERT INTO online_query_notes (business_id, online_query_id, note, created_by)
       VALUES (?, ?, ?, ?)`,
      [query.business_id, query.id, note, req.user.id]
    );

    const [savedRows] = await rawDb.query(
      `SELECT n.id, n.note, n.created_by, n.created_at, u.name AS created_by_name
         FROM online_query_notes n
         LEFT JOIN users u ON u.id = n.created_by
        WHERE n.id = ? AND n.business_id = ?
        LIMIT 1`,
      [result.insertId, query.business_id]
    );
    return res.status(201).json({ success: true, message: "Note added.", data: savedRows?.[0] || null });
  } catch (error) {
    console.error("❌ Error saving online query note:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to save note." });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ADMIN — POST /api/v1/admin/online-queries/:id/convert
//
// Query → Lead. Lead hamesha `new` stage me UNASSIGNED banti hai; counsellor
// admin baad me Leads page se assign karta hai (wahan ka maujooda flow khud
// counsellor ko notify kar deta hai).
//
// body (sab optional — admin modal me data edit kar sakta hai):
//   name, email, phone, city, country, course, message,
//   english_test, english_test_score,
//   education: [{ degree, year_awarded, grades_cgpa, board_university }],
//   force: true          → duplicate lead ke bawajood nayi lead banao
//   link_to_lead_id: N   → nayi lead mat banao, is maujooda lead se jod do
// ─────────────────────────────────────────────────────────────────────────────
export async function convertQueryToLead(req, res) {
  let conn;
  try {
    const queryRecord = await OnlineQuery.findOne({ where: businessScopedWhere(req, req.params.id) });
    if (!queryRecord) {
      return res
        .status(404)
        .json({ success: false, message: "Online query not found." });
    }
    // Older Facebook rows may only have Meta's raw field_data populated. Map
    // those answers before validation, linking, and lead creation as well as
    // before rendering the table/detail views.
    const query = normalizeOnlineQuery(queryRecord);

    if (query.status === "converted") {
      return res.status(409).json({
        success: false,
        already_converted: true,
        message: "This query has already been converted to a lead.",
        converted_lead_id: query.converted_lead_id,
      });
    }

    const body = req.body || {};

    // ── Option: nayi lead banane ke bajaye maujooda lead se link kar do ──
    if (body.link_to_lead_id) {
      const existing = await Lead.findOne({ where: businessScopedWhere(req, Number(body.link_to_lead_id)) });
      if (!existing) {
        return res
          .status(404)
          .json({ success: false, message: "That lead no longer exists." });
      }

      await rawDb.query(
        `UPDATE online_queries
            SET status = 'converted', converted_lead_id = ?, converted_by = ?, converted_at = NOW()
          WHERE id = ? AND business_id = ?`,
        [existing.id, req.user.id, query.id, query.business_id]
      );

      // ── Lead ke KHAALI khane query se bhar do ──
      // Keep the lead's existing country choices, then append unique countries
      // from this query. For the remaining fields, only fill values that are
      // currently empty so linking cannot overwrite existing lead data.
      const fills = {};
      if (!String(existing.name || "").trim() && query.name) fills.name = query.name;
      if (!String(existing.email || "").trim() && query.email) fills.email = query.email;
      if (!String(existing.phone || "").trim() && query.phone) fills.phone = query.phone;
      const selectedCountries = parsePreferredCountries([
        ...parsePreferredCountries(query.preferred_countries),
        ...parsePreferredCountries(query.preferred_country),
        ...parsePreferredCountries(body.preferred_countries),
        ...parsePreferredCountries(body.country),
      ]);
      const storedCountryList = parsePreferredCountries(existing.preferred_countries);
      const existingCountries = parsePreferredCountries([
        ...storedCountryList,
        ...parsePreferredCountries(existing.preferred_country),
      ]);
      const mergedCountries = parsePreferredCountries([...existingCountries, ...selectedCountries]);
      const existingCountryText = String(existing.preferred_country || "").trim();
      const countryListsMatch = mergedCountries.length === storedCountryList.length
        && mergedCountries.every((country, index) => country.toLocaleLowerCase() === storedCountryList[index]?.toLocaleLowerCase());
      if (mergedCountries.length && (mergedCountries.join(", ") !== existingCountryText || !countryListsMatch)) {
        fills.preferred_country = mergedCountries.join(", ");
        fills.preferred_countries = JSON.stringify(mergedCountries);
      }
      if (!existing.home_address && query.city) fills.home_address = query.city;

      if (!existing.english_test_id && query.english_test && !/not\s*yet/i.test(query.english_test)) {
        const testId = await resolveConfigId("english_test_type", query.english_test);
        if (testId) {
          fills.english_test_id = testId;
          if (query.english_test_score != null)
            fills.english_test_overall_score = query.english_test_score;
        }
      }

      const filledLabels = Object.keys(fills);
      let educationAdded = false;
      const degreeYear = Number(query.degree_year);
      if (query.last_degree && Number.isInteger(degreeYear) && degreeYear >= 1950 && degreeYear <= new Date().getFullYear()) {
        const degreeId = await resolveConfigId("degree_type", String(query.last_degree).trim());
        if (degreeId) {
          const [existingEducation] = await rawDb.query(
            `SELECT le.id, le.degree_id, le.year_awarded, cv.name AS degree_name
               FROM lead_educations le
               LEFT JOIN config_values cv ON cv.id = le.degree_id
              WHERE le.lead_id = ?`,
            [existing.id],
          );
          const alreadyPresent = (existingEducation || []).some((item) =>
            (Number(item.degree_id) === Number(degreeId) || String(item.degree_name || "").trim().toLowerCase() === String(query.last_degree).trim().toLowerCase())
            && Number(item.year_awarded) === degreeYear,
          );
          if (!alreadyPresent) {
            await rawDb.query(
              `INSERT INTO lead_educations (lead_id, degree_id, year_awarded, grades_cgpa, board_university)
               VALUES (?, ?, ?, ?, ?)`,
              [existing.id, degreeId, degreeYear, query.degree_grades || null, query.degree_university || null],
            );
            educationAdded = true;
          }
        }
      }
      if (filledLabels.length > 0) {
        const setSql = filledLabels.map((k) => `${k} = ?`).join(", ");
        await rawDb.query(`UPDATE leads SET ${setSql} WHERE id = ?`, [
          ...filledLabels.map((k) => fills[k]),
          existing.id,
        ]);
      }

      // ── Query ki poori tafseel lead ki history me ──
      // Yahi wo jagah hai jahan counsellor ko nayi dilchaspi dikhti hai, chahe
      // lead ka country column purana hi rahe.
      const linkParts = [];
      if (selectedCountries.length) linkParts.push(`Countries: ${selectedCountries.join(", ")}`);
      else if (query.preferred_country) linkParts.push(`Country: ${query.preferred_country}`);
      if (query.course) linkParts.push(`Course: ${query.course}`);
      if (query.english_test)
        linkParts.push(
          `English: ${query.english_test}${
            query.english_test_score != null ? ` — ${query.english_test_score}` : ""
          }`
        );
      if (query.last_degree)
        linkParts.push(
          `Last degree: ${query.last_degree}${
            query.degree_year ? ` (${query.degree_year})` : ""
          }`
        );
      if (query.degree_grades) linkParts.push(`Grades / GPA: ${query.degree_grades}`);
      if (query.degree_university) linkParts.push(`Board / University: ${query.degree_university}`);
      if (query.city) linkParts.push(`City: ${query.city}`);
      if (query.message) linkParts.push(`Message: ${query.message}`);

      await logActivity({
        leadId: existing.id,
        actionType: "note_added",
        note:
          `Linked Online Query #${query.id} (${query.email}) — no new lead created.` +
          (linkParts.length > 0 ? ` · ${linkParts.join(" · ")}` : "") +
          (filledLabels.length > 0 || educationAdded
            ? ` · Updated lead fields: ${[...filledLabels, ...(educationAdded ? ["education"] : [])].join(", ")}.`
            : ""),
        performedBy: req.user.id,
        performedByRole: req.user.role,
        performedByName: req.user.name,
      });

      return res.json({
        success: true,
        linked: true,
        message: `Query linked to existing lead #${existing.id}.`,
        filled: filledLabels,
        lead: { id: existing.id, name: existing.name, status: existing.status },
      });
    }

    // ── Payload: body ke values query par override karte hain ──
    const merged = {
      name: body.name ?? query.name,
      email: body.email ?? query.email,
      phone: body.phone ?? query.phone,
      english_test: body.english_test ?? query.english_test,
      english_test_score: body.english_test_score ?? query.english_test_score,
      education: Array.isArray(body.education)
        ? body.education
        : query.last_degree
        ? [
            {
              degree: query.last_degree,
              year_awarded: query.degree_year,
              grades_cgpa: query.degree_grades,
              board_university: query.degree_university,
            },
          ]
        : [],
    };

    const { errors, clean } = validateQueryPayload(merged);
    if (errors.length > 0) {
      return res.status(400).json({ success: false, message: errors.join(" ") });
    }

    // ── Duplicate check ──
    if (!body.force) {
      const match = await findMatchingLead(clean.email, clean.phone, query.business_id);
      if (match) {
        return res.status(409).json({
          success: false,
          duplicate: true,
          message: `A lead with this ${match.field} already exists.`,
          existing_lead: {
            id: match.lead.id,
            name: match.lead.name,
            email: match.lead.email,
            phone: match.lead.phone,
            status: match.lead.status,
            matched_on: match.field,
          },
        });
      }
    }

    // ── Config IDs transaction se BAHAR resolve karte hain: resolveConfigId
    // khud pool par likhta hai (find-or-create), is liye usay transaction ke
    // andar bulana deadlock de sakta hai. ──
    const sourceId = await resolveConfigId("lead_source", "Website");
    const englishTestId = clean.hasEnglishTest
      ? await resolveConfigId("english_test_type", clean.englishTestName)
      : null;

    const educationRows = [];
    for (const edu of clean.educationInput) {
      educationRows.push({
        degree_id: edu.degree_id
          ? Number(edu.degree_id)
          : await resolveConfigId("degree_type", String(edu.degree).trim()),
        year_awarded: Number(edu.year_awarded),
        completion_month: edu.completion_month ? Number(edu.completion_month) : null,
        grades_cgpa: edu.grades_cgpa ? String(edu.grades_cgpa).trim() : null,
        board_university: edu.board_university
          ? String(edu.board_university).trim()
          : null,
      });
    }

    const degreeError = validateNoDuplicateDegrees(educationRows);
    if (degreeError) {
      return res.status(400).json({ success: false, message: degreeError });
    }

    const city = body.city ?? query.city;
    const queryCountries = parsePreferredCountries(query.preferred_countries);
    const bodyCountries = parsePreferredCountries(body.preferred_countries);
    const countryTextCountries = parsePreferredCountries(body.country);
    const countriesForLead = Array.isArray(body.preferred_countries)
      ? bodyCountries
      : countryTextCountries.length
      ? countryTextCountries
      : queryCountries;
    const country = countriesForLead[0] || (Array.isArray(body.preferred_countries) ? null : body.country || query.preferred_country);

    const leadData = {
      name: clean.name,
      email: clean.email,
      phone: clean.phone,
      source_id: sourceId,
      online_query_id: query.id,
      business_id: query.business_id,
      status: "new",
      counsellor_id: null, // convert par assign nahi hota — admin baad me karega
    };
    if (city && String(city).trim()) leadData.home_address = String(city).trim();
    if (country && String(country).trim())
      leadData.preferred_country = String(country).trim();
    if (countriesForLead.length) leadData.preferred_countries = JSON.stringify(countriesForLead);
    if (clean.hasEnglishTest) {
      leadData.english_test_id = englishTestId;
      leadData.english_test_overall_score = clean.englishScoreValue;
    }

    // ── Transaction: lead + educations + query status ek saath ──
    conn = await rawDb.getConnection();
    await conn.beginTransaction();

    const leadKeys = Object.keys(leadData);
    const [insertResult] = await conn.query(
      `INSERT INTO leads (${leadKeys.join(", ")}) VALUES (${leadKeys
        .map(() => "?")
        .join(", ")})`,
      Object.values(leadData)
    );
    const leadId = insertResult.insertId;

    for (const edu of educationRows) {
      await conn.query(
        `INSERT INTO lead_educations (lead_id, degree_id, year_awarded, completion_month, grades_cgpa, board_university)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          leadId,
          edu.degree_id,
          edu.year_awarded,
          edu.completion_month,
          edu.grades_cgpa,
          edu.board_university,
        ]
      );
    }

    await conn.query(
      `UPDATE online_queries
          SET status = 'converted', converted_lead_id = ?, converted_by = ?, converted_at = NOW()
        WHERE id = ? AND business_id = ?`,
      [leadId, req.user.id, query.id, query.business_id]
    );

    await conn.commit();
    conn.release();
    conn = null;

    // ── Commit ke baad: activity log (fail ho to lead phir bhi bani rahe) ──
    const course = body.course ?? query.course;
    const message = body.message ?? query.message;
    const extras = [];
    if (course && String(course).trim()) extras.push(`Course: ${String(course).trim()}`);
    if (clean.hasEnglishTest)
      extras.push(`English: ${clean.englishTestName} — ${clean.englishScoreValue}`);
    if (educationRows.length > 0 && clean.educationInput[0])
      extras.push(
        `Last degree: ${clean.educationInput[0].degree} (${clean.educationInput[0].year_awarded})`
      );
    if (message && String(message).trim())
      extras.push(`Message: ${String(message).trim()}`);

    logActivity({
      leadId,
      actionType: "lead_created",
      toValue: "new",
      note:
        `Converted from Online Query #${query.id} · Phone: ${clean.phone} · Country: ${
          leadData.preferred_country || "—"
        }` + (extras.length > 0 ? ` · ${extras.join(" · ")}` : ""),
      performedBy: req.user.id,
      performedByRole: req.user.role,
      performedByName: req.user.name,
    }).catch((err) => console.error("⚠️ Convert activity log failed:", err));


    return res.status(201).json({
      success: true,
      message: "Query converted to a lead.",
      lead: { id: leadId, name: clean.name, status: "new" },
    });
  } catch (error) {
    if (conn) {
      try {
        await conn.rollback();
      } catch (rbErr) {
        console.error("⚠️ Rollback failed:", rbErr);
      }
      conn.release();
    }
    console.error("❌ Error converting online query:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to convert this query to a lead.",
    });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ADMIN — DELETE /api/v1/admin/online-queries/:id  (soft delete)
// ─────────────────────────────────────────────────────────────────────────────
export async function deleteOnlineQuery(req, res) {
  try {
    const query = await OnlineQuery.findOne({ where: businessScopedWhere(req, req.params.id) });
    if (!query) {
      return res
        .status(404)
        .json({ success: false, message: "Online query not found." });
    }

    await rawDb.query(`UPDATE online_queries SET is_deleted = 1 WHERE id = ? AND business_id = ?`, [
      query.id,
      query.business_id,
    ]);

    return res.json({ success: true, message: "Online query deleted." });
  } catch (error) {
    console.error("❌ Error deleting online query:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to delete online query." });
  }
}

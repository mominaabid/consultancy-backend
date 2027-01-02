import crypto from "node:crypto";
import { listActiveTenants, getTenantPool } from "../config/tenantDatabase.js";
import {
  campaignError, createCampaignTransport, decryptSmtpPassword, encryptSmtpPassword,
  campaignClickToken, classifyDeliveryFailure, isValidEmail, normalizeEmail,
  buildBrandedEmailHtml, parseAudienceSentence, renderCampaignHtml, renderCampaignSubject, sanitizeCampaignHtml, scheduleTimeToUtc,
  verifyCampaignClickToken, verifyUnsubscribeToken,
} from "../services/emailCampaigns.service.js";

const db = (req) => req.tenantDB;
const businessId = (req) => Number(req.user?.businessId);
const adminOnly = (req, res, next) => ["admin", "super_admin"].includes(req.user?.role)
  ? next() : res.status(403).json({ success: false, code: "admin_required", message: "Ask your admin to connect email." });
const fail = (res, error, fallback = "Email campaign request failed.") => {
  if (String(error?.code || "").startsWith("campaign_") || ["smtp_settings_invalid", "smtp_port_invalid"].includes(error?.code)) {
    return res.status(400).json({ success: false, code: error.code, message: error.message || fallback });
  }
  const shaped = campaignError(error);
  const status = ["smtp_auth_failed", "smtp_app_password_required", "smtp_blocked", "smtp_connection_failed", "smtp_send_failed", "smtp_host_invalid", "smtp_host_private", "smtp_host_unresolved", "email_encryption_unconfigured"].includes(shaped.code) ? 400 : 500;
  return res.status(status).json({ success: false, code: shaped.code, message: shaped.message || fallback });
};

async function getConnection(pool, id) {
  const [[row]] = await pool.execute("SELECT id,business_id,sender_name,sender_email,provider,smtp_host,smtp_port,smtp_tls,daily_limit,connection_status,last_error_code,created_at,updated_at FROM business_email_connections WHERE business_id = ? LIMIT 1", [id]);
  return row || null;
}

export async function getEmailConnection(req, res) {
  try {
    const id = businessId(req);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ success: false, message: "Select a business before using campaigns." });
    return res.json({ success: true, data: await getConnection(db(req), id) });
  } catch (error) { return fail(res, error); }
}

function smtpFields(body) {
  const provider = body.provider === "gmail" ? "gmail" : body.provider === "custom" ? "custom" : null;
  const senderName = String(body.sender_name || "").trim().slice(0, 160);
  const senderEmail = normalizeEmail(body.sender_email);
  const password = String(body.app_password || "");
  const host = provider === "gmail" ? "smtp.gmail.com" : String(body.smtp_host || "").trim();
  const port = provider === "gmail" ? 465 : Number(body.smtp_port);
  const tls = provider === "gmail" ? true : body.smtp_tls !== false;
  const dailyLimit = Math.max(1, Math.min(100_000, Math.floor(Number(body.daily_limit) || 200)));
  if (!provider || !senderName || !isValidEmail(senderEmail) || !password || password.length > 512) throw Object.assign(new Error("Enter a sender name, valid email, provider, and app password."), { code: "smtp_settings_invalid" });
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Object.assign(new Error("SMTP port must be between 1 and 65535."), { code: "smtp_port_invalid" });
  return { provider, sender_name: senderName, sender_email: senderEmail, smtp_host: host, smtp_port: port, smtp_tls: tls ? 1 : 0, daily_limit: dailyLimit, password };
}

export async function testAndSaveEmailConnection(req, res) {
  try {
    const id = businessId(req);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ success: false, message: "Select a business before connecting email." });
    const fields = smtpFields(req.body || {});
    const encrypted = encryptSmtpPassword(fields.password);
    const transport = await createCampaignTransport(fields, fields.password);
    try {
      await transport.verify();
      const target = normalizeEmail(req.body.test_recipient || fields.sender_email);
      if (!isValidEmail(target)) return res.status(400).json({ success: false, message: "Enter a valid test recipient email." });
      const delivery = await transport.sendMail({ from: { name: fields.sender_name, address: fields.sender_email }, to: target, subject: "Qubix email connection test", text: "Your Qubix email connection is working." });
      const accepted = (delivery.accepted || []).map((recipient) => normalizeEmail(typeof recipient === "string" ? recipient : recipient?.address));
      if (!accepted.includes(target)) {
        throw Object.assign(new Error("The SMTP server did not accept the test email recipient."), { code: "smtp_send_failed" });
      }
    } finally { transport.close(); }
    await db(req).execute(
      `INSERT INTO business_email_connections (business_id,sender_name,sender_email,provider,smtp_host,smtp_port,smtp_tls,password_ciphertext,daily_limit,connection_status,created_by)
       VALUES (?,?,?,?,?,?,?,?,?,'connected',?)
       ON DUPLICATE KEY UPDATE sender_name=VALUES(sender_name),sender_email=VALUES(sender_email),provider=VALUES(provider),smtp_host=VALUES(smtp_host),smtp_port=VALUES(smtp_port),smtp_tls=VALUES(smtp_tls),password_ciphertext=VALUES(password_ciphertext),daily_limit=VALUES(daily_limit),connection_status='connected',last_error_code=NULL,created_by=VALUES(created_by)`,
      [id, fields.sender_name, fields.sender_email, fields.provider, fields.smtp_host, fields.smtp_port, fields.smtp_tls, encrypted, fields.daily_limit, req.user.id],
    );
    return res.json({ success: true, message: `Test email accepted by the SMTP server for ${normalizeEmail(req.body.test_recipient || fields.sender_email)}. Check that mailbox's inbox and spam folder. Email connection saved.`, data: await getConnection(db(req), id) });
  } catch (error) { return fail(res, error); }
}

export async function disconnectEmail(req, res) {
  try {
    const id = businessId(req);
    await db(req).execute("DELETE FROM business_email_connections WHERE business_id = ?", [id]);
    await db(req).execute("UPDATE email_campaigns SET status='paused',last_error_code='email_disconnected' WHERE business_id=? AND status IN ('scheduled','sending')", [id]);
    return res.json({ success: true, message: "Email disconnected. Active campaigns were paused." });
  } catch (error) { return fail(res, error); }
}

const FILTER_KEYS = new Set(["source", "status", "country", "city", "course", "degree", "english_test"]);
function cleanFilters(input = {}) {
  const result = {};
  for (const key of FILTER_KEYS) if (Array.isArray(input[key])) result[key] = [...new Set(input[key].map((v) => String(v).trim()).filter(Boolean).slice(0, 100))];
  if (input.score_min !== undefined && Number.isFinite(Number(input.score_min)) && Number(input.score_min) > 0) result.score_min = Number(input.score_min);
  if (input.date_from && /^\d{4}-\d\d-\d\d$/.test(input.date_from)) result.date_from = input.date_from;
  if (input.date_to && /^\d{4}-\d\d-\d\d$/.test(input.date_to)) result.date_to = input.date_to;
  if (Array.isArray(input.excluded_emails)) result.excluded_emails = [...new Set(input.excluded_emails.map(normalizeEmail).filter(isValidEmail).slice(0, 20_000))];
  if (typeof input.sentence === "string") result.sentence = input.sentence.slice(0, 2_000);
  return result;
}

function mergeSentenceFilters(manualFilters, sentenceFilters) {
  const merged = { ...manualFilters };
  for (const key of FILTER_KEYS) {
    if (sentenceFilters[key]?.length) merged[key] = [...new Set([...(manualFilters[key] || []), ...sentenceFilters[key]])];
  }
  if (sentenceFilters.score_min != null) merged.score_min = Math.max(Number(manualFilters.score_min) || 0, Number(sentenceFilters.score_min));
  return merged;
}

async function audienceRows(pool, id) {
  const [leads] = await pool.execute(
    `SELECT l.id, 'lead' AS source_type, l.name, l.email, l.status, l.preferred_country AS country, l.preferred_countries AS countries,
            NULL AS city, app.course_name AS course, l.english_test_overall_score AS score,
            et.name AS english_test, src.name AS source, edu.degree_name AS degree,
            l.created_at
       FROM leads l
       LEFT JOIN config_values et ON et.id=l.english_test_id
       LEFT JOIN config_values src ON src.id=l.source_id
       LEFT JOIN (SELECT le.lead_id, SUBSTRING_INDEX(GROUP_CONCAT(cv.name ORDER BY le.year_awarded DESC,le.id DESC),',',1) AS degree_name FROM lead_educations le LEFT JOIN config_values cv ON cv.id=le.degree_id GROUP BY le.lead_id) edu ON edu.lead_id=l.id
       LEFT JOIN (SELECT a.lead_id, SUBSTRING_INDEX(GROUP_CONCAT(cv.name ORDER BY a.created_at DESC,a.id DESC),',',1) AS course_name FROM applications a LEFT JOIN config_values cv ON cv.id=a.course_id WHERE a.business_id=? AND a.is_deleted=0 GROUP BY a.lead_id) app ON app.lead_id=l.id
      WHERE l.business_id=? AND l.is_deleted=0 AND l.email IS NOT NULL AND TRIM(l.email)<>''`, [id,id]);
  const [queries] = await pool.execute(
    `SELECT q.id, 'online_query' AS source_type, q.name, q.email, q.status, q.preferred_country AS country, q.preferred_countries AS countries,
            q.city, q.course, q.english_test_score AS score, q.english_test, q.source,
            q.last_degree AS degree, q.created_at
       FROM online_queries q
      WHERE q.business_id=? AND q.is_deleted=0 AND q.email IS NOT NULL AND TRIM(q.email)<>''`, [id]);
  return [...leads, ...queries].map((row) => {
    let countries = row.countries;
    if (typeof countries === "string") {
      try { countries = JSON.parse(countries); } catch { countries = countries.split(","); }
    }
    const degree = String(row.degree || "").trim();
    return {
      ...row,
      degree: degree && degree !== "?" ? degree : null,
      countries: [...new Set([row.country, ...(Array.isArray(countries) ? countries : [])].map((value) => String(value || "").trim()).filter(Boolean))],
    };
  });
}

function matchAudience(row, filters) {
  for (const key of FILTER_KEYS) {
    const candidates = key === "country" ? row.countries || [row.country] : [row[key]];
    if (filters[key]?.length && !filters[key].some((value) => candidates.some((candidate) => String(candidate || "").toLowerCase().includes(value.toLowerCase())))) return false;
  }
  if (filters.score_min != null && !(Number(row.score) >= Number(filters.score_min))) return false;
  if (filters.date_from && String(row.created_at).slice(0, 10) < filters.date_from) return false;
  if (filters.date_to && String(row.created_at).slice(0, 10) > filters.date_to) return false;
  return true;
}

async function getAudience(pool, id, filters, campaignType = "transactional", suppressionRows = null) {
  const all = await audienceRows(pool, id);
  const suppressed = suppressionRows || (await pool.execute("SELECT email,reason FROM email_suppressions WHERE business_id=?", [id]))[0];
  const blocked = new Map(suppressed.map((row) => [normalizeEmail(row.email), row.reason]));
  const deduped = new Map();
  for (const row of all) {
    const email = normalizeEmail(row.email);
    const suppression = blocked.get(email);
    if (!isValidEmail(email) || (suppression && (campaignType === "marketing" || suppression !== "unsubscribe")) || filters.excluded_emails?.includes(email) || !matchAudience(row, filters)) continue;
    if (String(row.status || "").toLowerCase() === "deleted" || Number(row.is_deleted) === 1) continue;
    const current = deduped.get(email);
    if (!current || current.created_at < row.created_at) deduped.set(email, { ...row, email });
  }
  return [...deduped.values()];
}

export async function previewCampaignAudience(req, res) {
  try {
    const id = businessId(req);
    const filters = cleanFilters(req.body?.filters);
    const all = await audienceRows(db(req), id);
    const values = Object.fromEntries([...FILTER_KEYS].map((key) => [key, [...new Set(all.flatMap((row) => (key === "country" ? row.countries || [] : [row[key]]).filter(Boolean)))].sort()]));
    const sentence = parseAudienceSentence(req.body?.sentence, values);
    const combined = mergeSentenceFilters(filters, sentence.filters);
    const campaignType = req.body?.campaign_type === "transactional" ? "transactional" : "marketing";
    const matchingFilterRows = sentence.unresolvedValue ? [] : all.filter((row) => matchAudience(row, combined));
    const [suppressedRows] = matchingFilterRows.length ? await db(req).execute("SELECT email,reason FROM email_suppressions WHERE business_id=?", [id]) : [[]];
    const rows = sentence.unresolvedValue ? [] : await getAudience(db(req), id, combined, campaignType, suppressedRows);
    const suppressionMap = new Map(suppressedRows.map((row) => [normalizeEmail(row.email), row.reason]));
    const diagnostics = {
      matching_filter_records: matchingFilterRows.length,
      invalid_email_records: matchingFilterRows.filter((row) => !isValidEmail(normalizeEmail(row.email))).length,
      suppressed_records: matchingFilterRows.filter((row) => {
        const reason = suppressionMap.get(normalizeEmail(row.email));
        return Boolean(reason && (campaignType === "marketing" || reason !== "unsubscribe"));
      }).length,
    };
    return res.json({ success: true, data: { count: rows.length, diagnostics, filters: combined, ignored_words: sentence.ignored, unresolved_sentence: sentence.unresolvedValue, options: values, recipients: rows.map(({ source_type, id: source_id, name, email, country, course, status }) => ({ source_type, source_id, name, email, country, course, status })) } });
  } catch (error) { return fail(res, error); }
}

export async function listCampaigns(req, res) {
  try {
    const [rows] = await db(req).execute(
      `SELECT c.id,c.name,c.description,c.campaign_type,c.subject,c.status,c.schedule_at,c.timezone,c.last_error_code,c.created_at,
        COUNT(DISTINCT r.recipient_key) AS audience_count,
        SUM(r.status='sent') AS sent_count,SUM(r.status='failed') AS failed_count,SUM(r.clicked_at IS NOT NULL) AS clicked_count,SUM(r.status='unsubscribed') AS unsubscribed_count,
        (SELECT COUNT(*) FROM email_campaign_attachments a WHERE a.business_id=c.business_id AND a.campaign_id=c.id) AS attachment_count
       FROM email_campaigns c LEFT JOIN email_campaign_recipients r ON r.campaign_id=c.id AND r.business_id=c.business_id
       WHERE c.business_id=? GROUP BY c.id ORDER BY c.updated_at DESC`, [businessId(req)]);
    return res.json({ success: true, data: rows });
  } catch (error) { return fail(res, error); }
}

export async function getCampaign(req, res) {
  try {
    const [[campaign]] = await db(req).execute("SELECT * FROM email_campaigns WHERE id=? AND business_id=? LIMIT 1", [req.params.id, businessId(req)]);
    if (!campaign) return res.status(404).json({ success: false, message: "Campaign not found." });
    const [recipients] = await db(req).execute("SELECT id,email,recipient_name,status,source_type,source_id,step_no,attempts,error_code,sent_at,clicked_at,unsubscribed_at FROM email_campaign_recipients WHERE campaign_id=? AND business_id=? ORDER BY id DESC LIMIT 1000", [campaign.id, businessId(req)]);
    const [attachments] = await db(req).execute("SELECT id,file_name,mime_type,file_size FROM email_campaign_attachments WHERE campaign_id=? AND business_id=? ORDER BY id", [campaign.id, businessId(req)]);
    return res.json({ success: true, data: { ...campaign, attachments, recipients } });
  } catch (error) { return fail(res, error); }
}

export async function getCampaignAttachment(req, res) {
  try {
    const [[attachment]] = await db(req).execute(
      "SELECT file_name,mime_type,file_data FROM email_campaign_attachments WHERE id=? AND campaign_id=? AND business_id=? LIMIT 1",
      [req.params.attachmentId, req.params.id, businessId(req)],
    );
    if (!attachment) return res.status(404).json({ success: false, message: "Campaign attachment not found." });
    res.setHeader("Content-Type", attachment.mime_type || "application/octet-stream");
    res.setHeader("Content-Disposition", `inline; filename="${safeAttachmentName(attachment.file_name)}"; filename*=UTF-8''${encodeURIComponent(attachment.file_name)}`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    return res.send(attachment.file_data);
  } catch (error) { return fail(res, error); }
}

function campaignPayload(body) {
  const name = String(body.name || "").trim().slice(0, 180);
  const type = ["marketing", "transactional"].includes(body.campaign_type) ? body.campaign_type : "marketing";
  const subject = String(body.subject || "").trim().slice(0, 255);
  const html = sanitizeCampaignHtml(body.html_body || "");
  const timezone = String(body.timezone || "Asia/Karachi").slice(0, 64);
  if (!name) throw Object.assign(new Error("Campaign name is required."), { code: "campaign_name_required" });
  if (body.status && !["draft", "scheduled"].includes(body.status)) throw Object.assign(new Error("Campaign drafts can only be saved as draft or scheduled."), { code: "campaign_status_invalid" });
  return { name, description: String(body.description || "").slice(0, 10_000), campaign_type: type, subject, html_body: html, text_body: String(body.text_body || "").slice(0, 200_000), fallback_values: body.fallback_values || {}, audience_filters: cleanFilters(body.audience_filters), schedule_at: scheduleTimeToUtc(body.schedule_at, timezone), timezone, followups: Array.isArray(body.followups) ? body.followups.slice(0, 5).map((f) => ({ days: Math.max(1, Math.min(365, Number(f.days) || 1)), subject: String(f.subject || subject).slice(0,255), html_body: sanitizeCampaignHtml(f.html_body || html), text_body: String(f.text_body || "") })) : [], status: body.status || "draft" };
}

const campaignColumns = ["name", "description", "campaign_type", "subject", "html_body", "text_body", "fallback_values", "audience_filters", "schedule_at", "timezone", "followups", "status"];
function campaignParams(payload) { return campaignColumns.map((key) => ["fallback_values", "audience_filters", "followups"].includes(key) ? JSON.stringify(payload[key]) : payload[key]); }

function campaignRequestBody(req) {
  if (typeof req.body?.campaign !== "string") return req.body || {};
  try { return JSON.parse(req.body.campaign); }
  catch { throw Object.assign(new Error("Campaign details could not be read."), { code: "campaign_payload_invalid" }); }
}

function safeAttachmentName(value) {
  const name = String(value || "attachment").replace(/[\\/\\u0000-\\u001f\\u007f]/g, "_").trim().slice(0, 255);
  return name || "attachment";
}

async function updateCampaignAttachments(pool, id, campaignId, files = [], removedIds = []) {
  const removals = [...new Set((Array.isArray(removedIds) ? removedIds : []).map(Number).filter((value) => Number.isSafeInteger(value) && value > 0))];
  if (!files.length && !removals.length) return [];
  if (removals.length) await pool.execute(`DELETE FROM email_campaign_attachments WHERE business_id=? AND campaign_id=? AND id IN (${removals.map(() => "?").join(",")})`, [id, campaignId, ...removals]);
  const [[existing]] = await pool.execute("SELECT COUNT(*) AS file_count,COALESCE(SUM(file_size),0) AS total_bytes FROM email_campaign_attachments WHERE business_id=? AND campaign_id=?", [id, campaignId]);
  const addedBytes = files.reduce((total, file) => total + Number(file.size || file.buffer?.length || 0), 0);
  if (Number(existing.file_count || 0) + files.length > 10) throw Object.assign(new Error("A campaign can have up to 10 attachments."), { code: "campaign_attachment_count" });
  if (Number(existing.total_bytes || 0) + addedBytes > 25 * 1024 * 1024) throw Object.assign(new Error("Campaign attachments must total 25 MB or less."), { code: "campaign_attachment_total_size" });
  for (const file of files) {
    const buffer = file.buffer;
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw Object.assign(new Error("An attachment was empty or could not be read."), { code: "campaign_attachment_invalid" });
    await pool.execute("INSERT INTO email_campaign_attachments (business_id,campaign_id,file_name,mime_type,file_size,file_data) VALUES (?,?,?,?,?,?)", [id, campaignId, safeAttachmentName(file.originalname), String(file.mimetype || "application/octet-stream").slice(0, 160), buffer.length, buffer]);
  }
  const [attachments] = await pool.execute("SELECT id,file_name,mime_type,file_size FROM email_campaign_attachments WHERE business_id=? AND campaign_id=? ORDER BY id", [id, campaignId]);
  return attachments;
}

export async function saveCampaign(req, res) {
  try {
    const body = campaignRequestBody(req);
    const payload = campaignPayload(body);
    if (payload.status === "scheduled" && (!payload.schedule_at || new Date(`${payload.schedule_at.replace(" ", "T")}Z`).getTime() <= Date.now())) return res.status(400).json({ success: false, message: "Choose a future schedule time." });
    if (payload.status === "scheduled") {
      const connection = await getConnection(db(req), businessId(req));
      if (!connection || connection.connection_status !== "connected") return res.status(409).json({ success: false, code: "email_not_connected", message: "Connect Email before scheduling a campaign." });
    }
    if (req.params.id) {
      const [result] = await db(req).execute(`UPDATE email_campaigns SET ${campaignColumns.map((key) => `${key}=?`).join(",")},updated_at=NOW() WHERE id=? AND business_id=? AND status IN ('draft','paused','failed')`, [...campaignParams(payload), req.params.id, businessId(req)]);
      if (!result.affectedRows) return res.status(409).json({ success: false, message: "Campaign not found or running. Pause it before editing." });
      const attachments = await updateCampaignAttachments(db(req), businessId(req), Number(req.params.id), req.files || [], body.removed_attachment_ids);
      return res.json({ success: true, data: { id: Number(req.params.id), ...payload, attachments } });
    }
    const [result] = await db(req).execute(`INSERT INTO email_campaigns (business_id,${campaignColumns.join(",")},created_by) VALUES (?,${campaignColumns.map(() => "?").join(",")},?)`, [businessId(req), ...campaignParams(payload), req.user.id]);
    const attachments = await updateCampaignAttachments(db(req), businessId(req), result.insertId, req.files || [], body.removed_attachment_ids);
    return res.status(201).json({ success: true, data: { id: result.insertId, ...payload, attachments } });
  } catch (error) { return fail(res, error); }
}

export async function campaignAction(req, res) {
  const pool = db(req); const id = businessId(req); const campaignId = Number(req.params.id);
  try {
    const action = req.params.action;
    const [[campaign]] = await pool.execute("SELECT * FROM email_campaigns WHERE id=? AND business_id=? LIMIT 1", [campaignId, id]);
    if (!campaign) return res.status(404).json({ success: false, message: "Campaign not found." });
    if (action === "start" && !["draft", "paused", "scheduled", "failed"].includes(campaign.status)) return res.status(409).json({ success: false, message: `Campaign cannot start while ${campaign.status}.` });
    if (action === "duplicate") {
      const [result] = await pool.execute("INSERT INTO email_campaigns (business_id,name,description,campaign_type,subject,html_body,text_body,fallback_values,audience_filters,schedule_at,timezone,followups,status,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'draft',?)", [id, `${campaign.name} copy`, campaign.description, campaign.campaign_type, campaign.subject, campaign.html_body, campaign.text_body, campaign.fallback_values, campaign.audience_filters, null, campaign.timezone, campaign.followups, req.user.id]);
      await pool.execute("INSERT INTO email_campaign_attachments (business_id,campaign_id,file_name,mime_type,file_size,file_data) SELECT business_id,?,file_name,mime_type,file_size,file_data FROM email_campaign_attachments WHERE business_id=? AND campaign_id=?", [result.insertId, id, campaignId]);
      return res.status(201).json({ success: true, data: { id: result.insertId } });
    }
    if (action === "start") {
      const connection = await getConnection(pool, id);
      if (!connection || connection.connection_status !== "connected") return res.status(409).json({ success: false, code: "email_not_connected", message: "Reconnect Email before starting this campaign." });
      if (campaign.campaign_type === "marketing" && !String(process.env.APP_PUBLIC_BASE_URL || "").trim()) return res.status(409).json({ success: false, code: "public_url_unconfigured", message: "Set APP_PUBLIC_BASE_URL before starting a marketing campaign so unsubscribe links can be included." });
      const savedFilters = typeof campaign.audience_filters === "string" ? JSON.parse(campaign.audience_filters || "{}") : campaign.audience_filters || {};
      const filters = cleanFilters(savedFilters);
      const all = await audienceRows(pool, id);
      const knownValues = Object.fromEntries([...FILTER_KEYS].map((key) => [key, [...new Set(all.flatMap((row) => (key === "country" ? row.countries || [] : [row[key]]).filter(Boolean)))].sort()]));
      const sentence = parseAudienceSentence(filters.sentence, knownValues);
      const recipients = sentence.unresolvedValue ? [] : await getAudience(pool, id, mergeSentenceFilters(filters, sentence.filters), campaign.campaign_type);
      if (!recipients.length) return res.status(400).json({ success: false, code: "empty_audience", message: "No eligible recipients match these filters. The campaign was not started." });
      await pool.execute("DELETE FROM email_campaign_recipients WHERE campaign_id=? AND business_id=? AND status IN ('pending','skipped')", [campaignId, id]);
      for (const row of recipients) {
        await pool.execute("INSERT INTO email_campaign_recipients (business_id,campaign_id,step_no,recipient_key,source_type,source_id,email,recipient_name,country,course,consent_confirmed,status) VALUES (?,?,0,?,?,?,?,?,?,?,?, 'pending') ON DUPLICATE KEY UPDATE consent_confirmed=GREATEST(consent_confirmed,VALUES(consent_confirmed))", [id, campaignId, `${row.source_type}:${row.id}`, row.source_type, row.id, row.email, row.name, row.country || null, row.course || null, 0]);
      }
      const scheduled = campaign.schedule_at && new Date(`${String(campaign.schedule_at).replace(" ", "T")}Z`).getTime() > Date.now();
      await pool.execute("UPDATE email_campaigns SET status=?,started_at=IF(?='sending',NOW(),started_at),last_error_code=NULL WHERE id=? AND business_id=? AND status IN ('draft','paused','scheduled','failed')", [scheduled ? "scheduled" : "sending", scheduled ? "scheduled" : "sending", campaignId, id]);
      return res.json({ success: true, message: scheduled ? "Campaign scheduled." : "Campaign started.", data: { audience_count: recipients.length, status: scheduled ? "scheduled" : "sending" } });
    }
    const allowed = { pause: ["scheduled", "sending"], resume: ["paused"], cancel: ["draft", "scheduled", "sending", "paused", "failed"] };
    if (!allowed[action]) return res.status(400).json({ success: false, message: "Unsupported campaign action." });
    if (!allowed[action].includes(campaign.status)) return res.status(409).json({ success: false, message: `Campaign cannot ${action} while ${campaign.status}.` });
    if (action === "resume") {
      const connection = await getConnection(pool, id);
      if (!connection || connection.connection_status !== "connected") return res.status(409).json({ success: false, code: "email_not_connected", message: "Reconnect Email before resuming this campaign." });
    }
    const status = { pause: "paused", resume: campaign.schedule_at && new Date(`${String(campaign.schedule_at).replace(" ", "T")}Z`).getTime() > Date.now() ? "scheduled" : "sending", cancel: "cancelled" }[action];
    await pool.execute("UPDATE email_campaigns SET status=? WHERE id=? AND business_id=?", [status, campaignId, id]);
    return res.json({ success: true, data: { status } });
  } catch (error) { return fail(res, error); }
}

export async function campaignReports(req, res) {
  try {
    const [rows] = await db(req).execute(`SELECT c.id,c.name,c.status,COUNT(r.id) audience_count,SUM(r.status='sent') sent,SUM(r.status='failed') failed,SUM(r.status='unknown') unknown,SUM(r.clicked_at IS NOT NULL) clicked,SUM(r.status='unsubscribed') unsubscribed FROM email_campaigns c LEFT JOIN email_campaign_recipients r ON r.campaign_id=c.id AND r.business_id=c.business_id WHERE c.business_id=? GROUP BY c.id ORDER BY c.created_at DESC`, [businessId(req)]);
    return res.json({ success: true, data: rows });
  } catch (error) { return fail(res, error); }
}

export async function listEmailTemplates(req, res) {
  try {
    const [rows] = await db(req).execute("SELECT id,name,subject,html_body,text_body,fallback_values,branding,created_at,updated_at FROM email_templates WHERE business_id=? ORDER BY updated_at DESC", [businessId(req)]);
    return res.json({ success: true, data: rows.map((row) => ({ ...row, fallback_values: parseJsonObject(row.fallback_values), branding: parseJsonObject(row.branding) })) });
  } catch (error) { return fail(res, error); }
}

function parseJsonObject(value) {
  if (!value) return {};
  if (typeof value === "object" && !Buffer.isBuffer(value)) return value;
  try { const parsed = JSON.parse(String(value)); return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}; } catch { return {}; }
}

function cleanTemplateFallback(value) {
  const input = parseJsonObject(value);
  const logo = String(input.brand_logo || "");
  return {
    name: String(input.name == null ? "there" : input.name).slice(0, 160),
    country: String(input.country || "").slice(0, 160),
    course: String(input.course || "").slice(0, 180),
    brand_name: String(input.brand_name || "").slice(0, 160),
    brand_email: isValidEmail(input.brand_email) ? normalizeEmail(input.brand_email) : "",
    brand_color: /^#[\da-f]{6}$/i.test(String(input.brand_color || "")) ? String(input.brand_color) : "#0068b5",
    brand_logo: /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z\d+/]+=*$/i.test(logo) && logo.length <= 150000 ? logo : "",
  };
}

function cleanTemplateBranding(value, fallbacks) {
  const input = parseJsonObject(value);
  const name = String(input.name || fallbacks.brand_name || "").slice(0, 160);
  const email = input.email || fallbacks.brand_email;
  const color = input.color || fallbacks.brand_color;
  const logo = String(input.logo || fallbacks.brand_logo || "");
  return {
    name,
    email: isValidEmail(email) ? normalizeEmail(email) : "",
    color: /^#[\da-f]{6}$/i.test(String(color || "")) ? String(color) : "#0068b5",
    logo: /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z\d+/]+=*$/i.test(logo) && logo.length <= 150000 ? logo : "",
  };
}

export async function saveEmailTemplate(req, res) {
  try {
    const name = String(req.body?.name || "").trim().slice(0,180);
    const subject = String(req.body?.subject || "").trim().slice(0,255);
    const html = sanitizeCampaignHtml(req.body?.html_body || "");
    const text = String(req.body?.text_body || "").slice(0,200_000);
    const fallbackValues = cleanTemplateFallback(req.body?.fallback_values);
    const branding = cleanTemplateBranding(req.body?.branding, fallbackValues);
    if (!name || !subject || !html) return res.status(400).json({ success:false,message:"Template name, subject, and content are required." });
    if (req.params.id) {
      const [result] = await db(req).execute("UPDATE email_templates SET name=?,subject=?,html_body=?,text_body=?,fallback_values=?,branding=? WHERE id=? AND business_id=?", [name,subject,html,text,JSON.stringify(fallbackValues),JSON.stringify(branding),req.params.id,businessId(req)]);
      if (!result.affectedRows) return res.status(404).json({ success:false,message:"Template not found." });
      return res.json({ success:true,data:{ id:Number(req.params.id),name,subject,html_body:html,text_body:text,fallback_values:fallbackValues,branding } });
    }
    const [result] = await db(req).execute("INSERT INTO email_templates (business_id,name,subject,html_body,text_body,fallback_values,branding,created_by) VALUES (?,?,?,?,?,?,?,?)", [businessId(req),name,subject,html,text,JSON.stringify(fallbackValues),JSON.stringify(branding),req.user.id]);
    return res.status(201).json({ success:true,data:{ id:result.insertId,name,subject,html_body:html,text_body:text,fallback_values:fallbackValues,branding } });
  } catch (error) {
    // Keep database/schema failures from being reported as SMTP failures. Template
    // persistence does not send email, and visual metadata requires the additive
    // tenant migration introduced for fallback values and branding.
    const missingTemplateSchema = ["ER_BAD_FIELD_ERROR", "ER_NO_SUCH_TABLE"].includes(String(error?.code || ""));
    return res.status(500).json({
      success: false,
      code: missingTemplateSchema ? "email_template_schema_missing" : "email_template_save_failed",
      message: missingTemplateSchema
        ? "Email template storage is missing its visual metadata columns. Apply migrations/20270102_email_template_visual_metadata.sql to this tenant database, then try again."
        : "Could not save the email template. Please try again.",
    });
  }
}

export async function deleteEmailTemplate(req, res) {
  try {
    const [result] = await db(req).execute("DELETE FROM email_templates WHERE id=? AND business_id=?", [req.params.id,businessId(req)]);
    return result.affectedRows ? res.json({success:true}) : res.status(404).json({success:false,message:"Template not found."});
  } catch (error) { return fail(res,error); }
}

export async function applyUnsubscribe(pool, id, email, token, secret) {
  if (!Number.isSafeInteger(Number(id)) || Number(id) < 1 || !isValidEmail(email) || !verifyUnsubscribeToken(secret, Number(id), email, token)) return false;
  await pool.execute("INSERT INTO email_suppressions (business_id,email,reason) VALUES (?,?,'unsubscribe') ON DUPLICATE KEY UPDATE reason='unsubscribe'", [Number(id), normalizeEmail(email)]);
  await pool.execute("UPDATE email_campaign_recipients SET status='unsubscribed',unsubscribed_at=NOW() WHERE business_id=? AND email=? AND status IN ('pending','retry')", [Number(id), normalizeEmail(email)]);
  return true;
}

export async function unsubscribe(req, res) {
  try {
    const id = Number(req.params.businessId); const email = normalizeEmail(req.query.email); const token = String(req.query.token || "");
    if (!Number.isSafeInteger(id) || id < 1 || !isValidEmail(email) || !verifyUnsubscribeToken(process.env.JWT_SECRET || "", id, email, token)) return res.status(400).send("This unsubscribe link is invalid or expired.");
    const tenant = await listActiveTenants().then((items) => items.find((item) => Number(item.id) === Number(req.query.tenant)));
    if (!tenant) return res.status(400).send("This unsubscribe link is invalid or expired.");
    const pool = await getTenantPool(tenant);
    await applyUnsubscribe(pool, id, email, token, process.env.JWT_SECRET || "");
    return res.status(200).send("You have been unsubscribed from marketing emails.");
  } catch { return res.status(500).send("We could not process your unsubscribe request. Please try again later."); }
}

export async function campaignClick(req, res) {
  try {
    const token = String(req.query.token || ""); const tenantId = Number(req.query.tenant); const id = Number(req.params.businessId); const campaignId = Number(req.query.campaign); const email = normalizeEmail(req.query.email); const target = String(req.query.url || "");
    if (!/^https?:\/\//i.test(target) || !Number.isSafeInteger(campaignId) || campaignId < 1 || !verifyCampaignClickToken(process.env.JWT_SECRET || "", id, campaignId, email, target, token)) return res.status(400).send("Invalid link.");
    const tenant = await listActiveTenants().then((items) => items.find((item) => Number(item.id) === tenantId));
    if (!tenant) return res.status(404).send("Link not found.");
    const pool = await getTenantPool(tenant);
    await pool.execute("UPDATE email_campaign_recipients SET clicked_at=COALESCE(clicked_at,NOW()) WHERE campaign_id=? AND business_id=? AND email=?", [campaignId, id, email]);
    return res.redirect(302, target);
  } catch { return res.status(500).send("Could not open this link."); }
}

async function loadSmtp(pool, id) {
  const [[row]] = await pool.execute("SELECT * FROM business_email_connections WHERE business_id=? AND connection_status='connected' LIMIT 1", [id]);
  if (!row) return null;
  return { row, password: decryptSmtpPassword(row.password_ciphertext) };
}

const CAMPAIGN_SCHEMA_TABLES = [
  "business_email_connections",
  "email_campaigns",
  "email_campaign_attachments",
  "email_templates",
  "email_campaign_recipients",
  "email_suppressions",
  "email_campaign_daily_usage",
];
let workerTimer = null; let workerRunning = false;
export async function isEmailCampaignSchemaReady(pool) {
  const [rows] = await pool.execute(
    `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (${CAMPAIGN_SCHEMA_TABLES.map(() => "?").join(",")})`,
    CAMPAIGN_SCHEMA_TABLES,
  );
  return new Set(rows.map((row) => row.TABLE_NAME)).size === CAMPAIGN_SCHEMA_TABLES.length;
}
export async function recoverInterruptedCampaignSends(pool, campaignId, id) {
  return pool.execute("UPDATE email_campaign_recipients SET status='unknown',error_code='worker_interrupted' WHERE campaign_id=? AND business_id=? AND status='sending' AND claimed_at < DATE_SUB(NOW(),INTERVAL 10 MINUTE)", [campaignId,id]);
}
async function workerTenant(tenant, pool) {
  if (!(await isEmailCampaignSchemaReady(pool))) {
    return;
  }
  const [[connected]] = await pool.execute("SELECT business_id FROM business_email_connections WHERE connection_status='connected'");
  if (!connected) return;
  const [campaigns] = await pool.execute("SELECT * FROM email_campaigns WHERE status IN ('scheduled','sending') AND (status='sending' OR schedule_at IS NULL OR schedule_at<=UTC_TIMESTAMP()) ORDER BY COALESCE(schedule_at,created_at),id LIMIT 20");
  for (const campaign of campaigns) {
    const id = Number(campaign.business_id);
    if (campaign.status === "scheduled") await pool.execute("UPDATE email_campaigns SET status='sending',started_at=COALESCE(started_at,NOW()) WHERE id=? AND business_id=? AND status='scheduled'", [campaign.id,id]);
    const connection = await loadSmtp(pool, id);
    if (!connection) { await pool.execute("UPDATE email_campaigns SET status='paused',last_error_code='email_disconnected' WHERE id=? AND business_id=?", [campaign.id,id]); continue; }
    if (campaign.campaign_type === "marketing" && !String(process.env.APP_PUBLIC_BASE_URL || "").trim()) { await pool.execute("UPDATE email_campaigns SET status='paused',last_error_code='public_url_unconfigured' WHERE id=? AND business_id=?", [campaign.id,id]); continue; }
    const [storedAttachments] = await pool.execute("SELECT file_name,mime_type,file_data FROM email_campaign_attachments WHERE business_id=? AND campaign_id=? ORDER BY id", [id,campaign.id]);
    const mailAttachments = storedAttachments.map((attachment) => ({ filename: attachment.file_name, content: attachment.file_data, contentType: attachment.mime_type, contentDisposition: "attachment" }));
    const conn = await pool.getConnection(); let claimed = [];
    try {
      await conn.beginTransaction();
      await conn.execute("INSERT IGNORE INTO email_campaign_daily_usage (business_id,usage_date,reserved_count) VALUES (?,CURDATE(),0)", [id]);
      const [[usage]] = await conn.execute("SELECT reserved_count FROM email_campaign_daily_usage WHERE business_id=? AND usage_date=CURDATE() FOR UPDATE", [id]);
      const available = Math.max(0, Number(connection.row.daily_limit) - Number(usage?.reserved_count || 0));
      // MySQL 8.0.22+ can reject integer LIMIT placeholders sent by mysql2
      // (ER_WRONG_ARGUMENTS). Interpolate only this bounded integer; IDs stay bound.
      const batchLimit = Math.min(20, Math.floor(available));
      const [rows] = batchLimit > 0 ? await conn.execute(`SELECT r.* FROM email_campaign_recipients r WHERE r.business_id=? AND r.campaign_id=? AND r.status IN ('pending','retry') AND (r.next_attempt_at IS NULL OR r.next_attempt_at<=NOW()) ORDER BY r.id LIMIT ${batchLimit} FOR UPDATE SKIP LOCKED`, [id, campaign.id]) : [[]];
      claimed = rows;
      if (rows.length) {
        await conn.execute("UPDATE email_campaign_daily_usage SET reserved_count=reserved_count+? WHERE business_id=? AND usage_date=CURDATE()", [rows.length,id]);
        await conn.execute(`UPDATE email_campaign_recipients SET status='sending',claimed_at=NOW(),attempts=attempts+1 WHERE id IN (${rows.map(() => "?").join(",")}) AND business_id=? AND campaign_id=?`, [...rows.map((row) => row.id), id, campaign.id]);
      }
      await conn.commit();
    } catch (error) { await conn.rollback(); throw error; } finally { conn.release(); }
    let transport;
    try { transport = await createCampaignTransport(connection.row, connection.password); }
    catch (error) {
      if (claimed.length) {
        await pool.execute(`UPDATE email_campaign_recipients SET status='pending',claimed_at=NULL WHERE id IN (${claimed.map(() => "?").join(",")}) AND business_id=? AND campaign_id=? AND status='sending'`, [...claimed.map((row) => row.id),id,campaign.id]);
        await pool.execute("UPDATE email_campaign_daily_usage SET reserved_count=GREATEST(0,reserved_count-?) WHERE business_id=? AND usage_date=CURDATE()", [claimed.length,id]);
      }
      await pool.execute("UPDATE business_email_connections SET connection_status='failed',last_error_code=? WHERE business_id=?", [String(error?.code || "smtp_connection_failed").slice(0,64),id]);
      await pool.execute("UPDATE email_campaigns SET status='paused',last_error_code='smtp_connection_failed' WHERE business_id=? AND status IN ('scheduled','sending')", [id]);
      continue;
    }
    try {
      for (let claimedIndex = 0; claimedIndex < claimed.length; claimedIndex += 1) {
        const recipient = claimed[claimedIndex];
        const email = normalizeEmail(recipient.email);
        const [[suppressed]] = await pool.execute("SELECT id,reason FROM email_suppressions WHERE business_id=? AND email=? LIMIT 1", [id, email]);
        const sourceTable = recipient.source_type === "lead" ? "leads" : "online_queries";
        const [[source]] = await pool.execute(`SELECT status,is_deleted FROM ${sourceTable} WHERE id=? AND business_id=? LIMIT 1`, [recipient.source_id,id]);
        const unsubscribeApplies = suppressed && (campaign.campaign_type === "marketing" || suppressed.reason !== "unsubscribe");
        if (!source || Number(source.is_deleted) === 1 || unsubscribeApplies || (recipient.step_no > 0 && String(source.status || "").toLowerCase() === "converted")) {
          await pool.execute("UPDATE email_campaign_recipients SET status=? WHERE id=? AND business_id=?", [unsubscribeApplies ? "unsubscribed" : "skipped", recipient.id,id]);
          continue;
        }
        const values = { name: recipient.recipient_name || "there", country: recipient.country || "", course: recipient.course || "" };
        const followups = typeof campaign.followups === "string" ? JSON.parse(campaign.followups || "[]") : campaign.followups || [];
        const followup = recipient.step_no > 0 ? followups[Number(recipient.step_no) - 1] : null;
        const htmlTemplate = followup?.html_body || campaign.html_body;
        const fallbackValues = parseJsonObject(campaign.fallback_values);
        const subject = renderCampaignSubject(followup?.subject || campaign.subject, values, fallbackValues);
        let html = renderCampaignHtml(htmlTemplate, values, fallbackValues);
        if (campaign.campaign_type === "marketing") {
          const token = crypto.createHmac("sha256", process.env.JWT_SECRET || "").update(`${id}:${email}`).digest("hex");
          const origin = process.env.APP_PUBLIC_BASE_URL || "";
          if (origin) {
            const base = `${origin.replace(/\/$/, "")}/api/v1/campaigns/public/${id}`;
            html = html.replace(/href=(['"])(https?:\/\/[^'"\s<>]+)\1/gi, (_match, quote, target) => {
              const signedClick = campaignClickToken(process.env.JWT_SECRET || "", id, campaign.id, email, target);
              return `href=${quote}${base}/click?tenant=${tenant.id}&campaign=${campaign.id}&email=${encodeURIComponent(email)}&token=${signedClick}&url=${encodeURIComponent(target)}${quote}`;
            });
            html += `<p style="font-size:12px"><a href="${base}/unsubscribe?tenant=${tenant.id}&amp;email=${encodeURIComponent(email)}&amp;token=${token}">Unsubscribe</a></p>`;
          }
        }
        const branded = buildBrandedEmailHtml(html, {
          name: fallbackValues.brand_name || connection.row.sender_name,
          email: fallbackValues.brand_email || connection.row.sender_email,
          color: fallbackValues.brand_color,
          logo: fallbackValues.brand_logo,
        }, { senderName: connection.row.sender_name, senderEmail: connection.row.sender_email });
        const messageAttachments = [...mailAttachments, ...branded.attachments];
        let accepted = false;
        try {
          const origin = String(process.env.APP_PUBLIC_BASE_URL || "").replace(/\/$/, "");
          await transport.sendMail({ from: { name: connection.row.sender_name, address: connection.row.sender_email }, to: email, subject, html: branded.html, text: followup?.text_body || campaign.text_body || undefined, ...(messageAttachments.length ? { attachments: messageAttachments } : {}), ...(campaign.campaign_type === "marketing" ? { headers: { "List-Unsubscribe": `<${origin}/api/v1/campaigns/public/${id}/unsubscribe?tenant=${tenant.id}&email=${encodeURIComponent(email)}&token=${crypto.createHmac("sha256", process.env.JWT_SECRET || "").update(`${id}:${email}`).digest("hex")}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } } : {}) });
          accepted = true;
        } catch (error) {
          const disposition = classifyDeliveryFailure(error);
          const attempts = Number(recipient.attempts);
          if (disposition === "retry" && attempts < 5) await pool.execute("UPDATE email_campaign_recipients SET status='retry',next_attempt_at=DATE_ADD(NOW(),INTERVAL ? SECOND),error_code=? WHERE id=? AND business_id=?", [Math.min(3600, 30 * 2 ** attempts), String(error?.code || "temporary_failure").slice(0,64), recipient.id,id]);
          else if (disposition === "unknown") await pool.execute("UPDATE email_campaign_recipients SET status='unknown',error_code=? WHERE id=? AND business_id=?", [String(error?.code || "delivery_unknown").slice(0,64), recipient.id,id]);
          else {
            if ([550, 551, 553, 554].includes(Number(error?.responseCode))) await pool.execute("INSERT INTO email_suppressions (business_id,email,reason) VALUES (?,?,'bounce') ON DUPLICATE KEY UPDATE reason='bounce'", [id,email]);
            await pool.execute("UPDATE email_campaign_recipients SET status='failed',error_code=? WHERE id=? AND business_id=?", [String(error?.code || "smtp_send_failed").slice(0,64), recipient.id,id]);
          }
          if (String(error?.code || "") === "EAUTH" || (["ECONNECTION", "ESOCKET", "ETIMEDOUT"].includes(String(error?.code || "")) && !Number(error?.responseCode))) {
            const notAttempted = claimed.slice(claimedIndex + 1);
            if (notAttempted.length) {
              await pool.execute(`UPDATE email_campaign_recipients SET status='pending',claimed_at=NULL WHERE id IN (${notAttempted.map(() => "?").join(",")}) AND business_id=? AND campaign_id=? AND status='sending'`, [...notAttempted.map((row) => row.id),id,campaign.id]);
              await pool.execute("UPDATE email_campaign_daily_usage SET reserved_count=GREATEST(0,reserved_count-?) WHERE business_id=? AND usage_date=CURDATE()", [notAttempted.length,id]);
            }
            await pool.execute("UPDATE business_email_connections SET connection_status='failed',last_error_code=? WHERE business_id=?", [String(error?.code).slice(0,64),id]);
            await pool.execute("UPDATE email_campaigns SET status='paused',last_error_code='smtp_connection_failed' WHERE business_id=? AND status IN ('scheduled','sending')", [id]);
            break;
          }
        }
        if (accepted) {
          // If this database write fails after SMTP acceptance, leave the row in sending;
          // recovery marks it unknown and never automatically resends it.
          await pool.execute("UPDATE email_campaign_recipients SET status='sent',sent_at=NOW(),error_code=NULL WHERE id=? AND business_id=?", [recipient.id,id]);
          const nextFollowup = followups[Number(recipient.step_no)];
          if (nextFollowup && Number(recipient.step_no) < 5) await pool.execute("INSERT IGNORE INTO email_campaign_recipients (business_id,campaign_id,step_no,recipient_key,source_type,source_id,email,recipient_name,country,course,consent_confirmed,status,next_attempt_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending',DATE_ADD(NOW(),INTERVAL ? DAY))", [id,campaign.id,Number(recipient.step_no)+1,recipient.recipient_key,recipient.source_type,recipient.source_id,email,recipient.recipient_name,recipient.country,recipient.course,recipient.consent_confirmed || 0,Math.min(365,Math.max(1,Number(nextFollowup.days)||1))]);
        }
      }
    } finally { transport.close(); }
    // A process restart may leave accepted-but-unconfirmed SMTP attempts. Do not auto-resend them.
    await recoverInterruptedCampaignSends(pool, campaign.id, id);
    const [[remaining]] = await pool.execute("SELECT SUM(status IN ('pending','sending','retry')) AS pending,SUM(status='sent') AS sent,SUM(status='failed') AS failed,SUM(status='unknown') AS unknown FROM email_campaign_recipients WHERE campaign_id=? AND business_id=?", [campaign.id,id]);
    if (!Number(remaining.pending)) {
      const terminalStatus = Number(remaining.sent) === 0 && Number(remaining.failed) > 0 && Number(remaining.unknown) === 0 ? "failed" : "completed";
      await pool.execute("UPDATE email_campaigns SET status=?,completed_at=NOW() WHERE id=? AND business_id=? AND status='sending'", [terminalStatus,campaign.id,id]);
    }
  }
}

export function startEmailCampaignWorker() {
  if (workerTimer) return;
  workerTimer = setInterval(async () => {
    if (workerRunning) return;
    workerRunning = true;
    try {
      for (const tenant of await listActiveTenants()) {
        try { await workerTenant(tenant, await getTenantPool(tenant)); }
        catch (error) { console.error("Email campaign worker tenant failure:", { tenantId: Number(tenant.id), code: error?.code || "campaign_worker_error" }); }
      }
    } catch (error) { console.error("Email campaign worker poll failure:", error?.code || "campaign_worker_error"); }
    finally { workerRunning = false; }
  }, 15_000);
  workerTimer.unref?.();
}

export async function sendCampaignTest(req, res) {
  try {
    const saved = await loadSmtp(db(req), businessId(req));
    if (!saved) return res.status(409).json({ success: false, code: "email_not_connected", message: "Connect Email before sending a campaign test." });
    const body = campaignRequestBody(req);
    const target = normalizeEmail(body.to || req.user.email);
    if (!isValidEmail(target)) return res.status(400).json({ success: false, message: "Enter a valid test recipient." });
    const campaign = campaignPayload({ ...body, status: "draft" });
    const attachmentBytes = (req.files || []).reduce((total, file) => total + Number(file.size || file.buffer?.length || 0), 0);
    if (attachmentBytes > 25 * 1024 * 1024) return res.status(400).json({ success: false, message: "Campaign attachments must total 25 MB or less." });
    const fallbackValues = parseJsonObject(campaign.fallback_values);
    const branded = buildBrandedEmailHtml(renderCampaignHtml(campaign.html_body, { name: req.user.name, country: "Turkey", course: "Your course" }, fallbackValues), {
      name: fallbackValues.brand_name || saved.row.sender_name,
      email: fallbackValues.brand_email || saved.row.sender_email,
      color: fallbackValues.brand_color,
      logo: fallbackValues.brand_logo,
    }, { senderName: saved.row.sender_name, senderEmail: saved.row.sender_email });
    const attachments = [...(req.files || []).map((file) => ({ filename: safeAttachmentName(file.originalname), content: file.buffer, contentType: String(file.mimetype || "application/octet-stream").slice(0, 160), contentDisposition: "attachment" })), ...branded.attachments];
    const transport = await createCampaignTransport(saved.row, saved.password);
    try { await transport.sendMail({ from: { name: saved.row.sender_name, address: saved.row.sender_email }, to: target, subject: renderCampaignSubject(campaign.subject || "Qubix campaign preview", { name: req.user.name }, fallbackValues), html: branded.html, ...(attachments.length ? { attachments } : {}) }); }
    finally { transport.close(); }
    return res.json({ success: true, message: "Test email sent." });
  } catch (error) { return fail(res, error); }
}

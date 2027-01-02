import test from "node:test";
import assert from "node:assert/strict";
import { applyUnsubscribe, campaignAction, isEmailCampaignSchemaReady, listEmailTemplates, previewCampaignAudience, recoverInterruptedCampaignSends, saveCampaign, saveEmailTemplate } from "./emailCampaigns.controller.js";
import { buildUnsubscribeToken } from "../services/emailCampaigns.service.js";

function response() {
  return { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; }, send(value) { this.body = value; return this; } };
}
function request(pool, { body = {}, params = {}, business = 42, role = "admin" } = {}) {
  return { tenantDB: pool, user: { businessId: business, role, id: 7, email: "admin@example.test" }, params, body };
}

test("audience preview applies tenant filters and deduplicates lead/query emails", async () => {
  const calls = [];
  const pool = { async execute(sql, params) {
    calls.push({ sql, params });
    if (sql.includes("'lead' AS source_type")) return [[
      { id: 1, source_type: "lead", name: "Old record", email: "SAME@example.test", status: "new", country: "Turkey", city: "Gujranwala", course: "CS", score: 6.5, english_test: "IELTS", source: "Website", degree: "Bachelor", consent: 1, created_at: "2026-01-01" },
      { id: 2, source_type: "lead", name: "Other", email: "other@example.test", status: "new", country: "Canada", city: "Lahore", course: "Math", score: 5, english_test: "IELTS", source: "Website", degree: "Bachelor", consent: null, created_at: "2026-01-02" },
    ]];
    if (sql.includes("FROM online_queries q")) return [[
      { id: 9, source_type: "online_query", name: "New record", email: "same@example.test", status: "new", country: "Turkey", city: "Gujranwala", course: "CS", score: 7, english_test: "IELTS", source: "Website Form", degree: "Bachelor", consent: 1, created_at: "2026-01-03" },
    ]];
    if (sql.includes("email_suppressions")) return [[]];
    throw new Error(`Unexpected query: ${sql}`);
  } };
  const res = response();
  await previewCampaignAudience(request(pool, { business: 42, body: { filters: { country: ["Turkey"], score_min: 6 } } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.count, 1);
  assert.equal(res.body.data.recipients[0].email, "same@example.test");
  assert.equal(res.body.data.recipients[0].name, "New record");
  assert.deepEqual(calls.map((call) => call.params?.[0]).filter((value) => value !== undefined), [42, 42, 42, 42, 42]);
});

test("unresolved audience sentence selects nobody", async () => {
  let suppressionQuery = false;
  const pool = { async execute(sql) {
    if (sql.includes("'lead' AS source_type")) return [[{ id: 1, email: "a@example.test", country: "Turkey", city: "Lahore" }]];
    if (sql.includes("FROM online_queries q")) return [[]];
    if (sql.includes("email_suppressions")) { suppressionQuery = true; return [[]]; }
    throw new Error("Unexpected query");
  } };
  const res = response();
  await previewCampaignAudience(request(pool, { body: { sentence: "new leads from Nowhere" } }), res);
  assert.equal(res.body.data.count, 0);
  assert.equal(res.body.data.unresolved_sentence, true);
  assert.equal(suppressionQuery, false);
});

test("marketing audience eligibility does not depend on stored consent", async () => {
  const pool = { async execute(sql) {
    if (sql.includes("'lead' AS source_type")) return [[
      { id: 1, source_type: "lead", name: "Opted out", email: "no@example.test", status: "new", consent: 0, created_at: "2026-01-01" },
      { id: 2, source_type: "lead", name: "Subscribed", email: "yes@example.test", status: "new", consent: 1, created_at: "2026-01-02" },
      { id: 3, source_type: "lead", name: "Unknown", email: "unknown@example.test", status: "new", consent: null, created_at: "2026-01-03" },
    ]];
    if (sql.includes("FROM online_queries q")) return [[]];
    if (sql.includes("email_suppressions")) return [[]];
    throw new Error("Unexpected query");
  } };
  const marketing = response();
  await previewCampaignAudience(request(pool, { body: { campaign_type: "marketing" } }), marketing);
  const transactional = response();
  await previewCampaignAudience(request(pool, { body: { campaign_type: "transactional" } }), transactional);
  assert.deepEqual(marketing.body.data.recipients.map((row) => row.email), ["no@example.test", "yes@example.test", "unknown@example.test"]);
  assert.equal(transactional.body.data.count, 3);
});

test("country audience filters match any preferred country, not only the primary country", async () => {
  const pool = { async execute(sql) {
    if (sql.includes("'lead' AS source_type")) return [[{ id: 1, source_type: "lead", name: "Multi country", email: "multi@example.test", status: "new", country: "Turkey", countries: '["Turkey","Australia"]', consent: 1, created_at: "2026-01-01" }]];
    if (sql.includes("FROM online_queries q")) return [[]];
    if (sql.includes("email_suppressions")) return [[]];
    throw new Error("Unexpected query");
  } };
  const res = response();
  await previewCampaignAudience(request(pool, { body: { filters: { country: ["Australia"] }, campaign_type: "transactional" } }), res);
  assert.deepEqual(res.body.data.recipients.map((row) => row.email), ["multi@example.test"]);
  assert.deepEqual(res.body.data.options.country, ["Australia", "Turkey"]);
});

test("starting a campaign without an email account is rejected by the API", async () => {
  const calls = [];
  const pool = { async execute(sql, params) {
    calls.push(sql);
    if (sql.includes("SELECT * FROM email_campaigns")) return [[{ id: 9, business_id: 42, campaign_type: "marketing", status: "draft" }]];
    if (sql.includes("business_email_connections")) return [[]];
    throw new Error("Audience should not be queried without email setup");
  } };
  const res = response();
  await campaignAction(request(pool, { params: { id: "9", action: "start" } }), res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, "email_not_connected");
  assert.equal(calls.length, 2);
});

test("scheduled campaigns require a future time and connected sending account", async () => {
  const statements = [];
  const pool = { async execute(sql, params) {
    statements.push({ sql, params });
    if (sql.includes("business_email_connections")) return [[{ connection_status: "connected" }]];
    if (sql.startsWith("INSERT INTO email_campaigns")) return [{ insertId: 31 }];
    throw new Error(`Unexpected query: ${sql}`);
  } };
  const res = response();
  await saveCampaign(request(pool, { body: { name: "Scheduled", subject: "Hello", html_body: "<p>Hi</p>", schedule_at: "2099-04-01T12:00:00Z", status: "scheduled" } }), res);
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.data.status, "scheduled");
  assert.equal(statements[0].params[0], 42);
});

test("campaign attachments are stored with business and campaign scope", async () => {
  const statements = [];
  const pool = { async execute(sql, params) {
    statements.push({ sql, params });
    if (sql.startsWith("INSERT INTO email_campaigns")) return [{ insertId: 51 }];
    if (sql.includes("SELECT COUNT(*) AS file_count")) return [[{ file_count: 0, total_bytes: 0 }]];
    if (sql.startsWith("INSERT INTO email_campaign_attachments")) return [{ insertId: 8 }];
    if (sql.startsWith("SELECT id,file_name,mime_type,file_size FROM email_campaign_attachments")) return [[{ id: 8, file_name: "photo.png", mime_type: "image/png", file_size: 3 }]];
    throw new Error(`Unexpected query: ${sql}`);
  } };
  const res = response();
  const file = { originalname: "photo.png", mimetype: "image/png", size: 3, buffer: Buffer.from("png") };
  await saveCampaign({ ...request(pool, { body: { campaign: JSON.stringify({ name: "With file", subject: "Hello", html_body: "<p>Hi</p>" }) } }), files: [file] }, res);
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.data.attachments[0].file_name, "photo.png");
  const insert = statements.find((row) => row.sql.startsWith("INSERT INTO email_campaign_attachments"));
  assert.deepEqual(insert.params.slice(0, 2), [42, 51]);
  assert.deepEqual(insert.params[5], Buffer.from("png"));
});

test("starting a saved campaign reapplies its audience sentence against tenant values", async () => {
  const inserts = [];
  const pool = { async execute(sql, params = []) {
    if (sql.includes("SELECT * FROM email_campaigns")) return [[{ id: 9, business_id: 42, campaign_type: "transactional", status: "draft", audience_filters: JSON.stringify({ sentence: "new leads from Gujranwala" }) }]];
    if (sql.includes("business_email_connections")) return [[{ connection_status: "connected" }]];
    if (sql.includes("'lead' AS source_type")) return [[{ id: 1, source_type: "lead", name: "Lead", email: "lead@example.test", status: "new", city: null, country: null, countries: [], consent: null, created_at: "2027-01-01" }]];
    if (sql.includes("FROM online_queries q")) return [[{ id: 2, source_type: "online_query", name: "Query", email: "query@example.test", status: "new", city: "Gujranwala", country: null, countries: [], consent: null, created_at: "2027-01-01" }]];
    if (sql.includes("email_suppressions")) return [[]];
    if (sql.includes("INSERT INTO email_campaign_recipients")) { inserts.push(params); return [{ affectedRows: 1 }]; }
    if (sql.includes("DELETE FROM email_campaign_recipients") || sql.includes("UPDATE email_campaigns")) return [{ affectedRows: 1 }];
    throw new Error(`Unexpected query: ${sql}`);
  } };
  const res = response();
  await campaignAction(request(pool, { params: { id: "9", action: "start" } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.audience_count, 1);
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0][2], "online_query:2");
});

test("marketing campaign starts with false or unknown consent and no confirmation flag", async () => {
  const priorBaseUrl = process.env.APP_PUBLIC_BASE_URL;
  process.env.APP_PUBLIC_BASE_URL = "https://app.example.test";
  const inserts = [];
  const pool = { async execute(sql, params = []) {
    if (sql.includes("SELECT * FROM email_campaigns")) return [[{ id: 12, business_id: 42, campaign_type: "marketing", status: "draft", audience_filters: "{}" }]];
    if (sql.includes("business_email_connections")) return [[{ connection_status: "connected" }]];
    if (sql.includes("'lead' AS source_type")) return [[
      { id: 1, source_type: "lead", name: "False consent", email: "false@example.test", status: "new", consent: 0, created_at: "2027-01-01" },
      { id: 2, source_type: "lead", name: "Unknown consent", email: "unknown@example.test", status: "new", consent: null, created_at: "2027-01-01" },
    ]];
    if (sql.includes("FROM online_queries q")) return [[]];
    if (sql.includes("email_suppressions")) return [[]];
    if (sql.includes("INSERT INTO email_campaign_recipients")) { inserts.push(params); return [{ affectedRows: 1 }]; }
    if (sql.includes("DELETE FROM email_campaign_recipients") || sql.includes("UPDATE email_campaigns")) return [{ affectedRows: 1 }];
    throw new Error(`Unexpected query: ${sql}`);
  } };
  try {
    const res = response();
    await campaignAction(request(pool, { params: { id: "12", action: "start" } }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.audience_count, 2);
    assert.equal(inserts.length, 2);
    assert.deepEqual(inserts.map((row) => row[9]), [0, 0]);
  } finally {
    if (priorBaseUrl === undefined) delete process.env.APP_PUBLIC_BASE_URL;
    else process.env.APP_PUBLIC_BASE_URL = priorBaseUrl;
  }
});

test("worker restart recovery marks stale in-flight sends unknown without resending", async () => {
  let statement = ""; let args;
  const pool = { async execute(sql, params) { statement = sql; args = params; return [{ affectedRows: 1 }]; } };
  await recoverInterruptedCampaignSends(pool, 8, 42);
  assert.match(statement, /status='unknown'/);
  assert.match(statement, /status='sending'/);
  assert.match(statement, /INTERVAL 10 MINUTE/);
  assert.deepEqual(args, [8, 42]);
});

test("campaign worker schema check skips databases before migration", async () => {
  const pool = { execute: async () => [[{ TABLE_NAME: "business_email_connections" }]] };
  assert.equal(await isEmailCampaignSchemaReady(pool), false);
});

test("campaign worker schema check accepts databases with all campaign tables", async () => {
  const tables = ["business_email_connections", "email_campaigns", "email_campaign_attachments", "email_templates", "email_campaign_recipients", "email_suppressions", "email_campaign_daily_usage"];
  let query;
  let params;
  const pool = { execute: async (sql, values) => { query = sql; params = values; return [tables.map((TABLE_NAME) => ({ TABLE_NAME }))]; } };
  assert.equal(await isEmailCampaignSchemaReady(pool), true);
  assert.equal((query.match(/\?/g) || []).length, tables.length);
  assert.deepEqual(params, tables);
});

test("signed unsubscribe writes a tenant-and-business scoped suppression and marks queued mail", async () => {
  const calls = [];
  const pool = { async execute(sql, params) { calls.push({ sql, params }); return [{ affectedRows: 1 }]; } };
  const token = buildUnsubscribeToken("synthetic-secret", 42, "Person@example.test");
  assert.equal(await applyUnsubscribe(pool, 42, "Person@example.test", token, "synthetic-secret"), true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].params, [42, "person@example.test"]);
  assert.match(calls[1].sql, /business_id=\? AND email=\?/);
  assert.equal(await applyUnsubscribe(pool, 43, "Person@example.test", token, "synthetic-secret"), false);
  assert.equal(calls.length, 2);
});

test("email templates save visual fallbacks and branding within the active business", async () => {
  const calls = [];
  const pool = { async execute(sql, params) { calls.push({ sql, params }); return [{ insertId: 19, affectedRows: 1 }]; } };
  const res = response();
  await saveEmailTemplate(request(pool, { business: 81, body: {
    name: "Welcome", subject: "Hello {{name}}", html_body: '<p><span data-personal-detail="name" data-fallback="there">{{name}}</span></p>',
    fallback_values: { name: "there", brand_name: "Educatia", brand_email: "contact@example.test", brand_color: "#123456" },
    branding: { color: "#123456" },
  } }), res);
  assert.equal(res.statusCode, 201);
  assert.match(calls[0].sql, /INSERT INTO email_templates/);
  assert.equal(calls[0].params[0], 81);
  assert.deepEqual(JSON.parse(calls[0].params[5]).name, "there");
  assert.equal(JSON.parse(calls[0].params[6]).name, "Educatia");
  assert.equal(res.body.data.branding.color, "#123456");
});

test("email template list decodes metadata while keeping the business predicate", async () => {
  let query;
  let params;
  const pool = { async execute(sql, values) { query = sql; params = values; return [[{ id: 2, fallback_values: '{"name":"there"}', branding: '{"color":"#123456"}' }]]; } };
  const res = response();
  await listEmailTemplates(request(pool, { business: 81 }), res);
  assert.match(query, /WHERE business_id=\?/);
  assert.deepEqual(params, [81]);
  assert.deepEqual(res.body.data[0].fallback_values, { name: "there" });
  assert.deepEqual(res.body.data[0].branding, { color: "#123456" });
});

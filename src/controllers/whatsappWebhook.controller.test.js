import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  extractIncomingWhatsAppMessages,
  receiveWhatsAppWebhook,
  saveIncomingMessage,
  verifyWhatsAppWebhook,
} from "./whatsappWebhook.controller.js";
import { verifyMetaWebhookSignature } from "../services/metaLeadAds.service.js";

const previousSecret = process.env.META_APP_SECRET;
const previousPhoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
const previousWabaId = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
const previousVerifyToken = process.env.WHATSAPP_VERIFY_TOKEN;
process.env.META_APP_SECRET = "synthetic-meta-app-secret-for-tests";
process.env.WHATSAPP_PHONE_NUMBER_ID = "synthetic-phone-id";
process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = "synthetic-waba";
process.env.WHATSAPP_VERIFY_TOKEN = "synthetic-verify-token";

function signed(rawBody) {
  return `sha256=${createHmac("sha256", process.env.META_APP_SECRET).update(rawBody).digest("hex")}`;
}

function responseStub() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    sendStatus(code) { this.statusCode = code; return this; },
    type() { return this; },
    send(body) { this.body = body; return this; },
  };
}

function requestStub(rawBody, signature, body) {
  return {
    rawBody,
    body,
    get(name) { return name.toLowerCase() === "x-hub-signature-256" ? signature : undefined; },
  };
}

test("Meta WhatsApp GET verification accepts only the configured synthetic token", () => {
  const good = responseStub();
  verifyWhatsAppWebhook({ query: { "hub.mode": "subscribe", "hub.verify_token": "synthetic-verify-token", "hub.challenge": "challenge-123" } }, good);
  assert.equal(good.statusCode, 200);
  assert.equal(good.body, "challenge-123");

  const bad = responseStub();
  verifyWhatsAppWebhook({ query: { "hub.mode": "subscribe", "hub.verify_token": "wrong", "hub.challenge": "challenge-123" } }, bad);
  assert.equal(bad.statusCode, 403);
});

test("Meta WhatsApp signature accepts a synthetic signed sample and rejects a bad signature", async () => {
  const rawBody = Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [] }));
  assert.equal(verifyMetaWebhookSignature(rawBody, signed(rawBody)), true);
  assert.equal(verifyMetaWebhookSignature(rawBody, "sha256=" + "0".repeat(64)), false);

  const response = responseStub();
  await receiveWhatsAppWebhook(requestStub(rawBody, "bad-signature", {}), response);
  assert.equal(response.statusCode, 401);
});

test("signed status-only Meta event is ignored and acknowledged", async () => {
  const body = {
    object: "whatsapp_business_account",
    entry: [{ id: "synthetic-waba", changes: [{ field: "messages", value: { statuses: [{ id: "synthetic-status" }] } }] }],
  };
  const rawBody = Buffer.from(JSON.stringify(body));
  const response = responseStub();
  await receiveWhatsAppWebhook(requestStub(rawBody, signed(rawBody), body), response);
  assert.equal(response.statusCode, 200);
});

test("signed synthetic messages event maps only the configured Meta WhatsApp account", () => {
  const body = {
    object: "whatsapp_business_account",
    entry: [{ id: "synthetic-waba", changes: [{
      field: "messages",
      value: {
        metadata: { phone_number_id: "synthetic-phone-id" },
        contacts: [{ wa_id: "15550001111", profile: { name: "Synthetic User" } }],
        messages: [{ id: "synthetic-message-002", from: "15550001111", type: "text", text: { body: "Synthetic signed sample" } }],
      },
    }] }],
  };
  const rawBody = Buffer.from(JSON.stringify(body));
  assert.equal(verifyMetaWebhookSignature(rawBody, signed(rawBody)), true);
  const result = extractIncomingWhatsAppMessages(body);
  assert.equal(result.matchingMessagesEvent, true);
  assert.equal(result.incoming.length, 1);
  assert.deepEqual(result.incoming[0], {
    message: body.entry[0].changes[0].value.messages[0],
    phone: "+15550001111",
    name: "Synthetic User",
    text: "Synthetic signed sample",
  });
  assert.equal(extractIncomingWhatsAppMessages(body, "different-phone-id").incoming.length, 0);
});

function fakePool({ duplicate = false, existingQuery = false } = {}) {
  const calls = [];
  const connection = {
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    async execute(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes("INSERT IGNORE INTO whatsapp_inbound_messages")) return [{ affectedRows: duplicate ? 0 : 1 }];
      if (sql.includes("SELECT query_id FROM whatsapp_sender_queries")) return [[{ query_id: existingQuery ? 91 : null }]];
      if (sql.includes("SELECT id,is_deleted FROM online_queries")) return [[{ id: 91, is_deleted: 0 }]];
      if (sql.includes("INSERT INTO online_queries")) return [{ insertId: 92 }];
      return [{ affectedRows: 1 }];
    },
  };
  return { calls, getConnection: async () => connection };
}

const sampleMessage = {
  id: "synthetic-message-001",
  from: "15550001111",
  timestamp: "1798123456",
  type: "text",
  text: { body: "Synthetic WhatsApp test" },
};

test("WhatsApp duplicate message ID is ignored without creating or appending a query", async () => {
  const pool = fakePool({ duplicate: true, existingQuery: true });
  const result = await saveIncomingMessage(pool, 1, "synthetic-phone-id", "+15550001111", "Synthetic User", sampleMessage, "Synthetic WhatsApp test");
  assert.equal(result, "duplicate");
  assert.equal(pool.calls.length, 1);
});

test("new WhatsApp message appends to the sender query and stores UTC event time", async () => {
  const pool = fakePool({ existingQuery: true });
  const result = await saveIncomingMessage(pool, 1, "synthetic-phone-id", "+15550001111", "Synthetic User", sampleMessage, "Synthetic WhatsApp test");
  assert.equal(result, "appended");
  const insert = pool.calls.find(({ sql }) => sql.includes("INSERT IGNORE INTO whatsapp_inbound_messages"));
  assert.equal(insert.params[5], new Date(Number(sampleMessage.timestamp) * 1000).toISOString().slice(0, 19).replace("T", " "));
  assert.ok(pool.calls.some(({ sql }) => sql.includes("UPDATE online_queries")));
});

test("first WhatsApp message creates one query", async () => {
  const pool = fakePool();
  const result = await saveIncomingMessage(pool, 1, "synthetic-phone-id", "+15550001111", "Synthetic User", sampleMessage, "Synthetic WhatsApp test");
  assert.equal(result, "saved");
  assert.equal(pool.calls.filter(({ sql }) => sql.includes("INSERT INTO online_queries")).length, 1);
});

test.after(() => {
  if (previousSecret === undefined) delete process.env.META_APP_SECRET;
  else process.env.META_APP_SECRET = previousSecret;
  if (previousPhoneNumberId === undefined) delete process.env.WHATSAPP_PHONE_NUMBER_ID;
  else process.env.WHATSAPP_PHONE_NUMBER_ID = previousPhoneNumberId;
  if (previousWabaId === undefined) delete process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
  else process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = previousWabaId;
  if (previousVerifyToken === undefined) delete process.env.WHATSAPP_VERIFY_TOKEN;
  else process.env.WHATSAPP_VERIFY_TOKEN = previousVerifyToken;
});

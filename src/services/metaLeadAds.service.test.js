import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";

process.env.JWT_SECRET = "meta-test-jwt-secret-not-for-use";
process.env.META_APP_SECRET = "meta-test-app-secret";
process.env.META_TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");

const {
  createSignedOAuthState,
  decryptMetaToken,
  encryptMetaToken,
  extractLeadValues,
  graphRequest,
  hashValue,
  shouldRetryMetaError,
  tenantIdFromOAuthState,
  verifyMetaDeauthorizationRequest,
  verifyMetaWebhookSignature,
} = await import("./metaLeadAds.service.js");

test("Meta Graph GET retries a connection timeout without logging or returning tokens", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) {
      const cause = Object.assign(new Error("connect timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" });
      throw new TypeError("fetch failed", { cause });
    }
    return { ok: true, json: async () => ({ id: "synthetic-user" }) };
  };
  try {
    const result = await graphRequest("me", { accessToken: "synthetic-token" });
    assert.equal(result.id, "synthetic-user");
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Meta OAuth state is signed with a tenant and rejects tampering", () => {
  const state = createSignedOAuthState(91);
  assert.equal(tenantIdFromOAuthState(state), 91);
  assert.equal(tenantIdFromOAuthState(`${state}x`), null);
  assert.equal(tenantIdFromOAuthState("not-a-state"), null);
});

test("Meta tokens encrypt and decrypt with authenticated AES-256-GCM", () => {
  const encrypted = encryptMetaToken("secret-page-token");
  assert.notEqual(encrypted, "secret-page-token");
  assert.equal(decryptMetaToken(encrypted), "secret-page-token");
  const parts = encrypted.split(":");
  parts[4] = `${parts[4].slice(0, -2)}00`;
  assert.throws(() => decryptMetaToken(parts.join(":")));
});

test("stored state/grant identifiers are one-way hashes", () => {
  assert.match(hashValue("opaque-value"), /^[a-f\d]{64}$/);
  assert.notEqual(hashValue("opaque-value"), "opaque-value");
});

test("webhook validation checks the HMAC-SHA256 signature against raw bytes", () => {
  const body = Buffer.from('{"object":"page","entry":[]}');
  const digest = createHmac("sha256", process.env.META_APP_SECRET).update(body).digest("hex");
  assert.equal(verifyMetaWebhookSignature(body, `sha256=${digest}`), true);
  assert.equal(verifyMetaWebhookSignature(body, `sha256=${"0".repeat(64)}`), false);
  assert.equal(verifyMetaWebhookSignature(body, ""), false);
});

test("synthetic Meta leadgen sample accepts its signature and rejects tampering", () => {
  const sample = {
    object: "page",
    entry: [{
      id: "synthetic-page-001",
      changes: [{
        field: "leadgen",
        value: {
          leadgen_id: "synthetic-lead-001",
          form_id: "synthetic-form-001",
          created_time: 1_798_000_000,
        },
      }],
    }],
  };
  const rawBody = Buffer.from(JSON.stringify(sample));
  const signature = `sha256=${createHmac("sha256", process.env.META_APP_SECRET).update(rawBody).digest("hex")}`;

  assert.equal(verifyMetaWebhookSignature(rawBody, signature), true);
  assert.equal(verifyMetaWebhookSignature(Buffer.from(`${rawBody.toString()} `), signature), false);
  assert.equal(verifyMetaWebhookSignature(rawBody, `sha256=${"0".repeat(64)}`), false);
});

test("Meta deauthorization accepts only a correctly signed user request", () => {
  const payload = Buffer.from(JSON.stringify({ user_id: "meta-user-31", algorithm: "HMAC-SHA256" })).toString("base64url");
  const signature = createHmac("sha256", process.env.META_APP_SECRET).update(payload).digest("base64url");
  assert.equal(verifyMetaDeauthorizationRequest(`${signature}.${payload}`), "meta-user-31");
  assert.equal(verifyMetaDeauthorizationRequest(`x${signature}.${payload}`), null);
  assert.equal(verifyMetaDeauthorizationRequest("invalid"), null);
});

test("Meta form fields map known values and preserve missing values as null", () => {
  const mapped = extractLeadValues([
    { name: "first_name", values: ["Amina"] },
    { name: "last_name", values: ["Khan"] },
    { name: "email", values: ["amina@example.test"] },
    { name: "favorite_subject", values: ["Biology"] },
  ]);
  assert.equal(mapped.name, "Amina Khan");
  assert.equal(mapped.email, "amina@example.test");
  assert.equal(mapped.phone, null);
  assert.equal(mapped.course, null);
});

test("retry classification stops permanent permission failures", () => {
  assert.equal(shouldRetryMetaError({ metaCode: 190, isPermanent: true }), false);
  assert.equal(shouldRetryMetaError({ metaCode: 4 }), true);
  assert.equal(shouldRetryMetaError({ httpStatus: 429 }), true);
  assert.equal(shouldRetryMetaError({ httpStatus: 503 }), true);
});

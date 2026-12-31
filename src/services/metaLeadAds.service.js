import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

const META_GRAPH_API_VERSION = String(process.env.META_GRAPH_API_VERSION || "v27.0").replace(/^v?/i, "v");
const GRAPH_ROOT = `https://graph.facebook.com/${META_GRAPH_API_VERSION}`;

function networkErrorCode(error) {
  return error?.cause?.code || error?.code || error?.cause?.cause?.code;
}

async function fetchMetaOAuth(url) {
  // Meta's OAuth endpoint can take longer to establish a connection from local
  // development tunnels. Retry only connect-timeout failures: the request did
  // not reach Meta, so the one-time authorization code remains unused.
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fetch(url, { signal: AbortSignal.timeout(45_000) });
    } catch (error) {
      const code = networkErrorCode(error);
      if (code !== "UND_ERR_CONNECT_TIMEOUT" || attempt === maxAttempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 750 * attempt));
    }
  }
  throw new Error("Meta OAuth request failed.");
}

export function metaConfigReady() {
  return Boolean(
    process.env.META_APP_ID &&
    process.env.META_APP_SECRET &&
    process.env.META_WEBHOOK_VERIFY_TOKEN &&
    process.env.META_TOKEN_ENCRYPTION_KEY &&
    process.env.META_OAUTH_REDIRECT_URI,
  );
}

export function getMetaEncryptionKey() {
  const key = Buffer.from(process.env.META_TOKEN_ENCRYPTION_KEY || "", "base64");
  if (key.length !== 32) throw new Error("META_TOKEN_ENCRYPTION_KEY must be a base64-encoded 32-byte key.");
  return key;
}

export function encryptMetaToken(token) {
  if (!token) throw new Error("Cannot encrypt an empty Meta token.");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", getMetaEncryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(String(token), "utf8"), cipher.final()]);
  return `enc:v1:${iv.toString("hex")}:${cipher.getAuthTag().toString("hex")}:${ciphertext.toString("hex")}`;
}

export function decryptMetaToken(value) {
  const [, version, ivHex, tagHex, ciphertextHex] = String(value || "").split(":");
  if (version !== "v1" || !ivHex || !tagHex || !ciphertextHex) throw new Error("Stored Meta token has an invalid format.");
  const decipher = createDecipheriv("aes-256-gcm", getMetaEncryptionKey(), Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  return Buffer.concat([decipher.update(Buffer.from(ciphertextHex, "hex")), decipher.final()]).toString("utf8");
}

export function hashValue(value) {
  return createHmac("sha256", "qubix-meta-state-hash").update(String(value)).digest("hex");
}

export function createSignedOAuthState(tenantId) {
  const nonce = randomBytes(32).toString("base64url");
  const payload = `${Number(tenantId)}.${nonce}`;
  const signature = createHmac("sha256", process.env.JWT_SECRET || "")
    .update(`qubix-meta-oauth:${payload}`)
    .digest("base64url");
  return `${payload}.${signature}`;
}

export function tenantIdFromOAuthState(state) {
  const parts = String(state || "").split(".");
  if (parts.length !== 3 || !/^\d+$/.test(parts[0]) || !parts[1] || !parts[2]) return null;
  const payload = `${parts[0]}.${parts[1]}`;
  const expected = createHmac("sha256", process.env.JWT_SECRET || "")
    .update(`qubix-meta-oauth:${payload}`)
    .digest("base64url");
  const suppliedBuffer = Buffer.from(parts[2]);
  const expectedBuffer = Buffer.from(expected);
  if (suppliedBuffer.length !== expectedBuffer.length || !timingSafeEqual(suppliedBuffer, expectedBuffer)) return null;
  return Number(parts[0]);
}

export function verifyMetaWebhookSignature(rawBody, headerValue) {
  const match = /^sha256=([a-f\d]{64})$/i.exec(String(headerValue || ""));
  if (!match || !process.env.META_APP_SECRET || !Buffer.isBuffer(rawBody)) return false;
  const expected = createHmac("sha256", process.env.META_APP_SECRET).update(rawBody).digest();
  const supplied = Buffer.from(match[1], "hex");
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export async function graphRequest(path, { method = "GET", accessToken, params = {}, body = null, timeoutMs = 15_000 } = {}) {
  const url = new URL(`${GRAPH_ROOT}/${String(path).replace(/^\//, "")}`);
  if (method === "GET") {
    Object.entries({ ...params, access_token: accessToken }).forEach(([key, value]) => {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    });
  }
  let response;
  let lastCause;
  // Retry only failures that prove the request never reached Meta for writes.
  // Socket resets can happen after Meta accepted a POST, so those stay
  // single-attempt and are reported as an ambiguous publication.
  const attempts = 3;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      response = await fetch(url, {
        method,
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: method === "GET" ? undefined : new URLSearchParams({ ...body, access_token: accessToken }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      break;
    } catch (cause) {
      lastCause = cause;
      const code = networkErrorCode(cause);
      const retryable = ["ENOTFOUND", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"].includes(code)
        || (method === "GET" && ["UND_ERR_SOCKET", "ECONNRESET", "ETIMEDOUT"].includes(code));
      if (!retryable || attempt === attempts) {
        const error = new Error("Could not reach the Meta Graph API.", { cause });
        error.isMetaGraphError = true;
        error.isMetaTransportError = true;
        error.networkCode = code || cause?.name || "fetch_failed";
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
    }
  }
  if (!response) {
    const error = new Error("Could not reach the Meta Graph API.", { cause: lastCause });
    error.isMetaGraphError = true;
    error.isMetaTransportError = true;
    error.networkCode = networkErrorCode(lastCause) || lastCause?.name || "fetch_failed";
    throw error;
  }
  let payload;
  try { payload = await response.json(); } catch { payload = {}; }
  if (!response.ok || payload.error) {
    const error = new Error(payload.error?.message || `Meta Graph API request failed (${response.status}).`);
    error.metaCode = Number(payload.error?.code || 0);
    error.metaSubcode = Number(payload.error?.error_subcode || 0);
    error.httpStatus = response.status;
    error.metaType = payload.error?.type ? String(payload.error.type).slice(0, 100) : null;
    error.fbtraceId = payload.error?.fbtrace_id ? String(payload.error.fbtrace_id).slice(0, 100) : null;
    error.isMetaGraphError = true;
    error.isPermanent = [10, 100, 190, 200, 2500].includes(error.metaCode);
    throw error;
  }
  return payload;
}

export async function exchangeCodeForUserToken(code) {
  const params = new URLSearchParams({
    client_id: process.env.META_APP_ID,
    client_secret: process.env.META_APP_SECRET,
    redirect_uri: process.env.META_OAUTH_REDIRECT_URI,
    code,
  });
  const response = await fetchMetaOAuth(`${GRAPH_ROOT}/oauth/access_token?${params}`);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.error || !payload.access_token) {
    const error = new Error(payload.error?.message || "Meta did not return an access grant.");
    error.isPermanent = true;
    throw error;
  }
  // Exchange short-lived user tokens where the configured Meta login flow
  // supports it. Some Login for Business configurations reject this grant;
  // the original authorization-code token remains usable in that case.
  try {
    const longLivedParams = new URLSearchParams({
      grant_type: "fb_exchange_token",
      client_id: process.env.META_APP_ID,
      client_secret: process.env.META_APP_SECRET,
      fb_exchange_token: payload.access_token,
    });
    const longLivedResponse = await fetch(`${GRAPH_ROOT}/oauth/access_token?${longLivedParams}`, { signal: AbortSignal.timeout(15_000) });
    const longLived = await longLivedResponse.json().catch(() => ({}));
    if (longLivedResponse.ok && !longLived.error && longLived.access_token) return longLived;
  } catch { /* Keep the valid authorization-code token if renewal is unavailable. */ }
  return payload;
}

export async function getMetaUserId(accessToken) {
  const result = await graphRequest("me", { accessToken, params: { fields: "id" } });
  return result.id ? String(result.id) : null;
}

export function verifyMetaDeauthorizationRequest(signedRequest) {
  const [signaturePart, payloadPart] = String(signedRequest || "").split(".");
  if (!signaturePart || !payloadPart || !process.env.META_APP_SECRET) return null;
  try {
    const signature = Buffer.from(signaturePart.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    const expected = createHmac("sha256", process.env.META_APP_SECRET)
      .update(payloadPart)
      .digest();
    if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) return null;
    const payload = JSON.parse(Buffer.from(payloadPart.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    return payload.user_id ? String(payload.user_id) : null;
  } catch { return null; }
}

export async function getAuthorizedPages(userAccessToken) {
  const response = await graphRequest("me/accounts", {
    accessToken: userAccessToken,
    params: { fields: "id,name,access_token", limit: 100 },
  });
  const pages = [];
  let rows = response.data || [];
  let next = response.paging?.next;
  while (next && rows.length < 500) {
    const pageResponse = await fetch(next, { signal: AbortSignal.timeout(15_000) });
    const pagePayload = await pageResponse.json().catch(() => ({}));
    if (!pageResponse.ok || pagePayload.error) throw new Error(pagePayload.error?.message || "Could not retrieve all authorized Pages.");
    rows = rows.concat(pagePayload.data || []);
    next = pagePayload.paging?.next;
  }
  for (const page of rows) {
    if (!page?.id) continue;
    // Facebook Page discovery must still work when Instagram permissions are
    // absent or the Page has no eligible professional account attached.
    let instagramAccount = null;
    try {
      if (!page.access_token) throw new Error("No Page token returned");
      const instagram = await graphRequest(encodeURIComponent(page.id), {
        accessToken: page.access_token,
        params: { fields: "instagram_business_account{id,username}" },
      });
      instagramAccount = instagram.instagram_business_account || null;
    } catch { /* Instagram is optional; preserve the Page connection. */ }
    pages.push({
      id: String(page.id),
      name: String(page.name || "Facebook Page").slice(0, 190),
      token_encrypted: page.access_token ? encryptMetaToken(page.access_token) : null,
      connection_ready: Boolean(page.access_token),
      instagram_account_id: instagramAccount?.id ? String(instagramAccount.id) : null,
      instagram_account_name: instagramAccount?.username ? String(instagramAccount.username).slice(0, 190) : null,
    });
  }
  return pages;
}

export async function getPageForms(page, selectedFormIds = []) {
  if (!page?.token_encrypted) throw new Error("Meta returned this Page without a Page access token. Verify the Page permissions and Page access assigned to the Facebook user.");
  const accessToken = decryptMetaToken(page.token_encrypted);
  const allForms = [];
  let path = `${encodeURIComponent(page.id)}/leadgen_forms`;
  let params = { fields: "id,name,status", limit: 100 };
  let pageCount = 0;
  while (path && pageCount++ < 1000) {
    const response = await graphRequest(path, { accessToken, params });
    allForms.push(...(response.data || []));
    const next = response.paging?.next;
    if (!next) break;
    const nextUrl = new URL(next);
    const graphOrigin = new URL(GRAPH_ROOT).origin;
    const graphPrefix = `/${META_GRAPH_API_VERSION}/`;
    if (nextUrl.origin !== graphOrigin || !nextUrl.pathname.startsWith(graphPrefix)) {
      throw new Error("Meta returned an invalid lead form pagination URL.");
    }
    path = nextUrl.pathname.slice(graphPrefix.length);
    params = Object.fromEntries(nextUrl.searchParams.entries());
    delete params.access_token;
  }
  if (pageCount >= 1000) throw new Error("Meta lead form pagination exceeded its safety limit.");
  return allForms.map((form) => ({
    id: String(form.id),
    name: String(form.name || "Lead form").slice(0, 190),
    status: String(form.status || "UNKNOWN"),
    selected: selectedFormIds.includes(String(form.id)),
  }));
}

export function extractLeadValues(fieldData = []) {
  const values = new Map();
  for (const field of Array.isArray(fieldData) ? fieldData : []) {
    const key = String(field?.name || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
    const value = Array.isArray(field?.values) ? field.values.map((item) => String(item ?? "")).filter(Boolean).join(", ") : "";
    if (key && value && !values.has(key)) values.set(key, value.slice(0, 5000));
  }
  const first = (...keys) => keys.map((key) => values.get(key)).find(Boolean) || null;
  const firstMatching = (patterns) => {
    for (const [key, value] of values) {
      if (patterns.some((pattern) => pattern.test(key))) return value;
    }
    return null;
  };
  const combinedName = first("full_name", "name") || [first("first_name", "firstname"), first("last_name", "lastname")].filter(Boolean).join(" ") || null;
  return {
    name: (combinedName || firstMatching([/name/]))?.slice(0, 100) || null,
    email: (first("email", "email_address", "work_email") || firstMatching([/email/]))?.slice(0, 150) || null,
    phone: (first("phone_number", "phone", "mobile_phone", "mobile_number", "whatsapp_number") || firstMatching([/phone/, /mobile/, /whatsapp/, /contact_number/]))?.slice(0, 30) || null,
    city: (first("city", "current_city", "town") || firstMatching([/(?:^|_)(?:current_)?city(?:_|$)/, /town/]))?.slice(0, 100) || null,
    preferred_country: (first("country", "countries", "preferred_country", "preferred_countries", "destination_country", "destination_countries") || firstMatching([/country/, /countries/, /destination/, /study_abroad/, /where.*(?:study|go|travel|apply|move|settle|abroad)/]))?.slice(0, 100) || null,
    course: (first("course", "program", "study_program", "degree", "intended_major") || firstMatching([/course/, /program/, /major/, /field_of_study/, /subject/, /what.*study/, /study.*(?:course|program|major)/]))?.slice(0, 150) || null,
  };
}

export function shouldRetryMetaError(error) {
  if (error?.isPermanent) return false;
  if (error?.metaCode && [1, 2, 4, 17, 32, 613].includes(Number(error.metaCode))) return true;
  return !error?.metaCode && ([408, 429].includes(Number(error?.httpStatus || 0)) || Number(error?.httpStatus || 0) >= 500 || error?.name === "AbortError" || error?.name === "TimeoutError" || error?.code === "ECONNRESET");
}

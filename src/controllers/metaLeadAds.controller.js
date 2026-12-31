import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import db from "../config/db.js";
import { findActiveTenantById, listActiveTenants, getTenantPool } from "../config/tenantDatabase.js";
import role from "../middleware/role.middleware.js";
import auth from "../middleware/auth.middleware.js";
import {
  createSignedOAuthState,
  decryptMetaToken,
  encryptMetaToken,
  exchangeCodeForUserToken,
  extractLeadValues,
  getAuthorizedPages,
  getPageForms,
  graphRequest,
  getMetaUserId,
  hashValue,
  metaConfigReady,
  shouldRetryMetaError,
  tenantIdFromOAuthState,
  verifyMetaWebhookSignature,
  verifyMetaDeauthorizationRequest,
} from "../services/metaLeadAds.service.js";

const APP_BASE_URL = () => String(process.env.APP_PUBLIC_BASE_URL || "http://localhost:5173").replace(/\/+$/, "");
const oauthRedirect = (status, grantId = "") => {
  const url = new URL("/admin/connect-meta-accounts", APP_BASE_URL());
  url.searchParams.set("meta", status);
  if (grantId) url.searchParams.set("metaGrant", grantId);
  return url.toString();
};
const safeErrorMessage = (error, fallback) => {
  if (error?.metaCode === 190) return "Meta authorization expired or was revoked. Reconnect this Page.";
  if (error?.metaCode) {
    const detail = String(error.message || "").replace(/\s+/g, " ").trim().slice(0, 240);
    return detail
      ? `Meta rejected the request (${error.metaCode}${error.metaSubcode ? `/${error.metaSubcode}` : ""}): ${detail}`
      : `Meta rejected the request (error ${error.metaCode}).`;
  }
  if (["ER_NO_SUCH_TABLE", "ER_BAD_FIELD_ERROR"].includes(error?.code)) {
    return "The Meta integration database tables are missing or outdated. Apply migrations/20261222_meta_lead_ads.sql to this tenant database, then try again.";
  }
  return fallback;
};

function currentSessionHash(req) {
  const token = String(req.get("authorization") || "").replace(/^Bearer\s+/i, "");
  return createHash("sha256").update(token).digest("hex");
}

async function assertBusinessAccess(req) {
  const businessId = Number(req.user?.businessId);
  if (!Number.isSafeInteger(businessId) || businessId < 1) throw Object.assign(new Error("Select an active business before connecting Meta."), { statusCode: 400 });
  const [businesses] = await db.execute("SELECT id, business_name FROM businesses WHERE id = ? AND status = 'active' LIMIT 1", [businessId]);
  if (!businesses.length) throw Object.assign(new Error("The selected business is inactive or unavailable."), { statusCode: 403 });
  return businesses[0];
}

function safeConnection(row) {
  let formConfig;
  try { formConfig = JSON.parse(row.selected_forms_json || "[]"); } catch { formConfig = []; }
  const formsMode = (Array.isArray(formConfig) && formConfig.length > 0) || (!Array.isArray(formConfig) && formConfig?.mode === "selected") ? "selected" : "all";
  const selectedForms = Array.isArray(formConfig) ? formConfig : (Array.isArray(formConfig?.forms) ? formConfig.forms : []);
  return {
    id: Number(row.id),
    business_id: Number(row.business_id),
    page_id: String(row.page_id),
    page_name: row.page_name,
    instagram_account_id: row.instagram_account_id,
    instagram_account_name: row.instagram_account_name,
    selected_forms: selectedForms,
    selected_forms_mode: formsMode,
    connection_status: row.connection_status,
    subscription_status: row.subscription_status,
    subscription_error: row.subscription_error || null,
    connected_at: row.connected_at,
    token_expires_at: row.token_expires_at,
  };
}

function readFormSelection(value) {
  try {
    const parsed = JSON.parse(value || "[]");
    if (Array.isArray(parsed)) return parsed.length ? { mode: "selected", forms: parsed } : { mode: "all", forms: [] };
    if (parsed?.mode === "selected") return { mode: "selected", forms: Array.isArray(parsed.forms) ? parsed.forms : [] };
    return { mode: "all", forms: [] };
  } catch { return { mode: "all", forms: [] }; }
}

async function findGrant(req, grantId, { allowConsumed = false } = {}) {
  const hash = hashValue(grantId);
  const [rows] = await db.execute(
    `SELECT id, user_id, business_id, meta_user_id, session_hash, user_token_encrypted, pages_json, token_expires_at, expires_at, consumed_at
       FROM meta_oauth_grants
      WHERE grant_id_hash = ? AND tenant_id = ? AND user_id = ? AND business_id = ?
        AND session_hash = ? AND expires_at > UTC_TIMESTAMP() ${allowConsumed ? "" : "AND consumed_at IS NULL"}
      LIMIT 1`,
    [hash, Number(req.user.tenantId), Number(req.user.id), Number(req.user.businessId), currentSessionHash(req)],
  );
  return rows[0] || null;
}

export async function beginMetaOAuth(req, res) {
  try {
    if (!metaConfigReady()) return res.status(503).json({ success: false, message: "Meta integration is not configured on the backend. Set the local Meta environment variables first." });
    const business = await assertBusinessAccess(req);
    const state = createSignedOAuthState(req.user.tenantId);
    const sessionHash = currentSessionHash(req);
    await db.execute(
      `INSERT INTO meta_oauth_states (state_hash, tenant_id, business_id, user_id, session_hash, expires_at)
       VALUES (?, ?, ?, ?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 10 MINUTE))`,
      [hashValue(state), Number(req.user.tenantId), Number(business.id), Number(req.user.id), sessionHash],
    );
    const callback = new URL("https://www.facebook.com/" + String(process.env.META_GRAPH_API_VERSION || "v27.0").replace(/^v?/i, "v") + "/dialog/oauth");
    callback.searchParams.set("client_id", process.env.META_APP_ID);
    callback.searchParams.set("redirect_uri", process.env.META_OAUTH_REDIRECT_URI);
    callback.searchParams.set("response_type", "code");
    callback.searchParams.set("state", state);
    callback.searchParams.set("auth_type", "rerequest");
    callback.searchParams.set("scope", "leads_retrieval,pages_show_list,pages_read_engagement,pages_manage_metadata,pages_read_user_content,pages_manage_posts,pages_manage_engagement,instagram_manage_comments");
    if (process.env.META_LOGIN_CONFIG_ID) callback.searchParams.set("config_id", process.env.META_LOGIN_CONFIG_ID);
    return res.json({ success: true, data: { authorization_url: callback.toString() } });
  } catch (error) {
    if (error?.code === "ER_NO_SUCH_TABLE") {
      return res.status(503).json({
        success: false,
        message: "The Meta integration database migration has not been applied to this tenant. Apply migrations/20261222_meta_lead_ads.sql to the tenant database, then try again.",
      });
    }
    console.error("Meta OAuth initiation failed:", error?.code || error?.statusCode || "error");
    return res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : "Could not start Meta authorization." });
  }
}

export async function completeMetaOAuth(req, res) {
  const state = String(req.query.state || "");
  const tenantId = tenantIdFromOAuthState(state);
  if (!tenantId) return res.redirect(oauthRedirect("invalid_state"));
  let tenant;
  let stage = "tenant_lookup";
  try {
    tenant = await findActiveTenantById(tenantId);
    if (!tenant || Number(tenant.is_active) !== 1) return res.redirect(oauthRedirect("invalid_state"));
    const tenantPool = await getTenantPool(tenant);
    const stateHash = hashValue(state);
    stage = "state_validation";
    const [states] = await tenantPool.execute(
      `UPDATE meta_oauth_states SET used_at = UTC_TIMESTAMP()
        WHERE state_hash = ? AND tenant_id = ? AND used_at IS NULL AND expires_at > UTC_TIMESTAMP()`,
      [stateHash, tenantId],
    );
    if (!states.affectedRows) return res.redirect(oauthRedirect("invalid_state"));
    if (req.query.error) return res.redirect(oauthRedirect("cancelled"));
    const code = String(req.query.code || "");
    if (!code) return res.redirect(oauthRedirect("failed"));
    const [stateRows] = await tenantPool.execute(
      "SELECT tenant_id, business_id, user_id, session_hash FROM meta_oauth_states WHERE state_hash = ? LIMIT 1",
      [stateHash],
    );
    const savedState = stateRows[0];
    if (!savedState) return res.redirect(oauthRedirect("invalid_state"));
    stage = "token_exchange";
    const exchanged = await exchangeCodeForUserToken(code);
    stage = "page_discovery";
    const [metaUserId, pages] = await Promise.all([
      getMetaUserId(exchanged.access_token).catch(() => null),
      getAuthorizedPages(exchanged.access_token),
    ]);
    const grantId = randomBytes(32).toString("base64url");
    stage = "grant_storage";
    await tenantPool.execute(
      `INSERT INTO meta_oauth_grants
         (grant_id_hash, tenant_id, business_id, user_id, meta_user_id, session_hash, user_token_encrypted, pages_json, token_expires_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 15 MINUTE))`,
      [
        hashValue(grantId), Number(savedState.tenant_id), Number(savedState.business_id), Number(savedState.user_id), metaUserId,
        savedState.session_hash, encryptMetaToken(exchanged.access_token), JSON.stringify(pages),
        exchanged.expires_in ? new Date(Date.now() + Number(exchanged.expires_in) * 1000) : null,
      ],
    );
    return res.redirect(oauthRedirect("choose_page", grantId));
  } catch (error) {
    const detail = String(error?.message || "Unknown error")
      .replace(/(access_token|client_secret|code)=([^&\s]+)/gi, "$1=[redacted]")
      .replace(/\s+/g, " ")
      .slice(0, 300);
    console.error("Meta OAuth callback failed:", {
      stage,
      metaCode: error?.metaCode || undefined,
      metaSubcode: error?.metaSubcode || undefined,
      httpStatus: error?.httpStatus || undefined,
      code: error?.code || error?.cause?.code || undefined,
      name: error?.name || "Error",
      detail,
    });
    return res.redirect(oauthRedirect("failed"));
  }
}

export async function listMetaConnections(req, res) {
  try {
    const business = await assertBusinessAccess(req);
    const [rows] = await db.execute(
      `SELECT c.*, (SELECT MAX(e.processed_at) FROM meta_webhook_events e WHERE e.connection_id = c.id AND e.processing_status = 'processed') AS last_successful_sync
         FROM meta_connections c WHERE c.business_id = ? AND c.connection_status <> 'disconnected' ORDER BY c.id DESC`,
      [business.id],
    );
    const whatsappBusinessId = Number(process.env.WHATSAPP_BUSINESS_ID || process.env.DEFAULT_BUSINESS_ID || 1);
    const whatsappPhoneNumberId = String(process.env.WHATSAPP_PHONE_NUMBER_ID || "").trim();
    const whatsappAccount = whatsappPhoneNumberId && whatsappBusinessId === Number(business.id)
      ? { status: "configured", phone_number_id: whatsappPhoneNumberId }
      : null;
    return res.json({ success: true, data: { business: { id: Number(business.id), name: business.business_name }, whatsapp_account: whatsappAccount, connections: rows.map((row) => ({ ...safeConnection(row), last_successful_sync: row.last_successful_sync })) } });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : "Could not load Meta connections." });
  }
}

export async function listGrantPages(req, res) {
  try {
    await assertBusinessAccess(req);
    const grant = await findGrant(req, req.params.grantId);
    if (!grant) return res.status(404).json({ success: false, message: "This Meta authorization has expired. Connect Facebook again." });
    const pages = JSON.parse(grant.pages_json || "[]").map((page) => ({
      id: page.id,
      name: page.name,
      connection_ready: Boolean(page.connection_ready),
      instagram_account_id: page.instagram_account_id,
      instagram_account_name: page.instagram_account_name,
    }));
    return res.json({ success: true, data: { pages } });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : "Could not load Facebook Pages." });
  }
}

export async function listGrantForms(req, res) {
  try {
    await assertBusinessAccess(req);
    const grant = await findGrant(req, req.params.grantId);
    if (!grant) return res.status(404).json({ success: false, message: "This Meta authorization has expired. Connect Facebook again." });
    const pageId = String(req.query.pageId || "");
    const page = JSON.parse(grant.pages_json || "[]").find((item) => item.id === pageId);
    if (!page) return res.status(400).json({ success: false, message: "Select a Page from this authorization." });
    const forms = await getPageForms(page);
    return res.json({ success: true, data: { forms } });
  } catch (error) {
    return res.status(502).json({ success: false, message: safeErrorMessage(error, "Could not load lead forms for this Page.") });
  }
}

export async function listConnectionForms(req, res) {
  try {
    await assertBusinessAccess(req);
    const [rows] = await db.execute(
      "SELECT id,page_id,page_token_encrypted,selected_forms_json FROM meta_connections WHERE id = ? AND business_id = ? AND connection_status = 'connected' LIMIT 1",
      [req.params.id, req.user.businessId],
    );
    if (!rows[0]) return res.status(404).json({ success: false, message: "This connected Facebook Page was not found." });
    const selection = readFormSelection(rows[0].selected_forms_json);
    const selectedIds = new Set(selection.forms.map((form) => String(typeof form === "string" ? form : form?.id || "")));
    const forms = await getPageForms({ id: rows[0].page_id, token_encrypted: rows[0].page_token_encrypted });
    return res.json({
      success: true,
      data: {
        mode: selection.mode,
        forms: forms.map((form) => ({ ...form, selected: selection.mode === "all" || selectedIds.has(form.id) })),
      },
    });
  } catch (error) {
    return res.status(error.statusCode || 502).json({ success: false, message: safeErrorMessage(error, "Could not load lead forms for this Page.") });
  }
}

export async function updateConnectionForms(req, res) {
  try {
    const business = await assertBusinessAccess(req);
    const [rows] = await db.execute(
      "SELECT id,page_id,page_token_encrypted FROM meta_connections WHERE id = ? AND business_id = ? AND connection_status = 'connected' LIMIT 1",
      [req.params.id, business.id],
    );
    if (!rows[0]) return res.status(404).json({ success: false, message: "This connected Facebook Page was not found." });
    const mode = req.body?.mode === "all" ? "all" : "selected";
    const requestedIds = [...new Set((Array.isArray(req.body?.formIds) ? req.body.formIds : []).map(String))];
    const availableForms = await getPageForms({ id: rows[0].page_id, token_encrypted: rows[0].page_token_encrypted });
    if (requestedIds.some((id) => !availableForms.some((form) => form.id === id))) {
      return res.status(400).json({ success: false, message: "One or more selected forms are not available for this Page." });
    }
    const selectedForms = mode === "all" ? [] : availableForms.filter((form) => requestedIds.includes(form.id)).map(({ id, name }) => ({ id, name }));
    const config = mode === "all" ? [] : { mode: "selected", forms: selectedForms };
    await db.execute(
      "UPDATE meta_connections SET selected_forms_json = ?, updated_at = UTC_TIMESTAMP() WHERE id = ? AND business_id = ?",
      [JSON.stringify(config), rows[0].id, business.id],
    );
    return res.json({ success: true, message: mode === "all" ? "All available Page forms are enabled." : "Page form settings saved.", data: { mode, selected_forms: selectedForms } });
  } catch (error) {
    return res.status(error.statusCode || 502).json({ success: false, message: safeErrorMessage(error, "Could not save lead form settings.") });
  }
}

async function findPageConflict(tenantId, businessId, pageId) {
  const tenants = await listActiveTenants();
  for (const tenant of tenants) {
    const pool = await getTenantPool(tenant);
    let rows;
    try {
      [rows] = await pool.execute(
        `SELECT business_id FROM meta_connections
          WHERE page_id = ? AND connection_status IN ('connected','reauthorization_required')
          LIMIT 1`,
        [pageId],
      );
    } catch (error) {
      if (error.code === "ER_NO_SUCH_TABLE") continue;
      throw error;
    }
    if (rows[0] && (Number(tenant.id) !== Number(tenantId) || Number(rows[0].business_id) !== Number(businessId))) return true;
  }
  return false;
}

async function findInstagramConflict(tenantId, businessId, pageId, instagramAccountId) {
  if (!instagramAccountId) return false;
  for (const tenant of await listActiveTenants()) {
    const pool = await getTenantPool(tenant);
    try {
      const [rows] = await pool.execute(
        "SELECT business_id, page_id FROM meta_connections WHERE instagram_account_id = ? AND connection_status <> 'disconnected' LIMIT 2",
        [String(instagramAccountId)],
      );
      if (rows.some((row) => Number(tenant.id) !== Number(tenantId)
        || Number(row.business_id) !== Number(businessId)
        || String(row.page_id) !== String(pageId))) return true;
    } catch (error) {
      if (error.code === "ER_NO_SUCH_TABLE") continue;
      throw error;
    }
  }
  return false;
}

export async function connectMetaPage(req, res) {
  let connection;
  try {
    connection = await db.getConnection();
    const business = await assertBusinessAccess(req);
    const grant = await findGrant(req, req.body?.grantId);
    if (!grant) return res.status(404).json({ success: false, message: "This Meta authorization has expired. Connect Facebook again." });
    const pageId = String(req.body?.pageId || "");
    const page = JSON.parse(grant.pages_json || "[]").find((item) => item.id === pageId);
    if (!page) return res.status(400).json({ success: false, message: "Select a Page returned by Meta." });
    if (!page.token_encrypted) return res.status(400).json({ success: false, message: "Meta did not provide a Page access token. Check that this Facebook user has Page access and that the Meta app has the required Page permissions, then reconnect." });
    const requestedFormIds = [...new Set((Array.isArray(req.body?.formIds) ? req.body.formIds : []).map(String))];
    const availableForms = await getPageForms(page);
    if (requestedFormIds.some((id) => !availableForms.some((form) => form.id === id))) {
      return res.status(400).json({ success: false, message: "One or more selected forms are not available for this Page." });
    }
    if (await findPageConflict(req.user.tenantId, business.id, pageId)) {
      return res.status(409).json({ success: false, message: "This Facebook Page is assigned to another Qubix business. Ask that business to disconnect it before connecting it here." });
    }
    if (page.instagram_account_id && await findInstagramConflict(req.user.tenantId, business.id, pageId, page.instagram_account_id)) {
      return res.status(409).json({ success: false, message: "This Instagram professional account is already assigned to another Qubix business or Page. Disconnect it there before connecting it here." });
    }

    const selectedForms = availableForms.filter((form) => requestedFormIds.includes(form.id)).map(({ id, name }) => ({ id, name }));
    await connection.beginTransaction();
    const [existing] = await connection.execute("SELECT id FROM meta_connections WHERE business_id = ? AND page_id = ? LIMIT 1 FOR UPDATE", [business.id, pageId]);
    if (existing[0]) {
      await connection.execute(
        `UPDATE meta_connections SET page_name = ?, instagram_account_id = ?, instagram_account_name = ?, meta_user_id = ?, page_token_encrypted = ?,
           selected_forms_json = ?, connection_status = 'connected', token_expires_at = ?, subscription_status = 'pending',
           subscription_error = NULL, connected_by = ?, connected_at = UTC_TIMESTAMP(), disconnected_at = NULL, updated_at = UTC_TIMESTAMP()
         WHERE id = ? AND business_id = ?`,
        [page.name, page.instagram_account_id, page.instagram_account_name, grant.meta_user_id, page.token_encrypted, JSON.stringify(selectedForms), grant.token_expires_at, req.user.id, existing[0].id, business.id],
      );
    } else {
      await connection.execute(
        `INSERT INTO meta_connections
           (tenant_id, business_id, page_id, page_name, instagram_account_id, instagram_account_name, meta_user_id, page_token_encrypted,
            selected_forms_json, connection_status, subscription_status, token_expires_at, connected_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'connected', 'pending', ?, ?)`,
        [req.user.tenantId, business.id, pageId, page.name, page.instagram_account_id, page.instagram_account_name, grant.meta_user_id, page.token_encrypted, JSON.stringify(selectedForms), grant.token_expires_at, req.user.id],
      );
    }
    await connection.execute("UPDATE meta_oauth_grants SET consumed_at = UTC_TIMESTAMP() WHERE id = ? AND consumed_at IS NULL", [grant.id]);
    await connection.commit();
    const [connectedRows] = await db.execute("SELECT id FROM meta_connections WHERE business_id = ? AND page_id = ? LIMIT 1", [business.id, pageId]);
    const connectionId = Number(connectedRows[0].id);
    // The webhook may have safely queued events while this Page required
    // reauthorization. Retry only events that were stopped for that reason.
    await db.execute(
      `UPDATE meta_webhook_events
          SET processing_status = 'pending', last_error = NULL, processed_at = NULL,
              next_retry_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
        WHERE connection_id = ? AND processing_status = 'failed'
          AND last_error = 'Meta connection is disconnected'`,
      [connectionId],
    ).catch((error) => { if (error.code !== "ER_NO_SUCH_TABLE") throw error; });
    await db.execute("INSERT INTO meta_integration_audit (business_id, connection_id, user_id, action, details_json) VALUES (?, ?, ?, 'connect', ?)", [business.id, connectionId, req.user.id, JSON.stringify({ pageId, formIds: requestedFormIds })]);
    let subscriptionStatus = "active";
    let subscriptionError = null;
    try {
      const pageToken = decryptMetaToken(page.token_encrypted);
      const result = await graphRequest(`${encodeURIComponent(pageId)}/subscribed_apps`, {
        method: "POST", accessToken: pageToken, body: { subscribed_fields: "leadgen,feed" },
      });
      if (result.success !== true) throw new Error("Meta did not confirm the Page leadgen subscription.");
    } catch (error) {
      subscriptionStatus = "failed";
      subscriptionError = safeErrorMessage(error, "Meta did not confirm the Page leadgen subscription.");
      console.error("Meta Page subscription failed:", error?.metaCode || error?.httpStatus || error?.code || "error");
    }
    await db.execute("UPDATE meta_connections SET subscription_status = ?, subscription_error = ?, updated_at = UTC_TIMESTAMP() WHERE id = ? AND business_id = ?", [subscriptionStatus, subscriptionError, connectionId, business.id]);
    return res.status(201).json({ success: true, message: subscriptionStatus === "active" ? "Facebook Page connected and subscribed to leadgen." : "Facebook Page connected, but leadgen subscription failed. Retry the subscription from this panel.", data: { connectionId, subscriptionStatus } });
  } catch (error) {
    await connection?.rollback().catch(() => {});
    if (error?.metaCode) {
      console.warn("Meta Page connection was rejected:", {
        code: error.metaCode,
        subcode: error.metaSubcode || undefined,
        httpStatus: error.httpStatus || undefined,
      });
    } else {
      const detail = String(error?.message || "Unknown error")
        .replace(/access_token=[^&\s]+/gi, "access_token=[redacted]")
        .replace(/\s+/g, " ")
        .slice(0, 300);
      console.error("Meta Page connection failed:", {
        code: error?.code || undefined,
        name: error?.name || "Error",
        detail,
      });
    }
    return res.status(error.statusCode || (error.metaCode ? 502 : 500)).json({ success: false, message: error.statusCode ? error.message : safeErrorMessage(error, "Could not connect this Facebook Page.") });
  } finally {
    connection?.release();
  }
}

export async function retryMetaSubscription(req, res) {
  try {
    await assertBusinessAccess(req);
    const [rows] = await db.execute("SELECT * FROM meta_connections WHERE id = ? AND business_id = ? AND connection_status = 'connected' LIMIT 1", [req.params.id, req.user.businessId]);
    const connection = rows[0];
    if (!connection) return res.status(404).json({ success: false, message: "Meta connection not found." });
    const pageToken = decryptMetaToken(connection.page_token_encrypted);
    const result = await graphRequest(`${encodeURIComponent(connection.page_id)}/subscribed_apps`, { method: "POST", accessToken: pageToken, body: { subscribed_fields: "leadgen,feed" } });
    if (result.success !== true) throw new Error("Meta did not confirm the Page leadgen subscription.");
    await db.execute("UPDATE meta_connections SET subscription_status = 'active', subscription_error = NULL, updated_at = UTC_TIMESTAMP() WHERE id = ? AND business_id = ?", [connection.id, req.user.businessId]);
    return res.json({ success: true, message: "Page leadgen subscription is active." });
  } catch (error) {
    const message = safeErrorMessage(error, "Could not subscribe the Page to leadgen.");
    await db.execute("UPDATE meta_connections SET subscription_status = 'failed', subscription_error = ? WHERE id = ? AND business_id = ?", [message, req.params.id, req.user.businessId]).catch(() => {});
    return res.status(error.statusCode || 502).json({ success: false, message });
  }
}

export async function inspectMetaSubscription(req, res) {
  try {
    await assertBusinessAccess(req);
    const [rows] = await db.execute("SELECT * FROM meta_connections WHERE id = ? AND business_id = ? AND connection_status = 'connected' LIMIT 1", [req.params.id, req.user.businessId]);
    const connection = rows[0];
    if (!connection) return res.status(404).json({ success: false, message: "Meta connection not found." });
    const result = await graphRequest(`${encodeURIComponent(connection.page_id)}/subscribed_apps`, { accessToken: decryptMetaToken(connection.page_token_encrypted) });
    const active = (result.data || []).some((app) => Array.isArray(app.subscribed_fields) && app.subscribed_fields.includes("leadgen"));
    await db.execute("UPDATE meta_connections SET subscription_status = ?, subscription_error = NULL, updated_at = UTC_TIMESTAMP() WHERE id = ?", [active ? "active" : "inactive", connection.id]);
    return res.json({ success: true, data: { status: active ? "active" : "inactive", page_id: connection.page_id } });
  } catch (error) {
    return res.status(error.statusCode || 502).json({ success: false, message: safeErrorMessage(error, "Could not inspect the Meta Page subscription.") });
  }
}

export async function disconnectMetaPage(req, res) {
  try {
    await assertBusinessAccess(req);
    const [rows] = await db.execute("SELECT * FROM meta_connections WHERE id = ? AND business_id = ? AND connection_status = 'connected' LIMIT 1", [req.params.id, req.user.businessId]);
    const connection = rows[0];
    if (!connection) return res.status(404).json({ success: false, message: "Meta connection not found." });
    let remoteUnsubscribed = false;
    try {
      const token = decryptMetaToken(connection.page_token_encrypted);
      const result = await graphRequest(`${encodeURIComponent(connection.page_id)}/subscribed_apps`, { method: "DELETE", accessToken: token });
      remoteUnsubscribed = result.success === true;
    } catch { /* Local token removal is still required when Meta is unavailable. */ }
    await db.execute(
      `UPDATE meta_connections SET connection_status = 'disconnected', subscription_status = ?, subscription_error = NULL,
         page_token_encrypted = NULL, disconnected_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
       WHERE id = ? AND business_id = ?`,
      [remoteUnsubscribed ? "inactive" : "unknown", connection.id, req.user.businessId],
    );
    await db.execute("INSERT INTO meta_integration_audit (business_id, connection_id, user_id, action, details_json) VALUES (?, ?, ?, 'disconnect', ?)", [req.user.businessId, connection.id, req.user.id, JSON.stringify({ pageId: connection.page_id, remoteUnsubscribed })]).catch(() => {});
    return res.json({ success: true, message: remoteUnsubscribed ? "Facebook Page disconnected." : "Facebook Page disconnected locally. Meta could not confirm remote unsubscription; review it in Meta Business settings." });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : "Could not disconnect this Page." });
  }
}

export function verifyMetaWebhook(req, res) {
  const mode = String(req.query["hub.mode"] || "");
  const token = String(req.query["hub.verify_token"] || "");
  const challenge = String(req.query["hub.challenge"] || "");
  const expected = String(process.env.META_WEBHOOK_VERIFY_TOKEN || "");
  const suppliedBuffer = Buffer.from(token);
  const expectedBuffer = Buffer.from(expected);
  if (mode === "subscribe" && expected && suppliedBuffer.length === expectedBuffer.length && suppliedBuffer.length > 0 && requireTimingSafeEqual(suppliedBuffer, expectedBuffer)) {
    return res.status(200).type("text/plain").send(challenge);
  }
  return res.sendStatus(403);
}

export async function receiveMetaDeauthorization(req, res) {
  const metaUserId = verifyMetaDeauthorizationRequest(req.body?.signed_request);
  if (!metaUserId) return res.status(401).json({ success: false, message: "Invalid Meta deauthorization signature." });
  try {
    for (const tenant of await listActiveTenants()) {
      const pool = await getTenantPool(tenant);
      let connections;
      try {
        [connections] = await pool.execute(
          "SELECT id, business_id, page_id FROM meta_connections WHERE meta_user_id = ? AND connection_status <> 'disconnected'",
          [metaUserId],
        );
      } catch (error) { if (error.code === "ER_NO_SUCH_TABLE") continue; throw error; }
      for (const connection of connections) {
        await pool.execute(
          `UPDATE meta_connections SET connection_status = 'disconnected', subscription_status = 'unknown',
             page_token_encrypted = NULL, subscription_error = 'Meta user removed app authorization', disconnected_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
           WHERE id = ?`,
          [connection.id],
        );
        await pool.execute(
          "INSERT INTO meta_integration_audit (business_id, connection_id, action, details_json) VALUES (?, ?, 'deauthorize', ?)",
          [connection.business_id, connection.id, JSON.stringify({ pageId: connection.page_id })],
        );
      }
    }
    return res.status(200).json({ success: true });
  } catch (error) {
    console.error("Meta deauthorization cleanup failed:", error?.code || "database error");
    return res.status(503).json({ success: false });
  }
}

function requireTimingSafeEqual(left, right) {
  // Buffer lengths are checked by the caller because timingSafeEqual requires equal lengths.
  return timingSafeEqual(left, right);
}

async function findActiveConnectionsByPage(pageId) {
  const matches = [];
  const tenants = await listActiveTenants();
  for (const tenant of tenants) {
    const pool = await getTenantPool(tenant);
    try {
      // Keep lead events for Pages that need reauthorization. The webhook must
      // acknowledge Meta promptly, and queued leads can be processed after the
      // Page is connected again.
      const [rows] = await pool.execute("SELECT id, tenant_id, business_id, connection_status FROM meta_connections WHERE page_id = ? AND connection_status IN ('connected', 'reauthorization_required') LIMIT 2", [pageId]);
      if (rows.length > 1) return [];
      if (rows[0]) matches.push({ tenant, pool, connection: rows[0] });
    } catch (error) {
      if (error.code === "ER_NO_SUCH_TABLE") continue;
      throw error;
    }
  }
  return matches.length === 1 ? matches : [];
}

export async function receiveMetaLeadWebhook(req, res) {
  if (!verifyMetaWebhookSignature(req.rawBody, req.get("x-hub-signature-256"))) {
    return res.status(401).json({ success: false, message: "Invalid Meta webhook signature." });
  }
  const payload = req.body;
  if (!payload || payload.object !== "page" || !Array.isArray(payload.entry)) return res.sendStatus(200);
  try {
    for (const entry of payload.entry) {
      const pageId = String(entry?.id || "");
      if (!pageId) continue;
      const resolved = await findActiveConnectionsByPage(pageId);
      if (resolved.length !== 1) {
        console.warn("Meta lead event ignored because Page ownership is missing or ambiguous.");
        continue;
      }
      const { tenant, pool, connection } = resolved[0];
      for (const change of Array.isArray(entry.changes) ? entry.changes : []) {
        if (change?.field !== "leadgen") continue;
        const value = change.value || {};
        const leadId = String(value.leadgen_id || "");
        if (!leadId) continue;
        const data = {
          leadId,
          pageId,
          formId: value.form_id ? String(value.form_id) : null,
          adId: value.ad_id ? String(value.ad_id) : null,
          adgroupId: value.adgroup_id ? String(value.adgroup_id) : (value.adset_id ? String(value.adset_id) : null),
          createdTime: value.created_time ? Number(value.created_time) : null,
        };
        const [connections] = await pool.execute("SELECT selected_forms_json FROM meta_connections WHERE id = ? AND business_id = ? AND connection_status IN ('connected', 'reauthorization_required') LIMIT 1", [connection.id, connection.business_id]);
        if (!connections[0]) continue;
        const selectedFormIds = selectedMetaFormIds(connections[0].selected_forms_json);
        if (selectedFormIds !== null && !selectedFormIds.includes(data.formId)) continue;
        await pool.execute(
          `INSERT IGNORE INTO meta_webhook_events
             (connection_id, business_id, page_id, meta_lead_id, form_id, ad_id, adgroup_id, meta_created_time, payload_json, next_retry_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())`,
          [connection.id, connection.business_id, pageId, leadId, data.formId, data.adId, data.adgroupId, data.createdTime ? new Date(data.createdTime * 1000) : null, JSON.stringify(data)],
        );
      }
    }
    return res.sendStatus(200);
  } catch (error) {
    console.error("Meta lead webhook could not be persisted:", error?.code || "database error");
    return res.status(503).json({ success: false, message: "Webhook event could not be safely stored." });
  }
}

async function processOneMetaEvent(tenant, pool, event) {
  const [claim] = await pool.execute(
    `UPDATE meta_webhook_events SET processing_status = 'processing', attempt_count = attempt_count + 1, updated_at = UTC_TIMESTAMP()
      WHERE id = ? AND (processing_status IN ('pending','retry') OR (processing_status = 'processing' AND updated_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 10 MINUTE)))
        AND next_retry_at <= UTC_TIMESTAMP()`,
    [event.id],
  );
  if (!claim.affectedRows) return;
  let connection = null;
  try {
    const [connections] = await pool.execute("SELECT * FROM meta_connections WHERE id = ? AND business_id = ? AND connection_status = 'connected' LIMIT 1", [event.connection_id, event.business_id]);
    connection = connections[0];
    if (!connection) {
      await pool.execute("UPDATE meta_webhook_events SET processing_status = 'failed', last_error = 'Meta connection is disconnected', processed_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP() WHERE id = ?", [event.id]);
      return;
    }
    const token = decryptMetaToken(connection.page_token_encrypted);
    const lead = await graphRequest(encodeURIComponent(event.meta_lead_id), {
      accessToken: token,
      params: { fields: "id,created_time,field_data,ad_id,adset_id,campaign_id,form_id,is_organic,platform" },
    });
    const fieldData = Array.isArray(lead.field_data) ? lead.field_data : [];
    const mapped = extractLeadValues(fieldData);
    const metaCreatedTime = lead.created_time ? new Date(lead.created_time) : event.meta_created_time;
    const metadata = {
      page_id: connection.page_id,
      page_name: connection.page_name,
      form_id: String(lead.form_id || event.form_id || "") || null,
      ad_id: String(lead.ad_id || event.ad_id || "") || null,
      adgroup_id: String(lead.adset_id || event.adgroup_id || "") || null,
      campaign_id: lead.campaign_id ? String(lead.campaign_id) : null,
      is_organic: typeof lead.is_organic === "boolean" ? lead.is_organic : null,
      platform: lead.platform || null,
    };
    const tx = await pool.getConnection();
    try {
      await tx.beginTransaction();
      await tx.execute(
        `INSERT INTO online_queries
           (business_id, name, email, phone, city, preferred_country, preferred_countries, course, message, source, page_url, ip_address, status,
            meta_lead_id, meta_page_id, meta_page_name, meta_form_id, meta_ad_id, meta_adgroup_id, meta_created_time, meta_field_data, meta_metadata)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'Facebook', NULL, NULL, 'new', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          event.business_id, mapped.name, mapped.email, mapped.phone, mapped.city, mapped.preferred_country,
          mapped.preferred_country ? JSON.stringify([mapped.preferred_country]) : null, mapped.course,
          event.meta_lead_id, connection.page_id, connection.page_name, metadata.form_id, metadata.ad_id, metadata.adgroup_id,
          metaCreatedTime || null, JSON.stringify(fieldData), JSON.stringify(metadata),
        ],
      ).catch(async (error) => {
        if (error.code !== "ER_DUP_ENTRY") throw error;
      });
      await tx.execute("UPDATE meta_webhook_events SET processing_status = 'processed', last_error = NULL, processed_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP() WHERE id = ?", [event.id]);
      await tx.commit();
    } catch (error) {
      await tx.rollback().catch(() => {});
      throw error;
    } finally {
      tx.release();
    }
  } catch (error) {
    const attempts = Number(event.attempt_count || 0) + 1;
    const retry = shouldRetryMetaError(error) && attempts < 8;
    const delaySeconds = Math.min(60 * 60, 15 * (2 ** Math.min(attempts - 1, 8)));
    const message = error?.metaCode === 190 ? "Meta authorization expired or was revoked; reconnect the Page." : String(error?.message || "Meta lead processing failed.").slice(0, 500);
    await pool.execute(
      `UPDATE meta_webhook_events SET processing_status = ?, last_error = ?, next_retry_at = ${retry ? "DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND)" : "UTC_TIMESTAMP()"}, updated_at = UTC_TIMESTAMP()
        WHERE id = ? AND processing_status = 'processing'`,
      retry ? ["retry", message, delaySeconds, event.id] : ["failed", message, event.id],
    );
    if (error?.metaCode === 190) {
      await pool.execute("UPDATE meta_connections SET connection_status = 'reauthorization_required', page_token_encrypted = NULL, subscription_error = ?, updated_at = UTC_TIMESTAMP() WHERE id = ?", [message, connection?.id || event.connection_id]).catch(() => {});
    }
    console.error("Meta lead processing failed:", error?.metaCode || error?.httpStatus || error?.code || "error", retry ? "retry queued" : "marked failed");
  }
}

let workerTimer = null;
let workerRunning = false;
let lastMetaCleanupAt = 0;
function selectedMetaFormIds(value) {
  try {
    const forms = JSON.parse(value || "[]");
    if (Array.isArray(forms)) return forms.length ? forms.map((form) => String(typeof form === "string" ? form : form?.id || "")).filter(Boolean) : null;
    if (forms?.mode === "selected") return (Array.isArray(forms.forms) ? forms.forms : []).map((form) => String(typeof form === "string" ? form : form?.id || "")).filter(Boolean);
    return null;
  } catch { return null; }
}

export function startMetaLeadAdsWorker() {
  if (workerTimer) return;
  workerTimer = setInterval(async () => {
    if (workerRunning) return;
    workerRunning = true;
    let dueEvents = 0;
    try {
      for (const tenant of await listActiveTenants()) {
        const pool = await getTenantPool(tenant);
        if (Date.now() - lastMetaCleanupAt > 60_000) {
          await pool.execute("DELETE FROM meta_oauth_states WHERE expires_at <= UTC_TIMESTAMP() LIMIT 500").catch((error) => { if (error.code !== "ER_NO_SUCH_TABLE") throw error; });
          await pool.execute("DELETE FROM meta_oauth_grants WHERE expires_at <= UTC_TIMESTAMP() LIMIT 500").catch((error) => { if (error.code !== "ER_NO_SUCH_TABLE") throw error; });
        }
        let rows;
        try {
          // Older event inserts relied on CURRENT_TIMESTAMP, which may use the
          // database server's local timezone. Bring those queued rows onto the
          // UTC clock used by retry scheduling and this worker's due check.
          await pool.execute(
            `UPDATE meta_webhook_events SET next_retry_at = UTC_TIMESTAMP()
              WHERE processing_status IN ('pending','retry')
                AND next_retry_at > DATE_ADD(UTC_TIMESTAMP(), INTERVAL 1 HOUR)`,
          );
          [rows] = await pool.execute(
            `SELECT e.* FROM meta_webhook_events e
              INNER JOIN meta_connections c
                ON c.id = e.connection_id AND c.business_id = e.business_id AND c.connection_status = 'connected'
              WHERE (e.processing_status IN ('pending','retry') AND e.next_retry_at <= UTC_TIMESTAMP())
                 OR (e.processing_status = 'processing' AND e.updated_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 10 MINUTE))
              ORDER BY e.id ASC LIMIT 10`,
          );
        } catch (error) { if (error.code === "ER_NO_SUCH_TABLE") continue; throw error; }
        dueEvents += rows.length;
        for (const event of rows) await processOneMetaEvent(tenant, pool, event);
      }
      lastMetaCleanupAt = Date.now();
    } catch (error) {
      console.error("Meta webhook worker could not poll tenants:", error?.code || "database error");
    } finally {
      workerRunning = false;
    }
  }, 5000);
  workerTimer.unref?.();
}

const router = Router();
router.get("/callback", completeMetaOAuth);
router.get("/webhook", verifyMetaWebhook);
router.post("/webhook", receiveMetaLeadWebhook);
router.post("/deauthorize", receiveMetaDeauthorization);
router.use(auth, role("admin"));
router.post("/connect", beginMetaOAuth);
router.get("/connections", listMetaConnections);
router.get("/grants/:grantId/pages", listGrantPages);
router.get("/grants/:grantId/forms", listGrantForms);
router.post("/connections", connectMetaPage);
router.get("/connections/:id/forms", listConnectionForms);
router.put("/connections/:id/forms", updateConnectionForms);
router.get("/connections/:id/subscription", inspectMetaSubscription);
router.post("/connections/:id/subscribe", retryMetaSubscription);
router.delete("/connections/:id", disconnectMetaPage);

export default router;

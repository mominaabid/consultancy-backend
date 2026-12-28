import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Router } from "express";
import multer from "multer";
import auth from "../middleware/auth.middleware.js";
import role from "../middleware/role.middleware.js";
import { getTenantPool, listActiveTenants } from "../config/tenantDatabase.js";
import { verifyMetaWebhookSignature, graphRequest } from "../services/metaLeadAds.service.js";
import { accountToken, fetchSocialPosts, getScopedSocialConnection, normalizeSocialComment, socialCapabilities, socialError, webhookEventKey } from "../services/socialModule.service.js";
import sseManager from "../utils/sseManager.js";

const router = Router();
const uploadsRoot = process.env.NODE_ENV === "production"
  ? "/tmp/uploads"
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../uploads");
const uploadDir = path.join(uploadsRoot, "social");
fs.mkdirSync(uploadDir, { recursive: true });

function publicMediaBaseUrl() {
  const value = String(process.env.FILE_BASE_URL || "").trim();
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return "";
    return url.toString().replace(/\/+$/, "");
  } catch { return ""; }
}
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, done) => done(null, uploadDir),
    filename: (_req, file, done) => done(null, `${Date.now()}-${createHash("sha256").update(file.originalname + Math.random()).digest("hex").slice(0, 16)}${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 100 * 1024 * 1024, files: 10 },
  fileFilter: (_req, file, done) => {
    const allowed = /^(image\/(jpeg|png|webp|gif)|video\/(mp4|quicktime))$/i.test(file.mimetype);
    done(allowed ? null : new Error("Social media accepts JPEG, PNG, WebP, GIF, MP4, or MOV files."), allowed);
  },
});

function businessId(req) {
  const id = Number(req.user?.businessId);
  if (!Number.isSafeInteger(id) || id < 1) throw Object.assign(new Error("Select an active business first."), { statusCode: 400 });
  return id;
}
function mysqlUtcDate(value) {
  const input = String(value || "");
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(input)) return null;
  const date = new Date(input);
  return Number.isFinite(date.valueOf()) ? date.toISOString().slice(0, 19).replace("T", " ") : null;
}
function canonicalJson(value) {
  let parsed = value;
  if (typeof parsed === "string") {
    try { parsed = JSON.parse(parsed); } catch { return JSON.stringify(parsed); }
  }
  const normalize = (item) => {
    if (Array.isArray(item)) return item.map(normalize);
    if (item && typeof item === "object") return Object.fromEntries(Object.keys(item).sort().map((key) => [key, normalize(item[key])]));
    return item;
  };
  return JSON.stringify(normalize(parsed));
}
function parseJsonColumn(value, fallback = {}) {
  if (value == null || value === "") return fallback;
  if (Buffer.isBuffer(value)) value = value.toString("utf8");
  if (typeof value === "object") return value;
  if (typeof value !== "string") return fallback;
  return JSON.parse(value);
}
const pool = (req) => req.tenantDB;
const jsonError = (res, error, context = {}) => {
  if (error?.statusCode) return res.status(error.statusCode).json({ success: false, code: error.code || "request_rejected", message: error.message });
  const mapped = socialError(error, context);
  const detail = String(error?.message || "").replace(/access_token\s*[=:]\s*[^\s&,]+/gi, "access_token=[redacted]").slice(0, 300) || undefined;
  const stackOrigin = String(error?.stack || "").split("\n")[1]?.trim().slice(0, 240) || undefined;
  console.warn("Social request failed:", {
    source: error?.isMetaGraphError ? "meta_graph" : "social_backend",
    code: error?.networkCode || error?.code || mapped.code,
    name: error?.name || "Error",
    metaCode: error?.metaCode || undefined,
    metaSubcode: error?.metaSubcode || undefined,
    status: error?.httpStatus || undefined,
    metaType: error?.metaType || undefined,
    fbtraceId: error?.fbtraceId || undefined,
    socialStage: error?.socialStage || undefined,
    detail,
    stackOrigin,
  });
  return res.status(mapped.status).json({ success: false, code: mapped.code, message: mapped.message });
};

async function requirePermission(req, key) {
  const id = businessId(req);
  if (req.user.role === "admin" || req.user.role === "super_admin") return { view: true, reply: true, publish: true, delete: true };
  const [rows] = await pool(req).execute("SELECT can_view, can_reply, can_publish, can_delete FROM social_role_permissions WHERE business_id = ? AND role = ? LIMIT 1", [id, String(req.user.role)]);
  const permissions = rows[0] || {};
  if (Number(permissions[`can_${key}`]) !== 1) throw Object.assign(new Error(`Social ${key} permission is required.`), { statusCode: 403 });
  return { view: Number(permissions.can_view) === 1, reply: Number(permissions.can_reply) === 1, publish: Number(permissions.can_publish) === 1, delete: Number(permissions.can_delete) === 1 };
}
async function requirePublishPermission(req, res, next) {
  try { await requirePermission(req, "publish"); return next(); }
  catch (error) { return jsonError(res, error); }
}

async function scoped(req, platform = null) {
  const connection = await getScopedSocialConnection(pool(req), businessId(req), req.params.accountId, platform);
  if (!connection) throw Object.assign(new Error("Connected social account not found for this business."), { statusCode: 404 });
  return connection;
}

export async function listSocialAccounts(req, res) {
  try {
    await requirePermission(req, "view");
    const [rows] = await pool(req).execute(
      `SELECT id, business_id, page_id, page_name, instagram_account_id, instagram_account_name, page_token_encrypted, connection_status, subscription_status, connected_at, token_expires_at
         FROM meta_connections WHERE business_id = ? AND connection_status = 'connected' ORDER BY id`, [businessId(req)],
    );
    const accountGroups = await Promise.all(rows.map(async (row) => {
      let pagePicture = null;
      let instagramPicture = null;
      if (row.page_token_encrypted) {
        try {
          const token = accountToken(row);
          const requests = [graphRequest(encodeURIComponent(row.page_id), { accessToken: token, params: { fields: "picture{url}" } })];
          if (row.instagram_account_id) requests.push(graphRequest(encodeURIComponent(row.instagram_account_id), { accessToken: token, params: { fields: "profile_picture_url" } }));
          const [page, instagram] = await Promise.all(requests);
          pagePicture = page?.picture?.data?.url || null;
          instagramPicture = instagram?.profile_picture_url || null;
        } catch { /* Account names remain available when Meta does not expose profile photos. */ }
      }
      return [
        { id: Number(row.id), platform: "facebook", account_id: String(row.page_id), name: row.page_name, profile_picture_url: pagePicture, connected_at: row.connected_at, status: row.connection_status, subscription_status: row.subscription_status, token_expires_at: row.token_expires_at },
        ...(row.instagram_account_id ? [{ id: Number(row.id), platform: "instagram", account_id: String(row.instagram_account_id), name: row.instagram_account_name || null, profile_picture_url: instagramPicture, connected_at: row.connected_at, status: row.connection_status, token_expires_at: row.token_expires_at }] : []),
      ];
    }));
    const accounts = accountGroups.flat();
    return res.json({ success: true, data: accounts });
  } catch (error) { return jsonError(res, error, { operation: "read", platform: String(req.query.platform || "facebook").toLowerCase() }); }
}

export async function refreshSocialAccounts(req, res) {
  try {
    await requirePermission(req, "view");
    const [rows] = await pool(req).execute("SELECT id, page_id, page_name, instagram_account_id, instagram_account_name, page_token_encrypted FROM meta_connections WHERE business_id = ? AND connection_status = 'connected'", [businessId(req)]);
    const data = [];
    for (const row of rows) {
      const result = await graphRequest(encodeURIComponent(row.page_id), { accessToken: accountToken(row), params: { fields: "id,name,instagram_business_account{id,username}" } });
      const ig = result.instagram_business_account;
      await pool(req).execute("UPDATE meta_connections SET page_name = ?, instagram_account_id = ?, instagram_account_name = ?, updated_at = UTC_TIMESTAMP() WHERE id = ? AND business_id = ?", [result.name || row.page_name, ig?.id || null, ig?.username || null, row.id, businessId(req)]);
      data.push({ id: Number(row.id), platform: "facebook", account_id: String(row.page_id), name: result.name || row.page_name, status: "connected" });
      if (ig?.id) data.push({ id: Number(row.id), platform: "instagram", account_id: String(ig.id), name: ig.username || null, status: "connected" });
    }
    return res.json({ success: true, data });
  } catch (error) { return jsonError(res, error); }
}

export async function listSocialPosts(req, res) {
  try {
    const permissions = await requirePermission(req, "view");
    const platform = String(req.query.platform || "facebook").toLowerCase();
    if (!["facebook", "instagram"].includes(platform)) return res.status(400).json({ success: false, code: "invalid_platform", message: "platform must be facebook or instagram." });
    const connection = await scoped(req, platform);
    const result = await fetchSocialPosts(connection, platform, req.query, permissions);
    return res.json({ success: true, data: result.posts, paging: result.paging });
  } catch (error) { return jsonError(res, error, { operation: "read", platform: String(req.query.platform || "facebook").toLowerCase() }); }
}

export async function listSocialComments(req, res) {
  try {
    const permissions = await requirePermission(req, "view");
    const platform = String(req.query.platform || "facebook").toLowerCase();
    if (!["facebook", "instagram"].includes(platform)) return res.status(400).json({ success: false, code: "invalid_platform", message: "platform must be facebook or instagram." });
    const connection = await scoped(req, platform);
    const edge = `${encodeURIComponent(req.params.postId)}/comments`;
    const fields = platform === "instagram"
      ? "id,text,username,timestamp,parent_id,like_count,hidden,replies.limit(100){id,text,username,timestamp,parent_id,like_count,hidden}"
      : "id,message,from{id,name,picture},created_time,parent,parent_id,comment_count,like_count,is_hidden,attachment{media_type,url,description,media},permalink_url,comments.limit(100){id,message,from{id,name,picture},created_time,parent_id,is_hidden,attachment{media_type,url,description,media}}";
    const result = await graphRequest(edge, { accessToken: accountToken(connection), params: { fields, limit: Math.min(100, Number(req.query.limit) || 50), after: req.query.after } });
    const commentPermissions = platform === "instagram"
      ? { ...permissions, instagram_comments: true }
      : permissions;
    const data = (result.data || []).map((comment) => normalizeSocialComment(comment, platform, commentPermissions));
    if (platform === "facebook") {
      const comments = [];
      const collect = (items) => items.forEach((comment) => {
        comments.push(comment);
        collect(comment.replies || []);
      });
      collect(data);
      const missingProfiles = [...new Set(comments.filter((comment) => comment.from?.id && !comment.from?.picture && !comment.from?.profile_picture_url).map((comment) => String(comment.from.id)))].slice(0, 50);
      if (missingProfiles.length) {
        try {
          const profiles = await graphRequest("", { accessToken: accountToken(connection), params: { ids: missingProfiles.join(","), fields: "id,name,picture" } });
          for (const comment of comments) {
            const profile = comment.from?.id ? profiles?.[String(comment.from.id)] : null;
            const profileName = profile?.name;
            if (!comment.from.name && profileName) comment.from.name = String(profileName);
            if (profile?.picture) comment.from.picture = profile.picture;
          }
        } catch { /* Keep the commenter fallback when Meta does not expose a profile. */ }
      }
    }
    return res.json({ success: true, data, paging: { after: result.paging?.cursors?.after || null, has_more: Boolean(result.paging?.next) }, platform, permissions });
  } catch (error) { return jsonError(res, error, { operation: "read", platform: String(req.query.platform || "facebook").toLowerCase() }); }
}

async function commentMutation(req, res, operation) {
  try {
    await requirePermission(req, operation === "delete" ? "delete" : "reply");
    const platform = String(req.body?.platform || req.query?.platform || "facebook").toLowerCase();
    if (!["facebook", "instagram"].includes(platform)) return res.status(400).json({ success: false, code: "invalid_platform", message: "platform must be facebook or instagram." });
    const connection = await scoped(req, platform);
    const accessToken = accountToken(connection);
    const commentId = encodeURIComponent(req.params.commentId);
    let result;
    if (operation === "reply") {
      const message = String(req.body?.message || "").trim();
      if (!message) return res.status(400).json({ success: false, code: "message_required", message: "Reply message is required." });
      const replyEdge = platform === "instagram" ? `${commentId}/replies` : `${commentId}/comments`;
      result = await graphRequest(replyEdge, { method: "POST", accessToken, body: { message } });
    } else if (operation === "delete") result = await graphRequest(commentId, { method: "DELETE", accessToken });
    else result = await graphRequest(commentId, {
      method: "POST",
      accessToken,
      body: platform === "instagram"
        ? { hide: operation === "hide" ? "true" : "false" }
        : { is_hidden: operation === "hide" ? "true" : "false" },
    });
    return res.json({ success: true, data: result });
  } catch (error) {
    const platform = String(req.body?.platform || req.query?.platform || "facebook").toLowerCase();
    if (platform === "instagram" && [10, 200, 190].includes(Number(error?.metaCode))) {
      return res.status(Number(error.metaCode) === 190 ? 401 : 403).json({
        success: false,
        code: Number(error.metaCode) === 190 ? "token_expired" : "instagram_permission_required",
        message: Number(error.metaCode) === 190
          ? "Meta authorization expired or was revoked. Reconnect the account."
          : "Instagram comment actions need the instagram_manage_comments permission on the connected Page token. Reconnect the account after enabling that permission for the Meta app.",
      });
    }
    return jsonError(res, error);
  }
}
export const replySocialComment = (req, res) => commentMutation(req, res, "reply");
export const hideSocialComment = (req, res) => commentMutation(req, res, "hide");
export const unhideSocialComment = (req, res) => commentMutation(req, res, "unhide");
export const deleteSocialComment = (req, res) => commentMutation(req, res, "delete");

export async function createSocialPostComment(req, res) {
  try {
    await requirePermission(req, "reply");
    const platform = String(req.body?.platform || req.query?.platform || "facebook").toLowerCase();
    if (platform !== "facebook") return res.status(400).json({ success: false, code: "unsupported_platform_action", message: "Top-level comment posting is available for Facebook posts only. Instagram supports replies to existing comments." });
    const message = String(req.body?.message || "").trim();
    if (!message) return res.status(400).json({ success: false, code: "message_required", message: "Comment text is required." });
    if (message.length > 8000) return res.status(400).json({ success: false, code: "message_too_long", message: "Facebook comments must be 8,000 characters or fewer." });
    const connection = await scoped(req, platform);
    const data = await graphRequest(`${encodeURIComponent(req.params.postId)}/comments`, {
      method: "POST",
      accessToken: accountToken(connection),
      body: { message },
    });
    return res.status(201).json({ success: true, data });
  } catch (error) { return jsonError(res, error); }
}

export async function likeSocialPost(req, res) {
  try {
    await requirePermission(req, "reply");
    const connection = await scoped(req, "facebook");
    const data = await graphRequest(`${encodeURIComponent(req.params.postId)}/likes`, { method: "POST", accessToken: accountToken(connection) });
    return res.json({ success: true, data, capabilities: ["unlike"] });
  } catch (error) { return jsonError(res, error); }
}

export async function editSocialPost(req, res) {
  try {
    await requirePermission(req, "publish");
    const platform = String(req.query?.platform || req.body?.platform || "facebook").toLowerCase();
    if (platform !== "facebook") return res.status(400).json({ success: false, code: "unsupported_platform_action", message: "Editing published Instagram captions is not supported by the connected Instagram Graph API." });
    const message = String(req.body?.message ?? "").trim();
    if (message.length > 63206) return res.status(400).json({ success: false, code: "message_too_long", message: "Facebook post text must be 63,206 characters or fewer." });
    const connection = await scoped(req, platform);
    const data = await graphRequest(encodeURIComponent(req.params.postId), { method: "POST", accessToken: accountToken(connection), body: { message } });
    return res.json({ success: true, data });
  } catch (error) { return jsonError(res, error, { operation: "edit", platform: String(req.query?.platform || "facebook").toLowerCase() }); }
}

export async function deleteSocialPost(req, res) {
  try {
    await requirePermission(req, "delete");
    const platform = String(req.query?.platform || "facebook").toLowerCase();
    if (!["facebook", "instagram"].includes(platform)) return res.status(400).json({ success: false, code: "invalid_platform", message: "platform must be facebook or instagram." });
    const connection = await scoped(req, platform);
    const data = await graphRequest(encodeURIComponent(req.params.postId), { method: "DELETE", accessToken: accountToken(connection) });
    return res.json({ success: true, data });
  } catch (error) { return jsonError(res, error, { operation: "delete", platform: String(req.query?.platform || "facebook").toLowerCase() }); }
}

export async function uploadSocialMedia(req, res) {
  try {
    await requirePermission(req, "publish");
    const files = [...(req.files?.file || []), ...(req.files?.files || [])];
    if (!files.length) return res.status(400).json({ success: false, code: "file_required", message: "Choose one or more media files to upload." });
    const base = publicMediaBaseUrl();
    if (!base) return res.status(503).json({ success: false, code: "public_media_url_required", message: "Set FILE_BASE_URL to the publicly reachable HTTPS base URL of this backend before uploading social media." });
    const uploaded = [];
    for (const file of files) {
      const [insert] = await pool(req).execute(
        "INSERT INTO social_media_uploads (business_id, uploaded_by, original_name, file_name, mime_type, file_size) VALUES (?, ?, ?, ?, ?, ?)",
        [businessId(req), req.user.id, String(file.originalname).slice(0, 255), path.basename(file.filename), file.mimetype, file.size],
      );
      uploaded.push({ media_id: Number(insert.insertId), mime_type: file.mimetype, size: file.size });
    }
    return res.status(201).json({ success: true, data: uploaded });
  } catch (error) { return jsonError(res, error); }
}

async function mapWithConcurrency(items, concurrency, mapper) {
  const results = new Array(items.length);
  let cursor = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await mapper(items[index], index);
    }
  }));
  return results;
}

async function publishAccountJob(job, tenantPool) {
  const [claim] = await tenantPool.execute("UPDATE social_publications SET status = 'publishing', started_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP() WHERE id = ? AND status IN ('queued','scheduled')", [job.id]);
  if (!claim.affectedRows) return;
  let metaPublishCompleted = false;
  let publishStage = "load_connection";
  let contentData = null;
  try {
    const [rows] = await tenantPool.execute("SELECT * FROM meta_connections WHERE id = ? AND business_id = ? AND connection_status = 'connected' LIMIT 1", [job.connection_id, job.business_id]);
    const connection = rows[0];
    if (!connection) throw Object.assign(new Error("Account is disconnected."), { statusCode: 404 });
    const data = contentData = parseJsonColumn(job.content_json);
    const token = accountToken(connection);
    const request = async (stage, path, options) => {
      publishStage = stage;
      try {
        return await graphRequest(path, options);
      } catch (error) {
        error.socialStage = stage;
        throw error;
      }
    };
    const waitForInstagramContainers = async (containerIds) => {
      const deadline = Date.now() + 5 * 60 * 1000;
      let pollDelay = 2_000;
      while (true) {
        const states = await Promise.all(containerIds.map((containerId) => request(
          "check Instagram media processing",
          encodeURIComponent(containerId),
          { accessToken: token, params: { fields: "status_code,status" } },
        )));
        const failed = states.find((state) => ["ERROR", "EXPIRED"].includes(String(state.status_code || "").toUpperCase()));
        if (failed) {
          const error = new Error(`Instagram could not process the media container: ${failed.status || failed.status_code}.`);
          error.isMetaGraphError = true;
          error.httpStatus = 422;
          error.socialStage = "process Instagram media";
          throw error;
        }
        if (states.every((state) => String(state.status_code || "").toUpperCase() === "FINISHED")) return;
        if (Date.now() >= deadline) {
          const error = new Error("Instagram media is still processing after five minutes. Retry the post after the media is ready.");
          error.isMetaGraphError = true;
          error.httpStatus = 504;
          error.socialStage = "process Instagram media";
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, pollDelay));
        pollDelay = Math.min(15_000, Math.round(pollDelay * 1.5));
      }
    };
    let published;
    if (job.platform === "instagram") {
      const mediaUrl = data.media?.[0]?.url;
      if (!mediaUrl) throw Object.assign(new Error("Instagram publishing requires an uploaded image or video."), { metaCode: 100 });
      let container;
      if (data.media.length > 1) {
        if (data.media.length > 10) throw Object.assign(new Error("Instagram carousels support up to 10 uploaded files."), { metaCode: 100 });
        const children = await mapWithConcurrency(data.media, 3, async (item) => {
          const video = String(item.type).startsWith("video/");
          const child = await request("upload Instagram carousel item", `${encodeURIComponent(connection.instagram_account_id)}/media`, { method: "POST", accessToken: token, timeoutMs: 120_000, body: { is_carousel_item: "true", ...(video ? { video_url: item.url, media_type: "VIDEO" } : { image_url: item.url }) } });
          return String(child.id);
        });
        await waitForInstagramContainers(children);
        container = await request("create Instagram carousel", `${encodeURIComponent(connection.instagram_account_id)}/media`, { method: "POST", accessToken: token, timeoutMs: 120_000, body: { media_type: "CAROUSEL", children: children.join(","), caption: data.message || "" } });
      } else {
        container = await request("create Instagram media", `${encodeURIComponent(connection.instagram_account_id)}/media`, { method: "POST", accessToken: token, timeoutMs: 120_000, body: { caption: data.message || "", ...(String(data.media[0].type).startsWith("video/") ? { video_url: mediaUrl, media_type: "REELS" } : { image_url: mediaUrl }) } });
      }
      await waitForInstagramContainers([container.id]);
      published = await request("publish Instagram media", `${encodeURIComponent(connection.instagram_account_id)}/media_publish`, { method: "POST", accessToken: token, body: { creation_id: container.id } });
    } else if (data.link) {
      published = await request("publish Facebook link post", `${encodeURIComponent(connection.page_id)}/feed`, { method: "POST", accessToken: token, body: { message: data.message || "", link: data.link } });
    } else if (data.media?.length === 1 && String(data.media[0].type).startsWith("video/")) {
      const video = await request("upload Facebook video", `${encodeURIComponent(connection.page_id)}/videos`, { method: "POST", accessToken: token, timeoutMs: 120_000, body: { file_url: data.media[0].url, description: data.message || "" } });
      published = { id: video.id };
    } else if (data.media?.length) {
      if (data.media.length === 1) {
        if (!String(data.media[0].type).startsWith("image/")) throw Object.assign(new Error("Facebook photo posts accept image uploads only."), { metaCode: 100 });
        const photoPost = await request("publish Facebook photo", `${encodeURIComponent(connection.page_id)}/photos`, { method: "POST", accessToken: token, timeoutMs: 120_000, body: { url: data.media[0].url, caption: data.message || "", published: "true" } });
        published = { id: photoPost.post_id || photoPost.id };
      } else {
        const uploadedMedia = await mapWithConcurrency(data.media, 3, async (item) => {
          if (String(item.type).startsWith("video/")) {
            const video = await request("upload Facebook carousel video", `${encodeURIComponent(connection.page_id)}/videos`, { method: "POST", accessToken: token, timeoutMs: 120_000, body: { file_url: item.url, published: "false" } });
            return String(video.id);
          } else {
            const photo = await request("upload Facebook carousel photo", `${encodeURIComponent(connection.page_id)}/photos`, { method: "POST", accessToken: token, timeoutMs: 120_000, body: { url: item.url, published: "false" } });
            return String(photo.id);
          }
        });
        const attachedMedia = JSON.stringify(uploadedMedia.map((media_fbid) => ({ media_fbid })));
        published = await request("attach media to Facebook feed post", `${encodeURIComponent(connection.page_id)}/feed`, { method: "POST", accessToken: token, body: { message: data.message || "", attached_media: attachedMedia } });
      }
    } else {
      published = await request("publish Facebook text post", `${encodeURIComponent(connection.page_id)}/feed`, { method: "POST", accessToken: token, body: { message: data.message || "" } });
    }
    metaPublishCompleted = true;
    let permalink = published.permalink_url || null;
    if (published.id && !permalink) {
      try {
        const node = await request("load published post link", encodeURIComponent(published.id), { accessToken: token, params: { fields: "permalink_url,permalink" } });
        permalink = node.permalink_url || node.permalink || null;
      } catch { /* Publication succeeded; a permalink may not be available for every media type. */ }
    }
    await tenantPool.execute("UPDATE social_publications SET status = 'published', meta_post_id = ?, permalink = ?, error_code = NULL, error_message = NULL, finished_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP() WHERE id = ? AND business_id = ?", [published.id || null, permalink, job.id, job.business_id]);
  } catch (error) {
    if (!error?.socialStage) error.socialStage = publishStage;
    const mapped = socialError(error, { operation: "publish", platform: job.platform });
    const ambiguous = Boolean(error?.isMetaTransportError || metaPublishCompleted);
    await tenantPool.execute("UPDATE social_publications SET status = ?, error_code = ?, error_message = ?, finished_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP() WHERE id = ? AND business_id = ?", [ambiguous ? "unknown" : "failed", mapped.code, mapped.message, job.id, job.business_id]);
    const detail = String(error?.message || "").replace(/access_token\s*[=:]\s*[^\s&,]+/gi, "access_token=[redacted]").slice(0, 240) || undefined;
    console.warn("Social publication failed:", {
      publicationId: job.id,
      code: mapped.code,
      metaCode: error?.metaCode || undefined,
      metaSubcode: error?.metaSubcode || undefined,
      fbtraceId: error?.fbtraceId || undefined,
      errorName: error?.name || undefined,
      networkCode: error?.networkCode || undefined,
      networkCauseName: error?.cause?.name || undefined,
      socialStage: error?.socialStage || undefined,
      detail,
      stackOrigin: String(error?.stack || "").split("\n")[1]?.trim().slice(0, 180) || undefined,
    });
  }
}

export async function publishSocialPosts(req, res) {
  const transaction = await pool(req).getConnection();
  try {
    const permissions = await requirePermission(req, "publish");
    const business = businessId(req);
    const key = String(req.get("idempotency-key") || req.body?.idempotency_key || "").trim().slice(0, 128);
    if (!key) return res.status(400).json({ success: false, code: "idempotency_key_required", message: "Send an Idempotency-Key header for safe retries." });
    const accounts = Array.isArray(req.body?.accounts) ? req.body.accounts : [];
    const message = String(req.body?.message || "");
    const link = req.body?.link ? String(req.body.link) : null;
    if (!accounts.length || accounts.length > 20) return res.status(400).json({ success: false, code: "accounts_required", message: "Select between one and 20 connected accounts." });
    if (!message.trim() && !link && !req.body?.media?.length) return res.status(400).json({ success: false, code: "content_required", message: "Provide message text, a Facebook link, or uploaded media." });
    const scheduledAt = req.body?.scheduled_at ? mysqlUtcDate(req.body.scheduled_at) : null;
    if (req.body?.scheduled_at && (!scheduledAt || new Date(`${scheduledAt}Z`) <= new Date())) return res.status(400).json({ success: false, code: "invalid_schedule", message: "scheduled_at must be a future date with a UTC marker or explicit offset." });
    await transaction.beginTransaction();
    const output = [];
    const mediaRefs = Array.isArray(req.body?.media) ? req.body.media : [];
    if (link && mediaRefs.length) throw Object.assign(new Error("Facebook link sharing and uploaded media must be published as separate posts."), { statusCode: 400, code: "link_media_conflict" });
    let media = [];
    if (mediaRefs.length) {
      const ids = [...new Set(mediaRefs.map((item) => Number(typeof item === "object" ? item.media_id : item)).filter((id) => Number.isSafeInteger(id) && id > 0))];
      if (!ids.length || ids.length !== mediaRefs.length) throw Object.assign(new Error("media must contain uploaded media_id values."), { statusCode: 400 });
      const [assets] = await transaction.execute(`SELECT id, file_name, mime_type FROM social_media_uploads WHERE business_id = ? AND deleted_at IS NULL AND id IN (${ids.map(() => "?").join(",")})`, [business, ...ids]);
      if (assets.length !== ids.length) throw Object.assign(new Error("One or more uploaded media files do not belong to this business."), { statusCode: 404 });
      const base = publicMediaBaseUrl();
      if (!base) throw Object.assign(new Error("Set FILE_BASE_URL to the publicly reachable HTTPS base URL of this backend to publish uploaded media."), { statusCode: 503 });
      media = assets.map((asset) => ({ url: `${base}/uploads/social/${encodeURIComponent(asset.file_name)}`, type: asset.mime_type }));
    }
    const uniqueAccounts = [...new Map(accounts.map((a) => [`${a.id}:${a.platform}`, a])).values()];
    for (const account of uniqueAccounts) {
      const platform = String(account.platform || "").toLowerCase();
      if (!["facebook", "instagram"].includes(platform)) throw Object.assign(new Error("Invalid platform."), { statusCode: 400 });
      const connection = await getScopedSocialConnection(transaction, business, account.id, platform);
      if (!connection) throw Object.assign(new Error("One or more selected accounts are unavailable for this business."), { statusCode: 404 });
      if (platform === "instagram" && (!media.length || link)) throw Object.assign(new Error("Instagram publishing requires uploaded media; link-only sharing is supported on Facebook."), { statusCode: 400 });
      await transaction.execute("INSERT IGNORE INTO social_publications (business_id, connection_id, platform, idempotency_key, content_json, scheduled_at, status, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [business, connection.id, platform, key, JSON.stringify({ message, link, media }), scheduledAt, scheduledAt ? "scheduled" : "queued", req.user.id]);
      const [jobs] = await transaction.execute("SELECT id, business_id, connection_id, platform, status, scheduled_at, meta_post_id, permalink, error_code, error_message, content_json FROM social_publications WHERE business_id = ? AND connection_id = ? AND platform = ? AND idempotency_key = ? LIMIT 1", [business, connection.id, platform, key]);
      const existingContent = jobs[0]?.content_json ?? {};
      if (canonicalJson(existingContent) !== canonicalJson({ message, link, media })) throw Object.assign(new Error("This Idempotency-Key was already used for different publication content."), { statusCode: 409, code: "idempotency_key_conflict" });
      output.push(jobs[0]);
    }
    await transaction.commit();
    if (!scheduledAt) await Promise.all(output.filter((j) => j.status === "queued").map((job) => publishAccountJob({ ...job, business_id: business }, pool(req))));
    const [fresh] = await pool(req).execute(`SELECT id, connection_id, platform, status, scheduled_at, meta_post_id, permalink, error_code, error_message FROM social_publications WHERE business_id = ? AND idempotency_key = ? ORDER BY id`, [business, key]);
    return res.status(scheduledAt ? 202 : 200).json({ success: true, data: fresh.map((row) => ({ ...row, capabilities: socialCapabilities(row.platform, permissions, { permalink: row.permalink }) })) });
  } catch (error) {
    await transaction.rollback().catch(() => {});
    if (error?.metaCode || error?.statusCode) return jsonError(res, error);
    if (error?.code === "ER_NO_SUCH_TABLE") {
      console.warn("Social publish rejected: tenant Social schema is missing.", { businessId: Number(req.user?.businessId) || undefined });
      return res.status(503).json({ success: false, code: "social_schema_missing", message: "Social publishing tables are not installed for this business. Apply migrations/20261224_social_module.sql to this business database, then retry." });
    }
    console.error("Social publish request failed:", {
      code: error?.code || "database_error",
      sqlState: error?.sqlState || undefined,
      detail: String(error?.sqlMessage || error?.message || "").slice(0, 240) || undefined,
    });
    return res.status(500).json({ success: false, code: "publish_failed", message: "Could not safely queue the publication." });
  } finally { transaction.release(); }
}

export async function listSocialPublications(req, res) {
  try {
    await requirePermission(req, "view");
    const ids = String(req.query.ids || "").split(",").map((value) => Number(value)).filter((value) => Number.isSafeInteger(value) && value > 0).slice(0, 20);
    if (!ids.length) return res.status(400).json({ success: false, code: "publication_ids_required", message: "Provide one or more publication ids." });
    const [rows] = await pool(req).execute(
      `SELECT id, connection_id, platform, status, scheduled_at, meta_post_id, permalink, error_code, error_message, created_at, updated_at FROM social_publications WHERE business_id = ? AND id IN (${ids.map(() => "?").join(",")}) ORDER BY id`,
      [businessId(req), ...ids],
    );
    return res.json({ success: true, data: rows });
  } catch (error) { return jsonError(res, error); }
}

export async function retrySocialPublication(req, res) {
  try {
    await requirePermission(req, "publish");
    const id = Number(req.params.publicationId);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ success: false, code: "invalid_publication_id", message: "Publication id is invalid." });
    const business = businessId(req);
    const [rows] = await pool(req).execute("SELECT * FROM social_publications WHERE id = ? AND business_id = ? LIMIT 1", [id, business]);
    const job = rows[0];
    if (!job) return res.status(404).json({ success: false, code: "publication_not_found", message: "Publication was not found for this business." });
    if (job.status !== "failed") return res.status(409).json({ success: false, code: "publication_not_retryable", message: job.status === "unknown" ? "Meta's result is uncertain. Check the account before retrying to avoid a duplicate post." : `Only confirmed failed publications can be retried (current status: ${job.status}).` });
    const [updated] = await pool(req).execute("UPDATE social_publications SET status = 'queued', error_code = NULL, error_message = NULL, started_at = NULL, finished_at = NULL, updated_at = UTC_TIMESTAMP() WHERE id = ? AND business_id = ? AND status = 'failed'", [id, business]);
    if (!updated.affectedRows) return res.status(409).json({ success: false, code: "publication_not_retryable", message: "This publication has already changed state." });
    const [freshRows] = await pool(req).execute("SELECT * FROM social_publications WHERE id = ? AND business_id = ? LIMIT 1", [id, business]);
    await publishAccountJob(freshRows[0], pool(req));
    const [result] = await pool(req).execute("SELECT id, connection_id, platform, status, scheduled_at, meta_post_id, permalink, error_code, error_message, created_at, updated_at FROM social_publications WHERE id = ? AND business_id = ? LIMIT 1", [id, business]);
    return res.json({ success: true, data: result[0] });
  } catch (error) { return jsonError(res, error); }
}

export async function getSocialPermissions(req, res) {
  try {
    const [rows] = await pool(req).execute("SELECT role, can_view, can_reply, can_publish, can_delete FROM social_role_permissions WHERE business_id = ? ORDER BY role", [businessId(req)]);
    return res.json({ success: true, data: rows });
  } catch (error) { return jsonError(res, error); }
}
export async function setSocialPermissions(req, res) {
  try {
    const business = businessId(req);
    const roleName = String(req.body?.role || "");
    const allowedRoles = ["counsellor", "processing_officer", "staff"];
    if (!allowedRoles.includes(roleName)) return res.status(400).json({ success: false, code: "invalid_role", message: "Role is not configurable for Social access." });
    const flags = ["view", "reply", "publish", "delete"].map((key) => req.body?.[key] ? 1 : 0);
    if (flags.slice(1).some(Boolean) && !flags[0]) return res.status(400).json({ success: false, code: "view_required", message: "View permission must be enabled before other Social permissions." });
    await pool(req).execute("INSERT INTO social_role_permissions (business_id, role, can_view, can_reply, can_publish, can_delete, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE can_view = VALUES(can_view), can_reply = VALUES(can_reply), can_publish = VALUES(can_publish), can_delete = VALUES(can_delete), updated_by = VALUES(updated_by)", [business, roleName, ...flags, req.user.id]);
    return res.json({ success: true, data: { role: roleName, view: !!flags[0], reply: !!flags[1], publish: !!flags[2], delete: !!flags[3] } });
  } catch (error) { return jsonError(res, error); }
}

export function verifySocialWebhook(req, res) {
  if (String(req.query["hub.mode"] || "") === "subscribe" && String(req.query["hub.verify_token"] || "") === String(process.env.META_WEBHOOK_VERIFY_TOKEN || "")) return res.status(200).send(String(req.query["hub.challenge"] || ""));
  return res.sendStatus(403);
}
export async function receiveSocialWebhook(req, res) {
  if (!verifyMetaWebhookSignature(req.rawBody, req.get("x-hub-signature-256"))) return res.status(401).json({ success: false, code: "invalid_signature", message: "Invalid Meta webhook signature." });
  const payload = req.body || {};
  const object = String(payload.object || "");
  if (!Array.isArray(payload.entry) || !["page", "instagram"].includes(object)) return res.sendStatus(200);
  let stored = 0; let duplicates = 0; let ignored = 0;
  try {
    for (const entry of payload.entry) {
      const accountId = String(entry.id || "");
      const platform = object === "instagram" ? "instagram" : "facebook";
      const changes = Array.isArray(entry.changes) ? entry.changes : [];
      for (const change of changes) {
        const expectedField = platform === "facebook" ? "feed" : "comments";
        if (change?.field !== expectedField) { ignored += 1; continue; }
        const matches = [];
        for (const tenant of await listActiveTenants()) {
          const tenantPool = await getTenantPool(tenant);
          try {
            const [connections] = await tenantPool.execute(
              `SELECT id, tenant_id, business_id FROM meta_connections WHERE ${platform === "instagram" ? "instagram_account_id" : "page_id"} = ? AND connection_status IN ('connected','reauthorization_required') LIMIT 2`, [accountId],
            );
            for (const connection of connections) matches.push({ tenantPool, connection });
          } catch (error) {
            if (error?.code !== "ER_NO_SUCH_TABLE") throw error;
          }
        }
        if (matches.length !== 1) { ignored += 1; continue; }
        const { tenantPool, connection } = matches[0];
        const key = webhookEventKey(platform, accountId, change);
        const [insert] = await tenantPool.execute("INSERT IGNORE INTO social_webhook_events (business_id, connection_id, platform, account_id, event_key, field, payload_json, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())", [connection.business_id, connection.id, platform, accountId, key, expectedField, JSON.stringify(change)]);
        if (insert.affectedRows) {
          stored += 1;
          sseManager.sendToBusiness(connection.tenant_id, connection.business_id, {
            type: "social_update",
            businessId: Number(connection.business_id),
            connectionId: Number(connection.id),
            platform,
            accountId,
            field: expectedField,
            value: change.value || null,
          });
        } else duplicates += 1;
      }
    }
    console.info("Social Meta webhook handled:", { object, stored, duplicates, ignored });
    return res.sendStatus(200);
  } catch (error) {
    console.error("Social Meta webhook persistence failed:", error?.code || "database error");
    return res.status(503).json({ success: false, code: "webhook_storage_failed", message: "Social webhook event could not be saved." });
  }
}

let publishTimer;
let publishRunning = false;
const socialSchemaWarnings = new Set();
export function startSocialPublishWorker(listTenants, getPool) {
  if (publishTimer) return;
  publishTimer = setInterval(async () => {
    if (publishRunning) return;
    publishRunning = true;
    try {
      for (const tenant of await listTenants()) {
        try {
          const tenantPool = await getPool(tenant);
          const [jobs] = await tenantPool.execute("SELECT * FROM social_publications WHERE status = 'scheduled' AND scheduled_at <= UTC_TIMESTAMP() ORDER BY scheduled_at LIMIT 20");
          socialSchemaWarnings.delete(Number(tenant.id));
          for (const job of jobs) await publishAccountJob(job, tenantPool);
        } catch (error) {
          if (error?.code === "ER_NO_SUCH_TABLE") {
            const tenantId = Number(tenant.id);
            if (!socialSchemaWarnings.has(tenantId)) {
              socialSchemaWarnings.add(tenantId);
              console.warn("Social schedule worker skipped tenant: apply migrations/20261224_social_module.sql.", { tenantId });
            }
            continue;
          }
          console.error("Social schedule worker tenant failed:", { tenantId: Number(tenant.id), code: error?.code || "database error" });
        }
      }
    } catch (error) { console.error("Social schedule worker failed:", error?.code || "database error"); }
    finally { publishRunning = false; }
  }, 10_000);
  publishTimer.unref?.();
}

router.get("/webhook", verifySocialWebhook);
router.post("/webhook", receiveSocialWebhook);
router.use(auth);
router.get("/accounts", listSocialAccounts);
router.post("/accounts/refresh", refreshSocialAccounts);
router.get("/permissions", role("admin"), getSocialPermissions);
router.put("/permissions", role("admin"), setSocialPermissions);
router.get("/accounts/:accountId/posts", listSocialPosts);
router.put("/accounts/:accountId/posts/:postId", editSocialPost);
router.delete("/accounts/:accountId/posts/:postId", deleteSocialPost);
router.get("/accounts/:accountId/posts/:postId/comments", listSocialComments);
router.post("/accounts/:accountId/posts/:postId/comments", createSocialPostComment);
router.post("/accounts/:accountId/posts/:postId/like", likeSocialPost);
router.post("/accounts/:accountId/comments/:commentId/replies", replySocialComment);
router.patch("/accounts/:accountId/comments/:commentId/hide", hideSocialComment);
router.patch("/accounts/:accountId/comments/:commentId/unhide", unhideSocialComment);
router.delete("/accounts/:accountId/comments/:commentId", deleteSocialComment);
router.post("/media", requirePublishPermission, upload.fields([{ name: "file", maxCount: 1 }, { name: "files", maxCount: 10 }]), uploadSocialMedia);
router.post("/posts", publishSocialPosts);
router.get("/publications", listSocialPublications);
router.post("/publications/:publicationId/retry", retrySocialPublication);
export default router;

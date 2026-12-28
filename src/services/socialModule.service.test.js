import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { verifyMetaWebhookSignature } from "./metaLeadAds.service.js";
import { getScopedSocialConnection, loadInstagramPostMedia, normalizeInstagramMedia, normalizeSocialComment, socialCapabilities, socialError, webhookEventKey } from "./socialModule.service.js";

test("Social account lookup always scopes by session business", async () => {
  const calls = [];
  const pool = { execute: async (sql, params) => {
    calls.push({ sql, params });
    return [[{ id: 9, business_id: 21, instagram_account_id: "ig-4" }]];
  } };
  await getScopedSocialConnection(pool, 21, 9, "instagram");
  assert.match(calls[0].sql, /id = \? AND business_id = \?/);
  assert.deepEqual(calls[0].params, [9, 21]);
  await getScopedSocialConnection(pool, 22, 9, "facebook");
  assert.deepEqual(calls[1].params, [9, 22]);
});

test("Social lookup rejects accounts that do not belong to the business", async () => {
  const pool = { execute: async (_sql, params) => params[1] === 30 ? [[{ id: 2, business_id: 30 }]] : [[]] };
  assert.equal(await getScopedSocialConnection(pool, 31, 2, "facebook"), null);
  assert.equal(await getScopedSocialConnection(pool, 30, 2, "instagram"), null);
});

test("Meta social webhook signature accepts only correctly signed raw bytes", () => {
  const prior = process.env.META_APP_SECRET;
  process.env.META_APP_SECRET = "synthetic-test-secret";
  try {
    const raw = Buffer.from(JSON.stringify({ object: "page", entry: [{ id: "synthetic-page" }] }));
    const valid = `sha256=${createHmac("sha256", process.env.META_APP_SECRET).update(raw).digest("hex")}`;
    assert.equal(verifyMetaWebhookSignature(raw, valid), true);
    assert.equal(verifyMetaWebhookSignature(raw, `${valid.slice(0, -1)}0`), false);
    assert.equal(verifyMetaWebhookSignature(Buffer.from("different"), valid), false);
  } finally {
    if (prior === undefined) delete process.env.META_APP_SECRET;
    else process.env.META_APP_SECRET = prior;
  }
});

test("Social webhook event keys deduplicate identical changes and distinguish new comments", () => {
  const first = { field: "comments", value: { id: "comment-1", text: "synthetic" } };
  assert.equal(webhookEventKey("instagram", "ig-1", first), webhookEventKey("instagram", "ig-1", first));
  assert.notEqual(webhookEventKey("instagram", "ig-1", first), webhookEventKey("instagram", "ig-2", first));
});

test("Instagram comments without replies normalize to an empty reply list", () => {
  assert.deepEqual(normalizeSocialComment({ id: "ig-comment-1", text: "Synthetic comment", username: "sample_user", timestamp: "2026-12-24T08:00:00+00:00" }, "instagram"), {
    id: "ig-comment-1",
    message: "Synthetic comment",
    from: { name: "sample_user" },
    created_time: "2026-12-24T08:00:00+00:00",
    parent_id: null,
    is_hidden: false,
    replies: [],
    capabilities: [],
  });
});

test("Instagram carousel albums normalize every child image and video for the grid and preview", () => {
  assert.deepEqual(normalizeInstagramMedia({
    media_type: "CAROUSEL_ALBUM",
    children: { data: [
      { id: "photo-1", media_type: "IMAGE", media_url: "https://example.test/one.jpg" },
      { id: "video-2", media_type: "VIDEO", media_url: "https://example.test/two.mp4", thumbnail_url: "https://example.test/two.jpg" },
    ] },
  }), [
    { url: "https://example.test/one.jpg", type: "IMAGE", thumbnail_url: "https://example.test/one.jpg", permalink: null },
    { url: "https://example.test/two.mp4", type: "VIDEO", thumbnail_url: "https://example.test/two.jpg", permalink: null },
  ]);
  assert.deepEqual(normalizeInstagramMedia({ media_type: "IMAGE", media_url: "https://example.test/single.jpg" }), [
    { url: "https://example.test/single.jpg", type: "IMAGE", thumbnail_url: null },
  ]);
  assert.deepEqual(normalizeInstagramMedia({ media_type: "IMAGE" }), []);
});

test("Instagram carousel fetch loads all children when the media list omits nested children", async () => {
  const calls = [];
  const media = await loadInstagramPostMedia({ id: "album-1", media_type: "CAROUSEL_ALBUM", media_url: "https://example.test/cover.jpg" }, "test-token", async (path, options) => {
    calls.push({ path, options });
    return { data: [
      { id: "child-1", media_type: "IMAGE", media_url: "https://example.test/one.jpg" },
      { id: "child-2", media_type: "IMAGE", media_url: "https://example.test/two.jpg" },
      { id: "child-3", media_type: "VIDEO", media_url: "https://example.test/three.mp4", thumbnail_url: "https://example.test/three.jpg" },
    ] };
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "album-1/children");
  assert.equal(calls[0].options.accessToken, "test-token");
  assert.equal(media.length, 3);
  assert.deepEqual(media.map((item) => item.url), [
    "https://example.test/one.jpg",
    "https://example.test/two.jpg",
    "https://example.test/three.mp4",
  ]);
});

test("Instagram carousel keeps embedded children without an extra Graph request", async () => {
  let requested = false;
  const media = await loadInstagramPostMedia({
    id: "album-2",
    media_type: "CAROUSEL_ALBUM",
    children: { data: [
      { media_type: "IMAGE", media_url: "https://example.test/one.jpg" },
      { media_type: "IMAGE", media_url: "https://example.test/two.jpg" },
    ] },
  }, "test-token", async () => { requested = true; return { data: [] }; });
  assert.equal(requested, false);
  assert.equal(media.length, 2);
});

test("Facebook comment normalization preserves author IDs and sticker attachments", () => {
  const comment = normalizeSocialComment({
    id: "fb-comment-1",
    message: "",
    from: { id: "synthetic-author-1" },
    attachment: { media_type: "photo", url: "https://example.test/sticker.png", media: { image: { src: "https://example.test/sticker.png" } } },
  }, "facebook", { reply: true, delete: true });
  assert.equal(comment.from.id, "synthetic-author-1");
  assert.equal(comment.attachment.media.image.src, "https://example.test/sticker.png");
  assert.deepEqual(comment.capabilities, ["reply", "hide", "unhide", "delete"]);
});

test("capabilities and Graph error mappings respect platform and error class", () => {
  assert.deepEqual(socialCapabilities("instagram", { reply: true, publish: true, delete: true }, {}), ["view", "delete_post"]);
  assert.deepEqual(socialCapabilities("facebook", { reply: true, delete: true, publish: true }, { permalink: "https://example.test/post" }), ["view", "reply", "delete", "like", "edit_post", "delete_post", "publish", "share_link"]);
  assert.deepEqual(socialCapabilities("instagram", {}, { permalink: "https://example.test/post" }), ["view", "share_link"]);
  assert.equal(socialCapabilities("facebook", { reply: true }, { permalink: "https://example.test/post" }).includes("like"), true);
  assert.equal(socialError({ metaCode: 190 }).code, "token_expired");
  assert.equal(socialError({ metaCode: 200 }).code, "missing_permission");
  assert.equal(socialError({ httpStatus: 429 }).code, "rate_limited");
  assert.equal(socialError({ metaCode: 100 }).code, "content_not_found");
  assert.deepEqual(socialError({ isMetaTransportError: true }), {
    status: 503,
    code: "meta_unreachable",
    message: "Could not reach Meta. Check the server network connection and try again.",
  });
  assert.equal(socialError({ code: "ER_NO_SUCH_TABLE" }).code, "social_backend_error");
  assert.equal(socialError({ isMetaGraphError: true, message: "Invalid field" }).message, "Invalid field");
});

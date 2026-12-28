import { createHash } from "node:crypto";
import { decryptMetaToken, graphRequest } from "./metaLeadAds.service.js";

export function socialError(error, { operation = "unknown", platform = "facebook" } = {}) {
  const code = Number(error?.metaCode);
  if (error?.code === "facebook_media_format_unsupported") return { status: 400, code: "facebook_media_format_unsupported", message: String(error.message || "Facebook supports one video per post or a photo carousel; mixed photo and video posts are not supported.").slice(0, 300) };
  if (error?.isMetaTransportError && error?.networkCode === "ENOTFOUND") return { status: 503, code: "meta_dns_unavailable", message: "The backend could not resolve graph.facebook.com. Check DNS and outbound network access on the backend machine, then retry." };
  if (error?.isMetaTransportError && (["UND_ERR_CONNECT_TIMEOUT", "ETIMEDOUT", "23"].includes(String(error?.networkCode)) || error?.cause?.name === "TimeoutError")) return {
    status: 503,
    code: "meta_connection_timeout",
    message: `The request to Meta timed out${error?.socialStage ? ` during ${error.socialStage}` : ""}. The backend now allows more time for media uploads. Check that the media URL is publicly reachable over HTTPS and retry. If the publication is marked unknown, check the Page before retrying to avoid a duplicate.`,
  };
  if (error?.isMetaTransportError && ["UND_ERR_SOCKET", "ECONNRESET"].includes(error?.networkCode)) return {
    status: 503,
    code: "meta_connection_interrupted",
    message: `The connection to Meta was interrupted${error?.socialStage ? ` during ${error.socialStage}` : ""}. Meta may have received the upload; check the Page before retrying to avoid a duplicate.`,
  };
  if (error?.isMetaTransportError) return { status: 503, code: "meta_unreachable", message: "Could not reach Meta. Check the server network connection and try again." };
  if (code === 190) return { status: 401, code: "token_expired", message: "Meta authorization expired or was revoked. Reconnect this account." };
  if (platform === "instagram" && code === 9007) return {
    status: 502,
    code: "instagram_media_not_ready",
    message: "Instagram could not publish this media container because its media ID was not available. The container must reach FINISHED before publishing; verify that Meta can fetch the public HTTPS media URL and retry.",
  };
  if (platform === "instagram" && code === 36003) return {
    status: 422,
    code: "instagram_aspect_ratio_unsupported",
    message: "Instagram rejected this file because its aspect ratio is unsupported. Use a standard Instagram photo crop or a vertical 9:16 video for a Reel, then upload it again. If Facebook was selected too, check its publication status before retrying.",
  };
  if (code === -2 && Number(error?.metaSubcode) === 2207003) return {
    status: 502,
    code: "meta_media_processing_timeout",
    message: `Meta timed out while processing media${error?.socialStage ? ` during ${error.socialStage}` : ""}. Check that the uploaded file's HTTPS URL is publicly reachable by Meta and responds quickly. Try a smaller or re-encoded file, then retry.`,
  };
  if ([10, 200, 294].includes(code)) {
    const stage = error?.socialStage ? ` (failed during ${error.socialStage})` : "";
    const message = platform === "instagram"
      ? `Meta denied Instagram ${operation === "publish" ? "publishing" : "content access"}${stage} (error ${code}). Check that this Instagram account is eligible for the connected publishing flow and that its required Instagram permissions are enabled and granted. Reconnect the account after correcting the Meta app permission setup.`
      : operation === "publish"
      ? `Meta denied Facebook publishing${stage}. Publishing needs pages_manage_posts, pages_read_engagement, and pages_show_list on the Page token, plus the signed-in profile's CREATE_CONTENT Page task. Error ${code} does not identify which grant is missing. Enable the permissions in Meta Login for Business, verify Page access, then reconnect the Page.`
      : operation === "read"
        ? `Meta denied Facebook feed access${stage}. Reading Page feed content needs pages_read_engagement and pages_read_user_content, plus access to the Page. Confirm the app's Login for Business permission grant and the signed-in profile's Page access, then reconnect the Page.`
        : `Meta denied this Facebook Page action${stage} (error ${code}). Check the permission required for this action, the Page token grant, and the signed-in profile's Page access. Reconnect after correcting the Meta Login for Business permission setup.`;
    return { status: 403, code: "missing_permission", message };
  }
  if ([4, 17, 32, 613].includes(code) || Number(error?.httpStatus) === 429) return { status: 429, code: "rate_limited", message: "Meta rate limited this request. Try again later." };
  if (code === 100 || code === 803 || Number(error?.httpStatus) === 404) {
    const detail = String(error?.message || "The requested Meta content no longer exists or is unavailable.").replace(/access_token\s*[=:]\s*[^\s&,]+/gi, "access_token=[redacted]").slice(0, 260);
    return { status: 404, code: "content_not_found", message: code ? `Meta error ${code}: ${detail}` : detail };
  }
  if (error?.isMetaGraphError || Number(error?.httpStatus) > 0) {
    const detail = String(error?.message || "Meta could not complete the request.").replace(/access_token\s*[=:]\s*[^\s&,]+/gi, "access_token=[redacted]").slice(0, 300);
    if (code === 2) {
      const stage = error?.socialStage ? ` during ${error.socialStage}` : "";
      return { status: 502, code: "meta_request_failed", message: `Meta returned a temporary Graph API error${stage} (error 2): ${detail} Retry once; if it repeats, use the server log's fbtrace_id when checking Meta status or support.` };
    }
    return { status: 502, code: "meta_request_failed", message: code ? `Meta error ${code}: ${detail}` : detail };
  }
  return { status: 500, code: "social_backend_error", message: "The Social request failed inside the backend. Check the server log for its error code." };
}

export function socialCapabilities(platform, permissions = {}, post = {}) {
  const caps = ["view"];
  const instagramComments = platform === "instagram" && permissions.instagram_comments === true;
  const commentsSupported = platform === "facebook" || instagramComments;
  const instagramPublish = platform === "instagram" && permissions.instagram_publish === true;
  if (permissions.reply && commentsSupported) caps.push("reply");
  if (permissions.delete && commentsSupported) caps.push("delete");
  if (platform === "facebook" && permissions.reply && post.can_like !== false) caps.push("like");
  if (platform === "facebook" && permissions.publish) caps.push("edit_post");
  if (permissions.delete) caps.push("delete_post");
  if (permissions.publish && (platform === "facebook" || instagramPublish)) caps.push("publish");
  if (post.permalink) caps.push("share_link");
  return caps;
}

export function normalizeSocialComment(comment, platform, permissions = {}) {
  const replyData = platform === "instagram"
    ? comment.replies?.data || comment.replies
    : comment.comments?.data || comment.replies;
  const replies = Array.isArray(replyData)
    ? replyData.map((reply) => normalizeSocialComment(reply, platform, permissions))
    : [];
  if (platform === "instagram") {
    return {
      id: comment.id,
      message: comment.text || "",
      from: { name: comment.username || comment.from?.username || "Instagram user" },
      created_time: comment.timestamp || null,
      parent_id: comment.parent_id || null,
      is_hidden: Boolean(comment.hidden),
      replies,
      capabilities: [
        ...(permissions.instagram_comments && permissions.reply ? ["reply", "hide", "unhide"] : []),
        ...(permissions.instagram_comments && permissions.delete ? ["delete"] : []),
      ],
    };
  }
  // Meta's Page comment payloads can expose author data in either a `from`
  // object or flattened fields. Keep the available identity in one shape for
  // the feed; do not invent a name when Meta withholds it.
  const rawAuthor = comment.from && typeof comment.from === "object" ? comment.from : {};
  const authorId = rawAuthor.id || comment.from_id || comment.author?.id || null;
  const authorName = rawAuthor.name || rawAuthor.username || comment.from_name || comment.author?.name || comment.user?.name || null;
  return {
    ...comment,
    from: { ...rawAuthor, ...(authorId ? { id: String(authorId) } : {}), ...(authorName ? { name: String(authorName) } : {}) },
    capabilities: [
      ...(permissions.reply ? ["reply", "hide", "unhide"] : []),
      ...(permissions.delete ? ["delete"] : []),
    ],
    replies,
  };
}

export async function getScopedSocialConnection(pool, businessId, connectionId, platform = null) {
  const id = Number(connectionId);
  const business = Number(businessId);
  if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(business) || business < 1) return null;
  const [rows] = await pool.execute(
    `SELECT id, tenant_id, business_id, page_id, page_name, instagram_account_id, instagram_account_name,
            page_token_encrypted, connection_status, token_expires_at
       FROM meta_connections
      WHERE id = ? AND business_id = ? AND connection_status = 'connected' LIMIT 1`, [id, business],
  );
  const row = rows[0];
  if (!row || (platform === "instagram" && !row.instagram_account_id)) return null;
  return row;
}

export function accountToken(connection) {
  if (!connection?.page_token_encrypted) {
    const error = new Error("Account token is unavailable.");
    error.metaCode = 190;
    throw error;
  }
  return decryptMetaToken(connection.page_token_encrypted);
}

export function normalizeInstagramMedia(row) {
  if (String(row?.media_type || "").toUpperCase() === "CAROUSEL_ALBUM" && Array.isArray(row.children?.data)) {
    return row.children.data.map((child) => ({
      url: child.media_url || null,
      type: child.media_type || "image",
      thumbnail_url: child.thumbnail_url || child.media_url || null,
      permalink: child.permalink || null,
    }));
  }
  if (row?.media_url) return [{ url: row.media_url, type: row.media_type || "image", thumbnail_url: row.thumbnail_url || null }];
  if (row?.thumbnail_url) return [{ url: null, type: row.media_type || "image", thumbnail_url: row.thumbnail_url }];
  return [];
}

export async function loadInstagramPostMedia(row, accessToken, request = graphRequest) {
  if (String(row?.media_type || "").toUpperCase() !== "CAROUSEL_ALBUM") return normalizeInstagramMedia(row);

  let children = Array.isArray(row.children?.data) ? row.children.data : [];
  // Some Graph API versions omit the nested children field from /media even
  // when it is requested. Read the documented children edge for carousel
  // albums so the grid and preview receive the full media list.
  if (children.length < 2 && row.id) {
    try {
      const result = await request(`${encodeURIComponent(row.id)}/children`, {
        accessToken,
        params: { fields: "id,media_type,media_url,thumbnail_url,permalink", limit: 10 },
      });
      if (Array.isArray(result?.data) && result.data.length > children.length) children = result.data;
    } catch {
      // Preserve any children already returned with the parent if the fallback
      // edge is unavailable; a failed child lookup should not hide the post.
    }
  }
  return normalizeInstagramMedia({ ...row, children: { data: children } });
}

export async function fetchSocialPosts(connection, platform, query = {}, permissions = {}) {
  const accessToken = accountToken(connection);
  const limit = Math.max(1, Math.min(100, Number(query.limit) || 25));
  const after = String(query.after || "");
  let result;
  if (platform === "instagram") {
    result = await graphRequest(`${encodeURIComponent(connection.instagram_account_id)}/media`, {
      accessToken,
      params: { fields: "id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count,children{id,media_type,media_url,thumbnail_url,permalink}", limit, after },
    });
  } else {
    result = await graphRequest(`${encodeURIComponent(connection.page_id)}/feed`, {
      accessToken,
      params: {
        fields: "id,message,created_time,permalink_url,full_picture,attachments{media{image{src},source},type,url,target{id},subattachments{media{image{src},source},type,url,target{id}}},shares,is_published,likes.limit(0).summary(true),reactions.limit(0).summary(true),comments.limit(0).summary(true)",
        limit, after, since: query.since, until: query.until,
      },
    });
  }
  const search = String(query.search || "").trim().toLocaleLowerCase();
  const posts = (await Promise.all((result.data || []).map(async (row) => {
    const post = platform === "instagram" ? {
      id: row.id, platform, text: row.caption || "", created_at: row.timestamp,
      permalink: row.permalink || null, media_type: row.media_type || null,
      media: await loadInstagramPostMedia(row, accessToken),
      counts: { reactions: Number(row.like_count || 0), likes: Number(row.like_count || 0), comments: Number(row.comments_count || 0), shares: null },
      can_like: false,
    } : {
      id: row.id, platform, text: row.message || "", created_at: row.created_time,
      permalink: row.permalink_url || null, media_type: row.attachments?.data?.[0]?.type || null,
      // For Facebook carousel attachments, the parent attachment represents the
      // album cover and is also repeated as the first subattachment. Use the
      // child list as the carousel media so the first image is rendered once.
      media: await Promise.all((row.attachments?.data || []).flatMap((attachment) => {
        const children = attachment.subattachments?.data || [];
        return children.length ? children : [attachment];
      }).map(async (attachment) => {
        const type = String(attachment.type || "").toLowerCase();
        const isVideo = type.includes("video") || Boolean(attachment.target?.id && attachment.media?.image?.src);
        if (!isVideo && attachment.media?.image?.src) return { url: attachment.media.image.src, type: attachment.type || "image", thumbnail_url: attachment.media.image.src };
        if (!isVideo) return null;

        let source = attachment.media?.source || null;
        const videoId = attachment.target?.id || null;
        if (!source && videoId) {
          try {
            const video = await graphRequest(encodeURIComponent(videoId), { accessToken, params: { fields: "id,source,picture" } });
            source = video.source || null;
            if (video.picture && !attachment.media?.image?.src) attachment.media = { ...attachment.media, image: { src: video.picture } };
          } catch {
            // Keep the post and its permalink available; the UI can fall back to Facebook's public video embed.
          }
        }
        return { url: source, type: attachment.type || "video", thumbnail_url: attachment.media?.image?.src || row.full_picture || null };
      })).then((items) => items.filter(Boolean)),
      counts: { reactions: Number(row.reactions?.summary?.total_count || 0), likes: Number(row.likes?.summary?.total_count || 0), comments: Number(row.comments?.summary?.total_count || 0), shares: row.shares ? Number(row.shares.count || 0) : 0 },
      can_like: row.likes?.summary?.can_like !== false,
    };
    post.capabilities = socialCapabilities(platform, permissions, post);
    return post;
  }))).filter((post) => !search || `${post.text} ${post.id}`.toLocaleLowerCase().includes(search));
  return { posts, paging: { after: result.paging?.cursors?.after || null, has_more: Boolean(result.paging?.next) } };
}

export function webhookEventKey(platform, accountId, change) {
  const canonical = (value) => Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === "object"
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]))
      : value;
  return createHash("sha256").update(JSON.stringify([platform, accountId, canonical(change)])).digest("hex");
}

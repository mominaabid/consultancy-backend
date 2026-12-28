import { timingSafeEqual } from "node:crypto";
import { listActiveTenants, getTenantPool } from "../config/tenantDatabase.js";
import { verifyMetaWebhookSignature } from "../services/metaLeadAds.service.js";

const configuredPhoneNumberId = () => String(process.env.WHATSAPP_PHONE_NUMBER_ID || "").trim();
const configuredWhatsAppBusinessAccountId = () => String(process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || "").trim();
const configuredBusinessId = () => Number(process.env.WHATSAPP_BUSINESS_ID || process.env.DEFAULT_BUSINESS_ID || 1);

function secureTokenEqual(provided, expected) {
  const left = Buffer.from(String(provided || ""));
  const right = Buffer.from(String(expected || ""));
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

export function verifyWhatsAppWebhook(req, res) {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode === "subscribe" && secureTokenEqual(token, process.env.WHATSAPP_VERIFY_TOKEN)) {
    return res.status(200).type("text/plain").send(String(challenge || ""));
  }
  return res.sendStatus(403);
}

function messageBody(message) {
  const type = String(message?.type || "unknown").toLowerCase();
  if (type === "text") return String(message.text?.body || "").trim();
  if (type === "button") return String(message.button?.text || "").trim();
  if (type === "interactive") {
    return String(message.interactive?.button_reply?.title || message.interactive?.list_reply?.title || "").trim();
  }
  if (["image", "video", "document"].includes(type)) {
    const caption = String(message[type]?.caption || "").trim();
    return caption || `[${type} message]`;
  }
  if (type === "location") {
    const location = message.location || {};
    const parts = [location.name, location.address, location.latitude, location.longitude].filter((value) => value !== undefined && value !== null && String(value).trim());
    return parts.length ? `[location] ${parts.join(", ")}` : "[location message]";
  }
  if (type === "contacts") return "[contact card]";
  return `[${type} message]`;
}

function canonicalPhone(value) {
  const digits = String(value || "").replace(/\D/g, "");
  return digits ? `+${digits}` : "";
}

function eventMessageTime(timestamp) {
  const seconds = Number(timestamp);
  const date = Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : new Date();
  return date.toISOString().slice(0, 19).replace("T", " ");
}

export async function findEducatiaBusiness() {
  const businessId = configuredBusinessId();
  if (!Number.isSafeInteger(businessId) || businessId <= 0) throw new Error("WhatsApp business mapping is not configured.");
  const matches = [];
  for (const tenant of await listActiveTenants()) {
    const pool = await getTenantPool(tenant);
    try {
      const [rows] = await pool.execute(
        "SELECT id,business_name FROM businesses WHERE id = ? AND status = 'active' AND LOWER(TRIM(business_name)) = 'educatia' LIMIT 1",
        [businessId],
      );
      if (rows[0]) matches.push({ tenant, pool, businessId: Number(rows[0].id) });
    } catch (error) {
      if (error.code === "ER_NO_SUCH_TABLE") continue;
      throw error;
    }
  }
  if (matches.length !== 1) throw new Error("Could not uniquely resolve the active Educatia business for this WhatsApp number.");
  return matches[0];
}

export async function saveIncomingMessage(pool, businessId, phoneNumberId, senderPhone, senderName, message, body) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const messageTime = eventMessageTime(message.timestamp);
    const [dedupe] = await connection.execute(
      `INSERT IGNORE INTO whatsapp_inbound_messages
         (business_id, phone_number_id, message_id, sender_phone, message_body, message_created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [businessId, phoneNumberId, String(message.id), senderPhone, body, messageTime],
    );
    if (!dedupe.affectedRows) {
      await connection.commit();
      return "duplicate";
    }

    await connection.execute(
      `INSERT IGNORE INTO whatsapp_sender_queries (business_id, phone_number_id, sender_phone, query_id)
       VALUES (?, ?, ?, NULL)`,
      [businessId, phoneNumberId, senderPhone],
    );
    const [[senderQuery]] = await connection.execute(
      `SELECT query_id FROM whatsapp_sender_queries
        WHERE business_id = ? AND phone_number_id = ? AND sender_phone = ? FOR UPDATE`,
      [businessId, phoneNumberId, senderPhone],
    );

    let queryId = senderQuery?.query_id || null;
    if (queryId) {
      const [[query]] = await connection.execute(
        "SELECT id,is_deleted FROM online_queries WHERE id = ? AND business_id = ? LIMIT 1 FOR UPDATE",
        [queryId, businessId],
      );
      if (!query || Number(query.is_deleted)) queryId = null;
    }

    if (!queryId) {
      const displayName = String(senderName || senderPhone).trim().slice(0, 100) || senderPhone;
      const [created] = await connection.execute(
        `INSERT INTO online_queries
         (business_id,name,email,phone,message,source,status,is_deleted,created_at,updated_at)
         VALUES (?,?, '',?,?,'WhatsApp','new',0,?,?)`,
        [businessId, displayName, senderPhone, body, messageTime, messageTime],
      );
      queryId = created.insertId;
      await connection.execute(
        `UPDATE whatsapp_sender_queries SET query_id = ?
          WHERE business_id = ? AND phone_number_id = ? AND sender_phone = ?`,
        [queryId, businessId, phoneNumberId, senderPhone],
      );
    } else {
      await connection.execute(
        `UPDATE online_queries
            SET message = CONCAT(COALESCE(message,''), CASE WHEN COALESCE(message,'') = '' THEN '' ELSE '\n\n' END, ?),
                status = 'new',
                reviewed_by = NULL,
                reviewed_at = NULL,
                updated_at = ?
          WHERE id = ? AND business_id = ? AND is_deleted = 0`,
        [body, messageTime, queryId, businessId],
      );
    }
    await connection.execute(
      "UPDATE whatsapp_inbound_messages SET query_id = ? WHERE business_id = ? AND message_id = ?",
      [queryId, businessId, String(message.id)],
    );
    await connection.commit();
    return senderQuery?.query_id && Number(senderQuery.query_id) === Number(queryId) ? "appended" : "saved";
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}

export function extractIncomingWhatsAppMessages(body, phoneNumberId = configuredPhoneNumberId(), wabaId = configuredWhatsAppBusinessAccountId()) {
  const incoming = [];
  let matchingMessagesEvent = false;
  for (const entry of Array.isArray(body?.entry) ? body.entry : []) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      const value = change?.value || {};
      if (wabaId && String(entry?.id || "") !== String(wabaId)) continue;
      if (change?.field !== "messages" || String(value.metadata?.phone_number_id || "") !== String(phoneNumberId)) continue;
      matchingMessagesEvent = true;
      const contacts = new Map((Array.isArray(value.contacts) ? value.contacts : []).map((contact) => [String(contact.wa_id || ""), String(contact.profile?.name || "").trim()]));
      for (const message of Array.isArray(value.messages) ? value.messages : []) {
        const phone = canonicalPhone(message?.from);
        const text = messageBody(message);
        if (!message?.id || !phone || !text) continue;
        incoming.push({ message, phone, name: contacts.get(String(message.from)) || "", text });
      }
    }
  }
  return { incoming, matchingMessagesEvent };
}

export async function receiveWhatsAppWebhook(req, res) {
  if (!verifyMetaWebhookSignature(req.rawBody, req.get("x-hub-signature-256"))) {
    console.warn("Meta WhatsApp webhook result:", JSON.stringify({ result: "error", reason: "invalid_signature" }));
    return res.status(401).json({ success: false, message: "Invalid WhatsApp webhook signature." });
  }
  if (!configuredPhoneNumberId()) {
    console.error("Meta WhatsApp webhook result:", JSON.stringify({ result: "error", reason: "phone_number_id_not_configured" }));
    return res.status(503).json({ success: false, message: "WhatsApp webhook is not configured." });
  }
  const { incoming, matchingMessagesEvent } = extractIncomingWhatsAppMessages(req.body);
  if (!incoming.length) {
    console.info("Meta WhatsApp webhook result:", JSON.stringify({ result: "ignored", reason: matchingMessagesEvent ? "messages_event_without_messages" : "no_matching_messages_event" }));
    return res.sendStatus(200);
  }
  try {
    const { pool, businessId } = await findEducatiaBusiness();
    let errors = 0;
    for (const item of incoming) {
      try {
        const result = await saveIncomingMessage(pool, businessId, configuredPhoneNumberId(), item.phone, item.name, item.message, item.text);
        console.info("Meta WhatsApp webhook result:", JSON.stringify({ result, businessId }));
      } catch (error) {
        errors += 1;
        console.error("Meta WhatsApp webhook result:", JSON.stringify({ result: "error", reason: error?.code || "message_persist_failed", businessId }));
      }
    }
    if (errors) return res.status(503).json({ success: false, message: "Some WhatsApp messages could not be safely stored." });
    return res.sendStatus(200);
  } catch (error) {
    console.error("Meta WhatsApp webhook result:", JSON.stringify({ result: "error", reason: error?.code || "business_lookup_failed" }));
    return res.status(503).json({ success: false, message: "WhatsApp messages could not be safely stored." });
  }
}

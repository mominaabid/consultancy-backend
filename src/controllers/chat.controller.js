import { sendChatNotificationEmail } from "../services/email.service.js";
import sseManager from "../utils/sseManager.js";
import { storeNotification } from "../utils/notificationHelper.js";
import rawDb from "../config/db.js";
import chatSocketManager from "../services/socket.service.js";
import { businessScope } from "../utils/businessScope.js";

async function getCounsellorId(userId) {
  const [rows] = await rawDb.query(
    "SELECT id FROM counsellors WHERE user_id = ? AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1",
    [userId],
  );
  return rows[0]?.id ?? null;
}

async function getUserIdFromCounsellorId(counsellorId) {
  const [rows] = await rawDb.query(
    "SELECT user_id FROM counsellors WHERE id = ? AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1",
    [counsellorId],
  );
  return rows[0]?.user_id ?? null;
}

const chatTenantColumnByPool = new WeakMap();
const chatMessageTenantColumnByPool = new WeakMap();
async function chatConversationsHasTenantId() {
  const tenantPool = rawDb.tenantContext?.db;
  if (!tenantPool || typeof tenantPool !== "object") return false;
  if (!chatTenantColumnByPool.has(tenantPool)) {
    const check = rawDb.query(
      `SELECT 1 FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'chat_conversations' AND column_name = 'tenant_id' LIMIT 1`,
    ).then(([rows]) => rows.length > 0).catch((error) => {
      chatTenantColumnByPool.delete(tenantPool);
      throw error;
    });
    chatTenantColumnByPool.set(tenantPool, check);
  }
  return chatTenantColumnByPool.get(tenantPool);
}

async function chatMessagesHasTenantId() {
  const tenantPool = rawDb.tenantContext?.db;
  if (!tenantPool || typeof tenantPool !== "object") return false;
  if (!chatMessageTenantColumnByPool.has(tenantPool)) {
    const check = rawDb.query(
      `SELECT 1 FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'chat_messages' AND column_name = 'tenant_id' LIMIT 1`,
    ).then(([rows]) => rows.length > 0).catch((error) => {
      chatMessageTenantColumnByPool.delete(tenantPool);
      throw error;
    });
    chatMessageTenantColumnByPool.set(tenantPool, check);
  }
  return chatMessageTenantColumnByPool.get(tenantPool);
}

// A student's lead can predate account creation or be a duplicate lead whose
// user_id was never linked. Resolve the assignment by the authenticated account
// first, then by its email within the same business, and prefer the latest
// assigned lead (an unassigned duplicate should not hide an existing assignment).
async function getStudentCounsellorAssignments(userId) {
  const [rows] = await rawDb.query(
    `SELECT DISTINCT student.id AS student_id, c.id AS counsellor_id,
            counsellor.name AS counsellor_name, student.name AS student_name,
            student.created_at AS student_created_at
       FROM users student
       JOIN leads l ON (l.user_id = student.id OR LOWER(TRIM(l.email)) = LOWER(TRIM(student.email)))
       JOIN counsellors c ON c.id = l.counsellor_id AND (c.is_deleted = 0 OR c.is_deleted IS NULL)
       JOIN users counsellor ON counsellor.id = c.user_id AND counsellor.is_deleted = 0
      WHERE student.id = ? AND student.is_deleted = 0
        AND l.is_deleted = 0 AND l.counsellor_id IS NOT NULL
        AND (student.business_id IS NULL OR l.business_id = student.business_id OR l.business_id IS NULL)
        AND l.id = (
          SELECT MAX(x.id) FROM leads x
           WHERE x.is_deleted = 0 AND x.counsellor_id IS NOT NULL
             AND (x.user_id = student.id OR LOWER(TRIM(x.email)) = LOWER(TRIM(student.email)))
             AND (student.business_id IS NULL OR x.business_id = student.business_id OR x.business_id IS NULL)
        )`,
    [userId],
  );
  return rows;
}

const asConversation = (row) => row && ({
  ...row,
  _id: Number(row.id),
  id: Number(row.id),
  student_id: Number(row.student_id),
  counsellor_id: Number(row.counsellor_id),
  student_unread: Number(row.student_unread || 0),
  counsellor_unread: Number(row.counsellor_unread || 0),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  is_currently_assigned: Boolean(row.is_currently_assigned),
});

const asMessage = (row) => ({
  ...row,
  _id: Number(row.id),
  id: Number(row.id),
  conversation_id: Number(row.conversation_id),
  sender_id: Number(row.sender_id),
  is_read: Boolean(row.is_read),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

async function conversationLeadIds(req, conversation) {
  const scope = businessScope(req, "l");
  const [rows] = await rawDb.query(
    `SELECT l.id FROM leads l
       LEFT JOIN users student ON student.id = ? AND student.is_deleted = 0
      WHERE l.is_deleted = 0 AND ${scope.sql}
        AND (l.user_id = ? OR (student.email IS NOT NULL AND LOWER(TRIM(l.email)) = LOWER(TRIM(student.email))))`,
    [conversation.student_id, ...scope.params, conversation.student_id],
  );
  return rows.map((row) => Number(row.id));
}

async function isConversationCurrentlyAssigned(req, conversation, role, userId) {
  if (role === "student") {
    const [rows] = await rawDb.query(
      `SELECT 1 FROM users student
       JOIN counsellors c ON c.id = ? AND (c.is_deleted = 0 OR c.is_deleted IS NULL)
       JOIN leads l
         ON (l.user_id = student.id OR LOWER(TRIM(l.email)) = LOWER(TRIM(student.email)))
        WHERE student.id = ? AND student.is_deleted = 0 AND l.counsellor_id = ? AND l.is_deleted = 0
          AND (student.business_id IS NULL OR l.business_id = student.business_id OR l.business_id IS NULL)
        LIMIT 1`,
      [conversation.counsellor_id, userId, conversation.counsellor_id],
    );
    return rows.length > 0;
  }
  if (role === "counsellor") {
    const counsellorId = await getCounsellorId(userId);
    if (!counsellorId || Number(conversation.counsellor_id) !== Number(counsellorId)) return false;
    const [rows] = await rawDb.query(
      `SELECT 1 FROM users student JOIN leads l
         ON (l.user_id = student.id OR LOWER(TRIM(l.email)) = LOWER(TRIM(student.email)))
        WHERE student.id = ? AND student.is_deleted = 0 AND l.counsellor_id = ? AND l.is_deleted = 0
          AND (student.business_id IS NULL OR l.business_id = student.business_id OR l.business_id IS NULL)
          AND l.id = (SELECT MAX(x.id) FROM leads x WHERE x.is_deleted = 0 AND x.counsellor_id IS NOT NULL
            AND (x.user_id = student.id OR LOWER(TRIM(x.email)) = LOWER(TRIM(student.email)))
            AND (student.business_id IS NULL OR x.business_id = student.business_id OR x.business_id IS NULL)) LIMIT 1`,
      [conversation.student_id, counsellorId],
    );
    return rows.length > 0;
  }
  return false;
}

export async function getOrSyncConversation(input) {
  const studentId = input.studentId ?? input.student_id;
  const counsellorId = input.counsellorId ?? input.counsellor_id;
  const studentName = input.studentName ?? input.student_name;
  const counsellorName = input.counsellorName ?? input.counsellor_name;
  const studentCreatedAt = input.studentCreatedAt ?? input.student_created_at;
  const hasTenantId = await chatConversationsHasTenantId();
  const tenantId = input.tenantId ?? rawDb.tenantContext?.id;
  if (hasTenantId && (tenantId == null || !Number.isSafeInteger(Number(tenantId)))) {
    throw new Error("Tenant ID is required to sync this chat conversation.");
  }
  const columns = hasTenantId
    ? "tenant_id, student_id, counsellor_id, student_name, counsellor_name, student_account_created_at, last_message, last_message_at"
    : "student_id, counsellor_id, student_name, counsellor_name, student_account_created_at, last_message, last_message_at";
  const valuesSql = hasTenantId ? "?, ?, ?, ?, ?, ?, '', COALESCE(?, CURRENT_TIMESTAMP)" : "?, ?, ?, ?, ?, '', COALESCE(?, CURRENT_TIMESTAMP)";
  const values = hasTenantId
    ? [Number(tenantId), studentId, counsellorId, studentName || "Student", counsellorName || "Counsellor", studentCreatedAt || null, studentCreatedAt || null]
    : [studentId, counsellorId, studentName || "Student", counsellorName || "Counsellor", studentCreatedAt || null, studentCreatedAt || null];
  await rawDb.query(
    `INSERT INTO chat_conversations (${columns})
     VALUES (${valuesSql})
     ON DUPLICATE KEY UPDATE student_name = VALUES(student_name), counsellor_name = VALUES(counsellor_name),
       student_account_created_at = COALESCE(VALUES(student_account_created_at), student_account_created_at)`,
    values,
  );
  const tenantClause = hasTenantId ? " AND tenant_id = ?" : "";
  const selectParams = hasTenantId ? [studentId, counsellorId, Number(tenantId)] : [studentId, counsellorId];
  const [rows] = await rawDb.query(
    `SELECT * FROM chat_conversations WHERE student_id = ? AND counsellor_id = ?${tenantClause} LIMIT 1`,
    selectParams,
  );
  return asConversation(rows[0]);
}

async function getAuthorizedConversation(req, conversationId, { allowAdmin = false } = {}) {
  const [rows] = await rawDb.query(
    `SELECT cc.*, c.business_id AS counsellor_business_id
       FROM chat_conversations cc
       LEFT JOIN counsellors c ON c.id = cc.counsellor_id
      WHERE cc.id = ? LIMIT 1`,
    [conversationId],
  );
  const conversation = rows[0];
  if (!conversation) return { error: { status: 404, message: "Conversation not found." } };
  if (req.user.businessId != null && Number(conversation.counsellor_business_id) !== Number(req.user.businessId)) {
    return { error: { status: 404, message: "Conversation not found." } };
  }
  const role = String(req.user.role || "").toLowerCase();
  let authorized = allowAdmin && ["admin", "super_admin"].includes(role);
  if (role === "student") authorized ||= Number(conversation.student_id) === Number(req.user.id);
  if (role === "counsellor") {
    const counsellorId = await getCounsellorId(req.user.id);
    authorized ||= Number(counsellorId) === Number(conversation.counsellor_id);
  }
  if (!authorized) return { error: { status: 403, message: "Access denied. You are not part of this conversation." } };
  return { conversation };
}

export async function sendMessage(req, res) {
  try {
    const { conversationId, content: rawContent } = req.body;
    const content = String(rawContent || "").trim();
    if (!conversationId || !content) return res.status(400).json({ message: "conversationId and content required." });
    const parsedId = Number(conversationId);
    if (!Number.isSafeInteger(parsedId) || parsedId < 1) return res.status(400).json({ message: "Invalid conversationId." });

    const { conversation, error } = await getAuthorizedConversation(req, parsedId);
    if (error) return res.status(error.status).json({ message: error.message });
    if (!(await isConversationCurrentlyAssigned(req, conversation, req.user.role, req.user.id))) {
      return res.status(403).json({ message: "Cannot send message: this counsellor/student is no longer assigned." });
    }

    const senderRole = String(req.user.role).toLowerCase();
    const isStudent = senderRole === "student";
    const recipientId = isStudent
      ? (await getUserIdFromCounsellorId(conversation.counsellor_id))
      : Number(conversation.student_id);
    if (!recipientId) return res.status(409).json({ message: "The other chat participant is unavailable." });

    const hasTenantId = await chatMessagesHasTenantId();
    const tenantId = req.tenant?.id ?? req.user.tenantId ?? rawDb.tenantContext?.id;
    if (hasTenantId && (!Number.isSafeInteger(Number(tenantId)) || Number(tenantId) < 1)) {
      return res.status(500).json({ message: "Tenant context is required to save this chat message." });
    }
    const messageColumns = hasTenantId
      ? "tenant_id, conversation_id, sender_id, sender_role, sender_name, content, type, is_read"
      : "conversation_id, sender_id, sender_role, sender_name, content, type, is_read";
    const messageValues = hasTenantId
      ? [Number(tenantId), parsedId, req.user.id, senderRole, req.user.name || "", content]
      : [parsedId, req.user.id, senderRole, req.user.name || "", content];
    const placeholders = hasTenantId ? "?, ?, ?, ?, ?, ?, 'text', 0" : "?, ?, ?, ?, ?, 'text', 0";

    const connection = await rawDb.getConnection();
    let message;
    try {
      await connection.beginTransaction();
      const [insert] = await connection.query(
        `INSERT INTO chat_messages (${messageColumns}) VALUES (${placeholders})`,
        messageValues,
      );
      const unreadColumn = isStudent ? "counsellor_unread" : "student_unread";
      await connection.query(
        `UPDATE chat_conversations SET last_message = ?, last_message_at = CURRENT_TIMESTAMP,
         ${unreadColumn} = ${unreadColumn} + 1 WHERE id = ?`,
        [content, parsedId],
      );
      const [saved] = await connection.query("SELECT * FROM chat_messages WHERE id = ?", [insert.insertId]);
      message = asMessage(saved[0]);
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }

    chatSocketManager.broadcastConversation(req.user.tenantId, parsedId, "new_message", { message });
    const preview = content.slice(0, 60);
    const notification = { conversationId: parsedId, senderName: req.user.name, senderRole, preview };
    chatSocketManager.sendUserEvent(req.user.tenantId, recipientId, "new_message_notification", notification);
    chatSocketManager.sendUserEvent(req.user.tenantId, req.user.id, "new_message_notification", { ...notification, isFromMe: true });

    const senderLabel = senderRole === "student" ? "Student" : senderRole === "counsellor" ? "Counsellor" : "Staff";
    const sseEvent = {
      type: "new_chat_message", message: `${senderLabel} ${req.user.name}: ${content}`,
      senderName: req.user.name, senderRole, conversationId: parsedId, preview, timestamp: new Date().toISOString(),
    };
    try { sseManager.sendToUser(recipientId, sseEvent); } catch (err) { console.error("Chat SSE notification failed:", err); }
    try {
      await storeNotification(recipientId, "chat_message", `New message from ${senderLabel} ${req.user.name}: ${preview}`, {
        conversationId: parsedId, senderName: req.user.name, senderRole, preview,
      });
    } catch (err) { console.error("Chat notification storage failed:", err); }
    try {
      const [recipients] = await rawDb.query("SELECT name, email FROM users WHERE id = ? AND is_deleted = 0 LIMIT 1", [recipientId]);
      if (recipients[0]?.email) await sendChatNotificationEmail({
        recipientName: recipients[0].name || "User", recipientEmail: recipients[0].email,
        senderName: req.user.name, senderRole, messagePreview: content, conversationId: parsedId,
      });
    } catch (err) { console.error("Chat email notification failed:", err); }
    return res.status(201).json(message);
  } catch (error) {
    console.error("sendMessage error:", error);
    return res.status(500).json({ message: error.message });
  }
}

export async function sendTyping(req, res) {
  try {
    const { conversationId, isTyping } = req.body;
    const parsedId = Number(conversationId);
    const { conversation, error } = await getAuthorizedConversation(req, parsedId);
    if (error) return res.status(error.status).json({ message: error.message });
    if (!(await isConversationCurrentlyAssigned(req, conversation, req.user.role, req.user.id))) return res.status(403).json({ message: "Conversation is no longer assigned." });
    chatSocketManager.broadcastConversation(req.user.tenantId, parsedId, isTyping ? "typing_start" : "typing_stop", {
      userId: req.user.id, userName: req.user.name, role: req.user.role,
    });
    return res.json({ ok: true });
  } catch (error) { return res.status(500).json({ message: error.message }); }
}

export async function syncConversations(req, res) {
  try {
    const [leads] = await rawDb.query(
      `SELECT l.user_id AS student_id, l.counsellor_id, student.name AS student_name,
              student.created_at AS student_created_at, counsellor.name AS counsellor_name
       FROM leads l JOIN users student ON student.id = l.user_id AND student.is_deleted = 0
       JOIN counsellors c ON c.id = l.counsellor_id AND (c.is_deleted = 0 OR c.is_deleted IS NULL)
       JOIN users counsellor ON counsellor.id = c.user_id AND counsellor.is_deleted = 0
       WHERE l.counsellor_id IS NOT NULL AND l.user_id IS NOT NULL AND l.is_deleted = 0
         AND l.status IN ('counseling', 'converted')`,
    );
    for (const lead of leads) await getOrSyncConversation({ tenantId: req.user.tenantId, ...lead });
    return res.json({ success: true, message: `Sync complete. ${leads.length} conversations available.` });
  } catch (error) {
    console.error("Sync conversations error:", error);
    return res.status(500).json({ message: error.message });
  }
}

export async function getConversations(req, res) {
  try {
    const { id: userId, role, tenantId } = req.user;
    let assignments = [];
    if (role === "student") {
      assignments = await getStudentCounsellorAssignments(userId);
    } else if (role === "counsellor") {
      const counsellorId = await getCounsellorId(userId);
      if (!counsellorId) return res.json([]);
      const [rows] = await rawDb.query(
        `SELECT DISTINCT u.id AS student_id, u.name AS student_name, u.created_at AS student_created_at,
                ? AS counsellor_id, ? AS counsellor_name
         FROM users u JOIN leads l
           ON (l.user_id = u.id OR LOWER(TRIM(l.email)) = LOWER(TRIM(u.email)))
         WHERE u.is_deleted = 0 AND l.counsellor_id = ? AND l.is_deleted = 0
           AND (u.business_id IS NULL OR l.business_id = u.business_id OR l.business_id IS NULL)
           AND l.id = (SELECT MAX(x.id) FROM leads x WHERE x.is_deleted = 0 AND x.counsellor_id IS NOT NULL
             AND (x.user_id = u.id OR LOWER(TRIM(x.email)) = LOWER(TRIM(u.email)))
             AND (u.business_id IS NULL OR x.business_id = u.business_id OR x.business_id IS NULL))`,
        [counsellorId, req.user.name || "Counsellor", counsellorId]);
      assignments = rows;
    }
    const conversations = [];
    for (const assignment of assignments) {
      const conversation = await getOrSyncConversation({ tenantId, ...assignment });
      if (conversation) conversations.push({ ...conversation, is_currently_assigned: true });
    }
    conversations.sort((a, b) => new Date(b.last_message_at) - new Date(a.last_message_at));
    return res.json(conversations);
  } catch (error) {
    console.error("getConversations error:", error);
    return res.status(500).json({ message: error.message });
  }
}

export async function getMessages(req, res) {
  try {
    const conversationId = Number(req.params.conversationId);
    if (!Number.isSafeInteger(conversationId) || conversationId < 1) return res.status(400).json({ message: "Invalid conversationId." });
    const { conversation, error } = await getAuthorizedConversation(req, conversationId, { allowAdmin: true });
    if (error) return res.status(error.status).json({ message: error.message });
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
    const offset = (page - 1) * limit;
    const [rows] = await rawDb.query(
      `SELECT * FROM chat_messages WHERE conversation_id = ?
       ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      [conversation.id, limit, offset],
    );
    return res.json(rows.reverse().map(asMessage));
  } catch (error) {
    console.error("getMessages error:", error);
    return res.status(500).json({ message: error.message });
  }
}

export async function startConversation(req, res) {
  try {
    const { id: userId, role } = req.user;
    let assignment;
    if (role === "student") {
      const rows = await getStudentCounsellorAssignments(userId);
      assignment = rows[0];
    } else if (role === "counsellor") {
      const counsellorId = await getCounsellorId(userId);
      const studentId = Number(req.body.student_id);
      if (!counsellorId || !Number.isSafeInteger(studentId)) return res.status(400).json({ message: "student_id required." });
      const [rows] = await rawDb.query(
        `SELECT l.user_id AS student_id, l.counsellor_id, u.name AS student_name,
                ? AS counsellor_name, u.created_at AS student_created_at FROM leads l
         JOIN users u ON u.id = l.user_id AND u.is_deleted = 0
         WHERE l.user_id = ? AND l.counsellor_id = ? AND l.is_deleted = 0
           AND l.id = (SELECT MAX(x.id) FROM leads x WHERE x.user_id = l.user_id AND x.is_deleted = 0) LIMIT 1`,
        [req.user.name || "Counsellor", studentId, counsellorId]);
      assignment = rows[0];
    } else return res.status(403).json({ message: "Only students and counsellors can start conversations." });
    if (!assignment) return res.status(403).json({ message: "No current student/counsellor assignment is available." });
    const conversation = await getOrSyncConversation({ tenantId: req.user.tenantId, ...assignment });
    return res.json({ ...conversation, is_currently_assigned: true });
  } catch (error) {
    console.error("startConversation error:", error);
    return res.status(500).json({ message: error.message });
  }
}

export async function markAsRead(req, res) {
  try {
    const conversationId = Number(req.params.conversationId);
    const { conversation, error } = await getAuthorizedConversation(req, conversationId, { allowAdmin: true });
    if (error) return res.status(error.status).json({ message: error.message });
    const role = String(req.user.role || "").toLowerCase();
    if (role === "student") {
      await rawDb.query("UPDATE chat_messages SET is_read = 1 WHERE conversation_id = ? AND sender_role = 'counsellor' AND is_read = 0", [conversationId]);
      await rawDb.query("UPDATE chat_conversations SET student_unread = 0 WHERE id = ?", [conversationId]);
    } else if (role === "counsellor") {
      await rawDb.query("UPDATE chat_messages SET is_read = 1 WHERE conversation_id = ? AND sender_role = 'student' AND is_read = 0", [conversationId]);
      await rawDb.query("UPDATE chat_conversations SET counsellor_unread = 0 WHERE id = ?", [conversationId]);
    } else if (["admin", "super_admin"].includes(role)) {
      // Admins can inspect all conversations, but do not own either unread counter.
    } else {
      if (!(await isConversationCurrentlyAssigned(req, conversation, role, req.user.id))) return res.status(404).json({ message: "Conversation not found." });
      await rawDb.query("UPDATE chat_messages SET is_read = 1 WHERE conversation_id = ? AND sender_role = 'student' AND is_read = 0", [conversationId]);
      await rawDb.query("UPDATE chat_conversations SET counsellor_unread = 0 WHERE id = ?", [conversationId]);
    }
    chatSocketManager.broadcastConversation(req.user.tenantId, conversationId, "messages_read", { conversationId, userId: req.user.id, role });
    return res.json({ message: "Messages marked as read." });
  } catch (error) {
    console.error("markAsRead error:", error);
    return res.status(500).json({ message: error.message });
  }
}

export async function getAllConversations(req, res) {
  try {
    const { start, end } = req.query;
    let sql = `SELECT cc.* FROM chat_conversations cc
      INNER JOIN counsellors c ON c.id = cc.counsellor_id
      WHERE ${businessScope(req, "c").sql}`;
    const params = [...businessScope(req, "c").params];
    if (start && end) { sql += " AND cc.created_at >= ? AND cc.created_at < ?"; params.push(new Date(start), new Date(end)); }
    sql += " ORDER BY cc.last_message_at DESC";
    const [rows] = await rawDb.query(sql, params);
    return res.json(rows.map(asConversation));
  } catch (error) {
    console.error("getAllConversations error:", error);
    return res.status(500).json({ message: error.message });
  }
}

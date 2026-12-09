// src/services/socket.service.js
import { Server } from "socket.io";
import jwt from "jsonwebtoken";
import db from "../models/mysql/index.js";
import { findActiveTenantById, getTenantPool } from "../config/tenantDatabase.js";
import { runWithTenant } from "../config/tenantContext.js";
import rawDb from "../config/db.js";

// Staff roles that can use the staff todo/chat module.
const STAFF_ROLES = ["super_admin", "admin", "counsellor", "processing_officer"];

class StaffSocketManager {
  constructor() {
    this.io = null;
    this.userSockets = new Map(); // tenantId:userId -> Set<socket>
    this.chatNamespace = null;
    this.chatOnlineUsers = new Map(); // tenantId:userId -> { socketIds, counsellorId }
  }

  init(httpServer) {
    this.io = new Server(httpServer, {
      path: "/staff-socket",
      cors: { origin: true, credentials: true },
    });

    const staffNamespace = this.io.of("/staff");

    staffNamespace.use(async (socket, next) => {
      try {
        const token =
          socket.handshake.auth?.token ||
          socket.handshake.headers?.authorization?.split(" ")[1];
        if (!token) return next(new Error("No token provided"));

        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        if (!decoded.tenantId || !decoded.companyCode) return next(new Error("Company context is missing"));
        const company = await findActiveTenantById(decoded.tenantId);
        if (!company || String(company.code) !== String(decoded.companyCode)) return next(new Error("Company is unavailable"));
        const tenant = { id: Number(company.id), name: company.name, code: company.code, db: await getTenantPool(company) };
        const user = await runWithTenant(tenant, () => db.User.findByPk(decoded.id));
        if (!user) return next(new Error("User not found"));
        if (!STAFF_ROLES.includes(user.role)) {
          return next(new Error("Only staff roles can use this channel"));
        }

        socket.user = { id: user.id, name: user.name, role: user.role, businessId: user.business_id == null ? null : Number(user.business_id), tenantId: tenant.id, companyCode: tenant.code };
        socket.tenant = tenant;
        next();
      } catch (err) {
        next(new Error("Invalid token"));
      }
    });

    staffNamespace.on("connection", (socket) => {
      const userId = `${socket.user.tenantId}:${socket.user.id}`;
      if (!this.userSockets.has(userId)) this.userSockets.set(userId, new Set());
      this.userSockets.get(userId).add(socket);

      socket.join(`tenant:${socket.user.tenantId}:general`);
      // A personal room lets us target this exact user (across every tab/
      // device they have open) for DMs, without broadcasting to everyone.
      socket.join(`tenant:${userId}`);

      socket.on("disconnect", () => {
        this.userSockets.get(userId)?.delete(socket);
        if (this.userSockets.get(userId)?.size === 0) {
          this.userSockets.delete(userId);
        }
      });
    });

    // Student/counsellor conversations use a dedicated authenticated namespace.
    // The staff namespace above remains independent for the existing team chat.
    const chatNamespace = this.io.of("/chat");
    chatNamespace.use(async (socket, next) => {
      try {
        const token = socket.handshake.auth?.token || socket.handshake.headers?.authorization?.split(" ")[1];
        if (!token) return next(new Error("No token provided"));
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        if (!decoded.tenantId || !decoded.companyCode) return next(new Error("Company context is missing"));
        const company = await findActiveTenantById(decoded.tenantId);
        if (!company || String(company.code) !== String(decoded.companyCode)) return next(new Error("Company is unavailable"));
        const tenant = { id: Number(company.id), name: company.name, code: company.code, db: await getTenantPool(company) };
        const user = await runWithTenant(tenant, () => db.User.findByPk(decoded.id));
        if (!user || !["student", "counsellor", "admin"].includes(String(user.role).toLowerCase())) {
          return next(new Error("This account cannot use chat"));
        }
        socket.user = { id: Number(user.id), name: user.name, role: String(user.role).toLowerCase(), businessId: user.business_id == null ? null : Number(user.business_id), tenantId: tenant.id };
        socket.tenant = tenant;
        next();
      } catch (error) {
        next(new Error("Invalid chat session"));
      }
    });

    chatNamespace.on("connection", (socket) => {
      const personalRoom = `tenant:${socket.user.tenantId}:user:${socket.user.id}`;
      socket.join(personalRoom);
      const presenceKey = `${socket.user.tenantId}:${socket.user.id}`;
      const presence = this.chatOnlineUsers.get(presenceKey) || { socketIds: new Set(), counsellorId: null };
      presence.socketIds.add(socket.id);
      this.chatOnlineUsers.set(presenceKey, presence);
      runWithTenant(socket.tenant, async () => {
        if (socket.user.role === "counsellor") {
          const [rows] = await rawDb.query("SELECT id FROM counsellors WHERE user_id = ? AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1", [socket.user.id]);
          presence.counsellorId = Number(rows[0]?.id) || null;
        }
        this.broadcastChatPresence(socket.user.tenantId);
      }).catch(() => this.broadcastChatPresence(socket.user.tenantId));
      socket.on("join_conversation", async (payload = {}, acknowledge = () => {}) => {
        const conversationId = Number(payload.conversationId);
        if (!Number.isSafeInteger(conversationId) || conversationId < 1) return acknowledge({ ok: false, message: "Invalid conversation." });
        try {
          const authorized = await runWithTenant(socket.tenant, async () => {
            const [rows] = await rawDb.query(`SELECT cc.*, c.business_id AS conversation_business_id
              FROM chat_conversations cc LEFT JOIN counsellors c ON c.id = cc.counsellor_id
              WHERE cc.id = ? LIMIT 1`, [conversationId]);
            const conversation = rows[0];
            if (!conversation) return false;
            if (socket.user.businessId != null && Number(conversation.conversation_business_id) !== socket.user.businessId) return false;
            if (socket.user.role === "admin") return true;
            if (socket.user.role === "student") return Number(conversation.student_id) === socket.user.id;
            const [counsellors] = await rawDb.query("SELECT id FROM counsellors WHERE user_id = ? AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1", [socket.user.id]);
            return Number(counsellors[0]?.id) === Number(conversation.counsellor_id);
          });
          if (!authorized) return acknowledge({ ok: false, message: "Access denied." });
          socket.join(`tenant:${socket.user.tenantId}:conversation:${conversationId}`);
          acknowledge({ ok: true });
        } catch (error) {
          acknowledge({ ok: false, message: "Unable to join conversation." });
        }
      });
      socket.on("leave_conversation", (payload = {}) => {
        const conversationId = Number(payload.conversationId);
        if (Number.isSafeInteger(conversationId)) socket.leave(`tenant:${socket.user.tenantId}:conversation:${conversationId}`);
      });
      socket.on("typing", async (payload = {}) => {
        const conversationId = Number(payload.conversationId);
        if (!Number.isSafeInteger(conversationId) || conversationId < 1) return;
        try {
          const authorized = await runWithTenant(socket.tenant, async () => {
            const [rows] = await rawDb.query(`SELECT cc.*, c.business_id AS conversation_business_id
              FROM chat_conversations cc LEFT JOIN counsellors c ON c.id = cc.counsellor_id
              WHERE cc.id = ? LIMIT 1`, [conversationId]);
            const conversation = rows[0];
            if (!conversation) return false;
            if (socket.user.businessId != null && Number(conversation.conversation_business_id) !== socket.user.businessId) return false;
            if (socket.user.role === "admin") return false;
            if (socket.user.role === "student") {
              if (Number(conversation.student_id) !== socket.user.id) return false;
              const [assignments] = await rawDb.query(
                `SELECT 1 FROM leads l WHERE l.user_id = ? AND l.counsellor_id = ? AND l.is_deleted = 0
                 AND l.id = (SELECT MAX(x.id) FROM leads x WHERE x.user_id = ? AND x.is_deleted = 0) LIMIT 1`,
                [socket.user.id, conversation.counsellor_id, socket.user.id],
              );
              return assignments.length > 0;
            }
            const [counsellors] = await rawDb.query("SELECT id FROM counsellors WHERE user_id = ? AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1", [socket.user.id]);
            const counsellorId = Number(counsellors[0]?.id);
            if (!counsellorId || counsellorId !== Number(conversation.counsellor_id)) return false;
            const [assignments] = await rawDb.query(
              `SELECT 1 FROM leads l WHERE l.user_id = ? AND l.counsellor_id = ? AND l.is_deleted = 0
               AND l.id = (SELECT MAX(x.id) FROM leads x WHERE x.user_id = ? AND x.is_deleted = 0) LIMIT 1`,
              [conversation.student_id, counsellorId, conversation.student_id],
            );
            return assignments.length > 0;
          });
          if (authorized) chatNamespace.to(`tenant:${socket.user.tenantId}:conversation:${conversationId}`).emit(payload.isTyping ? "typing_start" : "typing_stop", {
            userId: socket.user.id, userName: socket.user.name, role: socket.user.role,
          });
        } catch { /* transient typing events should not break the chat */ }
      });
      socket.on("disconnect", () => {
        const current = this.chatOnlineUsers.get(presenceKey);
        if (!current) return;
        current.socketIds.delete(socket.id);
        if (current.socketIds.size === 0) this.chatOnlineUsers.delete(presenceKey);
        this.broadcastChatPresence(socket.user.tenantId);
      });
    });
    this.chatNamespace = chatNamespace;

    this.staffNamespace = staffNamespace;
  }

  // Broadcast a new chat message to everyone in the channel (except sender's
  // own extra tabs get it too — client should de-dupe by message id if needed).
  broadcastMessage(tenantId, channel, message) {
    if (!this.staffNamespace) return;
    this.staffNamespace.to(`tenant:${tenantId}:${channel || "general"}`).emit("new_message", message);
  }

  // Deliver a DM directly to both participants' personal rooms — never
  // broadcast to "general", a DM is only ever seen by the two people in it.
  sendDirectMessage(tenantId, senderId, recipientId, message) {
    if (!this.staffNamespace) return;
    this.staffNamespace.to(`tenant:${tenantId}:${senderId}`).to(`tenant:${tenantId}:${recipientId}`).emit("new_message", message);
  }

  // Push a todo create/update/delete event to everyone (simplest correct
  // behavior for a small staff list — no per-user filtering needed).
  broadcastTodoEvent(tenantId, event, todo) {
    if (!this.staffNamespace) return;
    this.staffNamespace.to(`tenant:${tenantId}:general`).emit("todo_event", { event, todo });
  }

  broadcastConversation(tenantId, conversationId, event, payload) {
    if (!this.chatNamespace) return;
    this.chatNamespace.to(`tenant:${tenantId}:conversation:${conversationId}`).emit(event, payload);
  }

  sendUserEvent(tenantId, userId, event, payload) {
    if (!this.chatNamespace) return;
    this.chatNamespace.to(`tenant:${tenantId}:user:${userId}`).emit(event, payload);
  }

  broadcastChatPresence(tenantId) {
    if (!this.chatNamespace) return;
    const onlineUsers = [];
    for (const [key, presence] of this.chatOnlineUsers) {
      if (key.startsWith(`${tenantId}:`)) {
        const userId = Number(key.slice(String(tenantId).length + 1));
        onlineUsers.push(userId);
        if (presence.counsellorId) onlineUsers.push(presence.counsellorId);
      }
    }
    // Presence is tenant-scoped. Emit to authenticated sockets for this tenant.
    for (const socket of this.chatNamespace.sockets.values()) {
      if (Number(socket.user?.tenantId) === Number(tenantId)) socket.emit("presence_update", [...new Set(onlineUsers)]);
    }
  }
}

const staffSocketManager = new StaffSocketManager();
export default staffSocketManager;

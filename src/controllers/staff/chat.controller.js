// src/controllers/staff/chat.controller.js
import db from "../../models/mysql/index.js";
import rawDb from "../../config/db.js";
import staffSocketManager from "../../services/socket.service.js";
import sseManager from "../../utils/sseManager.js";
import { storeNotification } from "../../utils/notificationHelper.js";
import { businessScope } from "../../utils/businessScope.js";

const { StaffMessage } = db;

export async function getMessages(req, res) {
  try {
    const { channel, peer } = req.query;
    const limit = Math.min(parseInt(req.query.limit) || 50, 200);

    if (peer) {
      // A direct-message thread between the current user and `peer`.
      const peerId = parseInt(peer, 10);
      const [rows] = await rawDb.query(
        `SELECT m.*, u.name AS sender_name, u.role AS sender_role
         FROM staff_messages m
         LEFT JOIN users u ON u.id = m.sender_id
         WHERE (m.sender_id = ? AND m.recipient_id = ?)
            OR (m.sender_id = ? AND m.recipient_id = ?)
         ORDER BY m.created_at DESC, m.id DESC
         LIMIT ?`,
        [req.user.id, peerId, peerId, req.user.id, limit],
      );

      // Mark the peer's messages to me as read now that I've fetched the thread.
      await rawDb.query(
        `UPDATE staff_messages SET is_read = 1 WHERE sender_id = ? AND recipient_id = ? AND is_read = 0`,
        [peerId, req.user.id],
      );

      // Keep the notification bell in sync with the DM thread. Notification
      // metadata stores the sender ID, so clear only alerts for this peer.
      const unreadNotifications = await db.Notification.findAll({
        where: { user_id: req.user.id, type: "staff_chat_message", is_read: 0 },
      });
      const notificationIds = unreadNotifications
        .filter((notification) => {
          let metadata = notification.metadata;
          if (typeof metadata === "string") {
            try { metadata = JSON.parse(metadata); } catch { metadata = {}; }
          }
          return Number(metadata?.senderId) === peerId;
        })
        .map((notification) => notification.id)
        .filter((id) => id != null);
      await Promise.all(notificationIds.map((id) =>
        db.Notification.update({ is_read: 1 }, { where: { id, user_id: req.user.id } }),
      ));

      return res.json({ success: true, messages: rows.reverse() });
    }

    const chosenChannel = channel || "general";
    const [rows] = await rawDb.query(
      `SELECT m.*, u.name AS sender_name, u.role AS sender_role
       FROM staff_messages m
       LEFT JOIN users u ON u.id = m.sender_id
       WHERE m.recipient_id IS NULL
         AND (m.channel = ? OR (m.channel IS NULL AND ? = 'general'))
       ORDER BY m.created_at DESC, m.id DESC
       LIMIT ?`,
      [chosenChannel, chosenChannel, limit],
    );

    // Opening General clears its persisted notification badges as well as the
    // message view. Keep this scoped to General channel notifications.
    const unreadNotifications = await db.Notification.findAll({
      where: { user_id: req.user.id, type: "staff_chat_message", is_read: 0 },
    });
    const generalNotificationIds = unreadNotifications
      .filter((notification) => {
        let metadata = notification.metadata;
        if (typeof metadata === "string") {
          try { metadata = JSON.parse(metadata); } catch { metadata = {}; }
        }
        return metadata?.channel === chosenChannel;
      })
      .map((notification) => notification.id)
      .filter((id) => id != null);
    await Promise.all(generalNotificationIds.map((id) =>
      db.Notification.update({ is_read: 1 }, { where: { id, user_id: req.user.id } }),
    ));

    res.json({ success: true, messages: rows.reverse() });
  } catch (error) {
    console.error("getMessages error:", error);
    res.status(500).json({ success: false, message: error.message });
  }
}

export async function sendMessage(req, res) {
  try {
    const { message, channel, recipient_id } = req.body;
    if (!message || !message.trim()) {
      return res.status(400).json({ success: false, message: "Message is required" });
    }

    if (recipient_id) {
      if (Number(recipient_id) === req.user.id) {
        return res.status(400).json({ success: false, message: "Cannot message yourself" });
      }
      const [recipientRows] = await rawDb.query(
        `SELECT id, name, role FROM users WHERE id = ? AND is_deleted = 0 AND role IN ('super_admin','admin','counsellor','processing_officer') AND (${businessScope(req).sql})`,
        [recipient_id, ...businessScope(req).params],
      );
      if (!recipientRows || recipientRows.length === 0) {
        return res.status(404).json({ success: false, message: "Recipient not found" });
      }

      const created = await StaffMessage.create({
        sender_id: req.user.id,
        recipient_id: Number(recipient_id),
        channel: null,
        message,
        is_read: 0,
      });

      const fullMessage = { ...created, sender_name: req.user.name, sender_role: req.user.role };
      staffSocketManager.sendDirectMessage(req.user.tenantId, req.user.id, Number(recipient_id), fullMessage);

      const preview = message.trim().slice(0, 100);
      try {
        const notification = await storeNotification(
          Number(recipient_id),
          "staff_chat_message",
          `New staff message from ${req.user.name}: ${preview}`,
          {
            senderId: Number(req.user.id),
            senderName: req.user.name,
            senderRole: req.user.role,
            preview,
          },
        );
        sseManager.sendToUser(Number(recipient_id), {
          id: notification.id,
          type: "staff_chat_message",
          message: notification.message,
          metadata: {
            senderId: Number(req.user.id),
            senderName: req.user.name,
            senderRole: req.user.role,
            preview,
          },
        });
      } catch (notificationError) {
        // A notification failure should not prevent the chat message from being sent.
        console.error("Failed to notify staff message recipient:", notificationError);
      }

      return res.status(201).json({ success: true, data: fullMessage });
    }

    const chosenChannel = channel || "general";

    const created = await StaffMessage.create({
      sender_id: req.user.id,
      recipient_id: null,
      channel: chosenChannel,
      message,
      is_read: 0,
    });

    const fullMessage = {
      ...created,
      sender_name: req.user.name,
      sender_role: req.user.role,
    };

    staffSocketManager.broadcastMessage(req.user.tenantId, chosenChannel, fullMessage);

    // General is a tenant-wide staff channel. Persist a notification for each
    // active staff member except the sender so offline staff see it too.
    try {
      const [recipients] = await rawDb.query(
        `SELECT id FROM users
         WHERE id <> ? AND is_deleted = 0 AND is_active = 1
           AND role IN ('super_admin', 'admin', 'counsellor', 'processing_officer')`,
        [req.user.id],
      );
      const preview = message.trim().slice(0, 100);
      const notificationResults = await Promise.allSettled(recipients.map(async ({ id }) => {
        const recipientId = Number(id);
        const metadata = {
          channel: chosenChannel,
          senderId: Number(req.user.id),
          senderName: req.user.name,
          senderRole: req.user.role,
          preview,
        };
        const notification = await storeNotification(
          recipientId,
          "staff_chat_message",
          `New message in ${chosenChannel} from ${req.user.name}: ${preview}`,
          metadata,
        );
        sseManager.sendToUser(recipientId, {
          id: notification.id,
          type: "staff_chat_message",
          message: notification.message,
          metadata,
        });
      }));
      const failedNotifications = notificationResults.filter((result) => result.status === "rejected");
      if (failedNotifications.length) {
        console.error(`Failed to deliver ${failedNotifications.length} staff channel notification(s):`, failedNotifications[0].reason);
      }
    } catch (notificationError) {
      // Message delivery must succeed even if a notification cannot be saved.
      console.error("Failed to notify staff General channel recipients:", notificationError);
    }

    res.status(201).json({ success: true, data: fullMessage });
  } catch (error) {
    console.error("sendMessage error:", error);
    res.status(500).json({ success: false, message: error.message });
  }
}

// Unread DM count per contact, for badges in the contact list.
export async function getUnreadCounts(req, res) {
  try {
    const [rows] = await rawDb.query(
      `SELECT sender_id, COUNT(*) AS unread
       FROM staff_messages
       WHERE recipient_id = ? AND is_read = 0
       GROUP BY sender_id`,
      [req.user.id],
    );
    const counts = {};
    rows.forEach((r) => { counts[r.sender_id] = r.unread; });
    res.json({ success: true, counts });
  } catch (error) {
    console.error("getUnreadCounts error:", error);
    res.status(500).json({ success: false, message: error.message });
  }
}

import Conversation from "../models/mongo/Conversation.js";
import Message from "../models/mongo/Message.js";
import { publishToChannel } from "../services/ably.service.js";
import { sendChatNotificationEmail } from "../services/email.service.js";
import sseManager from "../utils/sseManager.js";
import db from "../models/mysql/index.js";
import { Op } from "sequelize";
import { storeNotification } from "../utils/notificationHelper.js";
import rawDb from "../config/db.js";

const { Lead, User } = db;

// Helper: Get counsellor ID from user ID
async function getCounsellorId(userId) {
  const [counsellorRecord] = await rawDb.query(
    'SELECT id FROM counsellors WHERE user_id = ? AND is_deleted = 0',
    [userId]
  );
  return counsellorRecord && counsellorRecord.length > 0 ? counsellorRecord[0].id : null;
}

// Helper: Get user ID from counsellor ID
async function getUserIdFromCounsellorId(counsellorId) {
  const [counsellorRecord] = await rawDb.query(
    'SELECT user_id FROM counsellors WHERE id = ? AND is_deleted = 0',
    [counsellorId]
  );
  return counsellorRecord && counsellorRecord.length > 0 ? counsellorRecord[0].user_id : null;
}

async function isConversationCurrentlyAssigned(conversation, userRole, userId) {
  if (userRole === "student") {
    const [leads] = await rawDb.query(
      `SELECT 1 FROM leads
       WHERE user_id = ? AND counsellor_id = ? AND is_deleted = 0
         AND id = (SELECT MAX(current_lead.id) FROM leads current_lead WHERE current_lead.user_id = ? AND current_lead.is_deleted = 0)
       LIMIT 1`,
      [userId, conversation.counsellor_id, userId]
    );
    return leads.length > 0;
  } 
  else if (userRole === "counsellor") {
    const counsellorId = await getCounsellorId(userId);
    
    if (!counsellorId) return false;
    if (conversation.counsellor_id !== counsellorId) {
      return false;
    }
    
    const [lead] = await rawDb.query(
      `SELECT id FROM leads
       WHERE counsellor_id = ? AND user_id = ? AND is_deleted = 0
         AND id = (SELECT MAX(current_lead.id) FROM leads current_lead WHERE current_lead.user_id = ? AND current_lead.is_deleted = 0)
       LIMIT 1`,
      [counsellorId, conversation.student_id, conversation.student_id]
    );
    return lead && lead.length > 0;
  }
  return false;
}

/** Keep Mongo chat metadata aligned with the current MySQL account and assignment. */
async function getOrSyncConversation({ studentId, counsellorId, studentName, counsellorName, studentCreatedAt }) {
  const filter = { student_id: Number(studentId), counsellor_id: Number(counsellorId) };
  let conversation = await Conversation.findOne(filter);
  if (!conversation) {
    try {
      return await Conversation.create({
        ...filter,
        student_name: studentName || 'Student',
        counsellor_name: counsellorName || 'Counsellor',
        student_account_created_at: studentCreatedAt || undefined,
        last_message: '',
        last_message_at: studentCreatedAt || new Date(),
      });
    } catch (error) {
      // Another request may have created the unique student/counsellor pair.
      if (error.code !== 11000) throw error;
      conversation = await Conversation.findOne(filter);
    }
  }

  const currentAccountCreated = studentCreatedAt ? new Date(studentCreatedAt) : null;
  const storedAccountCreated = conversation.student_account_created_at
    ? new Date(conversation.student_account_created_at)
    : new Date(conversation.createdAt);
  const isReusedStudentId = currentAccountCreated && storedAccountCreated < currentAccountCreated;

  if (isReusedStudentId) {
    // Numeric MySQL IDs can be reused after account deletion/database restore.
    // Drop only messages that predate this account; retain any messages sent by
    // the current student after their account was created.
    await Message.deleteMany({
      conversation_id: conversation._id,
      createdAt: { $lt: currentAccountCreated },
    });
  }

  const latestMessage = await Message.findOne({ conversation_id: conversation._id })
    .sort({ createdAt: -1 })
    .select('content createdAt')
    .lean();
  const set = {
    student_name: studentName || 'Student',
    counsellor_name: counsellorName || 'Counsellor',
    student_account_created_at: currentAccountCreated || conversation.student_account_created_at,
  };
  if (isReusedStudentId) {
    set.last_message = latestMessage?.content || '';
    set.last_message_at = latestMessage?.createdAt || currentAccountCreated;
    set.student_unread = 0;
    set.counsellor_unread = 0;
  } else if (!conversation.last_message && currentAccountCreated) {
    // An empty conversation is new with the student account, not with the old
    // Mongo document's createdAt timestamp.
    set.last_message_at = currentAccountCreated;
  }
  await Conversation.updateOne(filter, { $set: set });
  conversation.set(set);
  return conversation;
}

export async function sendMessage(req, res) {
  try {
    const { conversationId, content } = req.body;
    const user = req.user;


    if (!conversationId || !content?.trim()) {
      return res
        .status(400)
        .json({ message: "conversationId and content required." });
    }

    const conversation = await Conversation.findById(conversationId);
    if (!conversation) {
      return res.status(404).json({ message: "Conversation not found." });
    }

    // ✅ Check if user is part of this conversation
    let isAuthorized = false;

    if (user.role === "student" && conversation.student_id === user.id) {
      isAuthorized = true;
    } 
    else if (user.role === "counsellor") {
      const counsellorId = await getCounsellorId(user.id);
      if (counsellorId && conversation.counsellor_id === counsellorId) {
        isAuthorized = true;
      }
    }

    if (!isAuthorized) {
      return res.status(403).json({ 
        message: "Access denied. You are not part of this conversation.",
        details: {
          userId: user.id,
          userRole: user.role,
          studentId: conversation.student_id,
          counsellorId: conversation.counsellor_id
        }
      });
    }

    // ✅ Check if this conversation is currently assigned
    const isAssigned = await isConversationCurrentlyAssigned(
      conversation,
      user.role,
      user.id,
    );
    if (!isAssigned) {
      return res.status(403).json({
        message: "Cannot send message: this counsellor/student is no longer assigned.",
      });
    }

    // ✅ Create the message
    const message = await Message.create({
      conversation_id: conversationId,
      sender_id: user.id,
      sender_role: user.role,
      sender_name: user.name,
      content: content.trim(),
      type: "text",
    });

    // ✅ Determine recipient ID (user_id, not counsellor_id)
    const isStudent = user.role === "student";
    let recipientId;

    if (isStudent) {
      // Student sending to counsellor - get counsellor's user_id
      const counsellorUserId = await getUserIdFromCounsellorId(conversation.counsellor_id);
      recipientId = counsellorUserId || conversation.counsellor_id;
    } else {
      // Counsellor sending to student
      recipientId = conversation.student_id;
    }

    // ✅ Determine unread field for recipient
    const [recipientUser] = await rawDb.query(
      'SELECT role FROM users WHERE id = ? AND is_deleted = 0',
      [recipientId]
    );

    let unreadField = "student_unread";
    if (recipientUser && recipientUser.length > 0) {
      if (recipientUser[0].role === "counsellor") {
        const counsellorId = await getCounsellorId(recipientId);
        if (counsellorId) {
          unreadField = "counsellor_unread";
        }
      } else if (recipientUser[0].role === "student") {
        unreadField = "student_unread";
      }
    }

    // ✅ Update conversation
    await Conversation.findByIdAndUpdate(conversationId, {
      last_message: content.trim(),
      last_message_at: new Date(),
      $inc: { [unreadField]: 1 },
    });

    const messageData = {
      _id: message._id,
      conversation_id: conversationId,
      sender_id: user.id,
      sender_role: user.role,
      sender_name: user.name,
      content: message.content,
      createdAt: message.createdAt,
    };

    const fullMessagePayload = { message: messageData };

    // ✅ Publish to Ably
    await publishToChannel(
      `conversation:${conversationId}`,
      "new_message",
      fullMessagePayload,
    );

    await publishToChannel(`user:${recipientId}`, "new_message_notification", {
      conversationId,
      senderName: user.name,
      senderRole: user.role,
      preview: content.trim().slice(0, 60),
    });

    await publishToChannel(`user:${user.id}`, "new_message_notification", {
      conversationId,
      senderName: user.name,
      senderRole: user.role,
      preview: content.trim().slice(0, 60),
      isFromMe: true,
    });

    // ---------- SSE NOTIFICATION FOR RECIPIENT ----------
    try {
      const senderLabel = user.role === "counsellor" ? "Counsellor" : "Student";
      const sseEvent = {
        type: "new_chat_message",
        message: `${senderLabel} ${user.name}: ${content.trim()}`,
        senderName: user.name,
        senderRole: user.role,
        conversationId: conversationId,
        preview: content.trim(),
        timestamp: new Date().toISOString(),
      };
      sseManager.sendToUser(recipientId, sseEvent);
    } catch (sseError) {
      console.error("❌ Failed to send SSE notification:", sseError);
    }

    // ---------- STORE NOTIFICATION IN DATABASE ----------
    try {
      const preview = content.trim().slice(0, 60);
      const senderLabel = user.role === "counsellor" ? "Counsellor" : "Student";
      await storeNotification(
        recipientId,
        "chat_message",
        `New message from ${senderLabel} ${user.name}: ${preview}`,
        {
          conversationId,
          senderName: user.name,
          senderRole: user.role,
          preview,
        },
      );
    } catch (storeError) {
      console.error("❌ Failed to store notification:", storeError);
    }

    // ---------- SEND EMAIL NOTIFICATION TO RECIPIENT ----------
    try {
      const [recipientUserEmail] = await rawDb.query(
        'SELECT id, name, email FROM users WHERE id = ? AND is_deleted = 0',
        [recipientId]
      );

      if (recipientUserEmail && recipientUserEmail.length > 0) {
        const userData = recipientUserEmail[0];
        await sendChatNotificationEmail({
          recipientName: userData.name || "User",
          recipientEmail: userData.email,
          senderName: user.name,
          senderRole: user.role,
          messagePreview: content.trim(),
          conversationId: conversationId,
        });
      }
    } catch (emailError) {
      console.error("❌ Failed to send chat notification email:", emailError);
    }

    res.status(201).json(messageData);
  } catch (error) {
    console.error("sendMessage error:", error);
    res.status(500).json({ message: error.message });
  }
}

export async function sendTyping(req, res) {
  try {
    const { conversationId, isTyping } = req.body;
    const user = req.user;

    await publishToChannel(
      `conversation:${conversationId}`,
      isTyping ? "typing_start" : "typing_stop",
      { userId: user.id, userName: user.name, role: user.role },
    );

    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
}

export async function syncConversations(req, res) {
  try {
    // ✅ Get counsellor ID mapping
    const [counsellorRecords] = await rawDb.query(`
      SELECT c.id as counsellor_id, c.user_id, u.name as counsellor_name
      FROM counsellors c
      JOIN users u ON u.id = c.user_id
      WHERE c.is_deleted = 0
    `);

    const counsellorMap = {};
    counsellorRecords.forEach(c => {
      counsellorMap[c.counsellor_id] = c.counsellor_name || 'Counsellor';
    });

    // ✅ Get all leads with counsellor_id and user_id
    const [leads] = await rawDb.query(`
      SELECT 
        l.id as lead_id,
        l.name as student_name,
        l.email,
        l.user_id,
        l.counsellor_id
      FROM leads l
      WHERE l.counsellor_id IS NOT NULL
        AND l.user_id IS NOT NULL
        AND l.is_deleted = 0
        AND l.status IN ('counseling', 'converted')
    `);

    let created = 0;

    for (const lead of leads) {
      const studentId = lead.user_id;
      const counsellorId = lead.counsellor_id;
      const counsellorName = counsellorMap[counsellorId] || 'Counsellor';

      const existing = await Conversation.findOne({
        student_id: studentId,
        counsellor_id: counsellorId,
      });

      if (!existing) {
        await Conversation.create({
          student_id: studentId,
          counsellor_id: counsellorId,
          student_name: lead.student_name,
          counsellor_name: counsellorName,
          last_message: "",
        });
        created++;
      }
    }

    res.json({ 
      success: true, 
      message: `Sync complete. ${created} conversations created.` 
    });
  } catch (error) {
    console.error("Sync conversations error:", error);
    res.status(500).json({ message: error.message });
  }
}

export async function getConversations(req, res) {
  try {
    const userId = req.user.id;
    const role = req.user.role;


    let conversations = [];

    if (role === "student") {
      // A student can have multiple lead records. Return conversations for
      // each currently assigned counsellor instead of trusting an arbitrary
      // first row (which could point at an old counsellor).
      const [assignments] = await rawDb.query(
        `SELECT DISTINCT c.id AS counsellor_id, u.name AS counsellor_name,
                student.name AS student_name, student.created_at AS student_created_at
         FROM leads l
         JOIN counsellors c ON c.id = l.counsellor_id AND c.is_deleted = 0
         JOIN users u ON u.id = c.user_id AND u.is_deleted = 0
         JOIN users student ON student.id = l.user_id AND student.is_deleted = 0
         WHERE l.user_id = ? AND l.is_deleted = 0 AND l.counsellor_id IS NOT NULL
           AND l.id = (SELECT MAX(current_lead.id) FROM leads current_lead WHERE current_lead.user_id = l.user_id AND current_lead.is_deleted = 0)`,
        [userId]
      );
      for (const assignment of assignments) {
        const conversation = await getOrSyncConversation({
          studentId: userId,
          counsellorId: assignment.counsellor_id,
          studentName: assignment.student_name,
          counsellorName: assignment.counsellor_name,
          studentCreatedAt: assignment.student_created_at,
        });
        if (conversation) {
          const convObj = conversation.toObject();
          convObj.is_currently_assigned = true;
          conversations.push(convObj);
        }
      }
    } 
    else if (role === "counsellor") {
      // ✅ Get counsellor ID from counsellors table
      const counsellorId = await getCounsellorId(userId);

      if (!counsellorId) {
        return res.json([]);
      }

      const [leads] = await rawDb.query(
        `SELECT l.user_id, u.name, u.created_at AS student_created_at FROM leads l
         JOIN users u ON u.id = l.user_id AND u.is_deleted = 0
         WHERE l.counsellor_id = ? AND l.is_deleted = 0 AND l.user_id IS NOT NULL
           AND l.id = (SELECT MAX(current_lead.id) FROM leads current_lead WHERE current_lead.user_id = l.user_id AND current_lead.is_deleted = 0)`,
        [counsellorId]
      );
      

      if (!leads || leads.length === 0) {
        return res.json([]);
      }

      for (const lead of leads) {
        const conversation = await getOrSyncConversation({
          studentId: lead.user_id,
          counsellorId,
          studentName: lead.name,
          counsellorName: req.user.name,
          studentCreatedAt: lead.student_created_at,
        });

        if (conversation) {
          const convObj = conversation.toObject();
          convObj.is_currently_assigned = true;
          conversations.push(convObj);
        }
      }
    }

    conversations.sort((a, b) => {
      return new Date(b.last_message_at) - new Date(a.last_message_at);
    });

    res.json(conversations);
  } catch (error) {
    console.error("getConversations error:", error);
    res.status(500).json({ message: error.message });
  }
}

export async function getMessages(req, res) {
  try {
    const { conversationId } = req.params;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 50;
    const skip = (page - 1) * limit;


    const conversation = await Conversation.findById(conversationId);
    if (!conversation) {
      return res.status(404).json({ message: "Conversation not found." });
    }

    const userId = req.user.id;
    const role = req.user.role;

    // ✅ ADMIN: Always allowed
    if (role === "admin") {
      // allowed
    }
    // ✅ STUDENT: Check if they are the student in the conversation
    else if (role === "student" && conversation.student_id === userId) {
      // allowed
    }
    // ✅ COUNSELLOR: Check if they are the counsellor in the conversation
    else if (role === "counsellor") {
      const counsellorId = await getCounsellorId(userId);
      if (counsellorId && conversation.counsellor_id === counsellorId) {
        // allowed
      } else {
        return res.status(403).json({ 
          message: "Access denied. You are not the counsellor for this conversation."
        });
      }
    }
    else {
      return res.status(403).json({ 
        message: "Access denied.",
        details: {
          userId,
          role,
          studentId: conversation.student_id,
          counsellorId: conversation.counsellor_id
        }
      });
    }

    const messages = await Message.find({ conversation_id: conversationId })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);


    res.json(messages.reverse());
  } catch (error) {
    console.error("getMessages error:", error);
    res.status(500).json({ message: error.message });
  }
}

export async function startConversation(req, res) {
  try {
    const userId = req.user.id;
    const role = req.user.role;

    let student_id, counsellor_id, student_name, counsellor_name, studentCreatedAt;

    if (role === "student") {
      student_id = userId;
      student_name = req.user.name;
      // Never accept a counsellor chosen by the client; resolve the student's
      // current assignment from the lead record to prevent misrouted chats.
      const [assignments] = await rawDb.query(
        `SELECT c.id AS counsellor_id, u.name AS counsellor_name,
                student.name AS student_name, student.created_at AS student_created_at
         FROM leads l
         JOIN counsellors c ON c.id = l.counsellor_id AND c.is_deleted = 0
         JOIN users u ON u.id = c.user_id AND u.is_deleted = 0
         JOIN users student ON student.id = l.user_id AND student.is_deleted = 0
         WHERE l.user_id = ? AND l.is_deleted = 0 AND l.counsellor_id IS NOT NULL
           AND l.id = (SELECT MAX(current_lead.id) FROM leads current_lead WHERE current_lead.user_id = l.user_id AND current_lead.is_deleted = 0)
         LIMIT 1`,
        [userId]
      );
      counsellor_id = assignments?.[0]?.counsellor_id;
      counsellor_name = assignments?.[0]?.counsellor_name || "Counsellor";
      student_name = assignments?.[0]?.student_name || student_name;
      studentCreatedAt = assignments?.[0]?.student_created_at;
    } else {
      counsellor_id = userId;
      counsellor_name = req.user.name;
      student_id = parseInt(req.body.student_id);
      student_name = req.body.student_name || "Student";
      const ownCounsellorId = await getCounsellorId(userId);
      const [assignment] = await rawDb.query(
        `SELECT u.name AS student_name, u.created_at AS student_created_at FROM leads l
         JOIN users u ON u.id = l.user_id AND u.is_deleted = 0
         WHERE l.user_id = ? AND l.counsellor_id = ? AND l.is_deleted = 0
           AND l.id = (SELECT MAX(current_lead.id) FROM leads current_lead WHERE current_lead.user_id = l.user_id AND current_lead.is_deleted = 0)
         LIMIT 1`,
        [student_id, ownCounsellorId]
      );
      if (!ownCounsellorId || !assignment?.length) {
        return res.status(403).json({ message: "This student is not currently assigned to you." });
      }
      student_name = assignment[0].student_name;
      studentCreatedAt = assignment[0].student_created_at;
    }

    if (!student_id || !counsellor_id) {
      return res
        .status(400)
        .json({ message: "student_id and counsellor_id required." });
    }

    const conversation = await getOrSyncConversation({
      studentId: student_id,
      counsellorId: counsellor_id,
      studentName: student_name,
      counsellorName: counsellor_name,
      studentCreatedAt,
    });

    res.json(conversation);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: error.message });
  }
}

export async function markAsRead(req, res) {
  try {
    const { conversationId } = req.params;
    const userId = req.user.id;
    const role = req.user.role;

    await Message.updateMany(
      {
        conversation_id: conversationId,
        sender_id: { $ne: userId },
        is_read: false,
      },
      { is_read: true },
    );

    let unreadField = "";

    if (role?.toLowerCase() === "student") {
      unreadField = "student_unread";
    }

    if (
      role?.toLowerCase() === "counsellor" ||
      role?.toLowerCase() === "counselor"
    ) {
      unreadField = "counsellor_unread";
    }
    if (unreadField) {
      await Conversation.findByIdAndUpdate(conversationId, {
        [unreadField]: 0,
      });
    }

    res.json({ message: "Messages marked as read." });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: error.message });
  }
}

export async function getAllConversations(req, res) {
  try {
    const { start, end } = req.query;
    let filter = {};
    if (start && end) {
      filter.createdAt = {
        $gte: new Date(start),
        $lt: new Date(end),
      };
    }

    const conversations = await Conversation.find(filter)  
      .sort({ last_message_at: -1 });
    
    res.json(conversations);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: error.message });
  }
}

-- Upgrade only databases that already ran the earlier chat schema containing
-- tenant_id. Do not run this after creating tables with the updated schema.
-- Each application database is tenant-specific, so tenant scoping remains in
-- the selected DB connection and Socket.IO rooms rather than chat table rows.

ALTER TABLE chat_conversations
  DROP INDEX uq_chat_conversation_participants,
  DROP INDEX ix_chat_conversations_student,
  DROP INDEX ix_chat_conversations_counsellor,
  DROP INDEX ix_chat_conversations_recent,
  DROP COLUMN tenant_id,
  ADD UNIQUE KEY uq_chat_conversation_participants (student_id, counsellor_id),
  ADD KEY ix_chat_conversations_student (student_id),
  ADD KEY ix_chat_conversations_counsellor (counsellor_id),
  ADD KEY ix_chat_conversations_recent (last_message_at);

ALTER TABLE chat_messages
  DROP INDEX ix_chat_messages_conversation_time,
  DROP INDEX ix_chat_messages_unread,
  DROP COLUMN tenant_id,
  ADD KEY ix_chat_messages_conversation_time (conversation_id, created_at, id),
  ADD KEY ix_chat_messages_unread (conversation_id, is_read);

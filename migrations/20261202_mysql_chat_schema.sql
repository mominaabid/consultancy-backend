-- Run once against each tenant database that uses the Educatia application.
-- This creates an empty chat store. It intentionally does not import or copy
-- any existing MongoDB chat data.

CREATE TABLE IF NOT EXISTS chat_conversations (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  student_id BIGINT UNSIGNED NOT NULL,
  counsellor_id BIGINT UNSIGNED NOT NULL,
  student_account_created_at DATETIME NULL,
  student_name VARCHAR(191) NOT NULL DEFAULT 'Student',
  counsellor_name VARCHAR(191) NOT NULL DEFAULT 'Counsellor',
  last_message TEXT NOT NULL,
  last_message_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  student_unread INT UNSIGNED NOT NULL DEFAULT 0,
  counsellor_unread INT UNSIGNED NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_chat_conversation_participants (student_id, counsellor_id),
  KEY ix_chat_conversations_student (student_id),
  KEY ix_chat_conversations_counsellor (counsellor_id),
  KEY ix_chat_conversations_recent (last_message_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS chat_messages (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  conversation_id BIGINT UNSIGNED NOT NULL,
  sender_id BIGINT UNSIGNED NOT NULL,
  sender_role ENUM('student', 'counsellor') NOT NULL,
  sender_name VARCHAR(191) NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  type ENUM('text', 'file') NOT NULL DEFAULT 'text',
  file_url TEXT NULL,
  is_read TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY ix_chat_messages_conversation_time (conversation_id, created_at, id),
  KEY ix_chat_messages_unread (conversation_id, is_read),
  CONSTRAINT fk_chat_messages_conversation
    FOREIGN KEY (conversation_id) REFERENCES chat_conversations (id)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

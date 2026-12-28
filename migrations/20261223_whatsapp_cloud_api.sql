-- Run once in the tenant database that owns the Educatia WhatsApp inbox.
-- Deduplicates inbound Meta message IDs and maps each sender to one query.

CREATE TABLE IF NOT EXISTS whatsapp_sender_queries (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  business_id BIGINT UNSIGNED NOT NULL,
  phone_number_id VARCHAR(64) NOT NULL,
  sender_phone VARCHAR(32) NOT NULL,
  query_id BIGINT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_whatsapp_sender_query (business_id, phone_number_id, sender_phone),
  KEY ix_whatsapp_sender_query_id (query_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS whatsapp_inbound_messages (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  business_id BIGINT UNSIGNED NOT NULL,
  phone_number_id VARCHAR(64) NOT NULL,
  message_id VARCHAR(128) NOT NULL,
  sender_phone VARCHAR(32) NOT NULL,
  query_id BIGINT UNSIGNED NULL,
  message_body TEXT NOT NULL,
  message_created_at DATETIME NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_whatsapp_inbound_message (business_id, message_id),
  KEY ix_whatsapp_inbound_sender_time (business_id, phone_number_id, sender_phone, message_created_at),
  KEY ix_whatsapp_inbound_query (query_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

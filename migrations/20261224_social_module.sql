-- Run once in EACH tenant database. All Social records are business-scoped.
-- Meta credentials continue to use meta_connections.page_token_encrypted.

CREATE TABLE IF NOT EXISTS social_role_permissions (
  business_id BIGINT UNSIGNED NOT NULL,
  role VARCHAR(64) NOT NULL,
  can_view TINYINT(1) NOT NULL DEFAULT 0,
  can_reply TINYINT(1) NOT NULL DEFAULT 0,
  can_publish TINYINT(1) NOT NULL DEFAULT 0,
  can_delete TINYINT(1) NOT NULL DEFAULT 0,
  updated_by BIGINT UNSIGNED NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (business_id, role)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS social_publications (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  business_id BIGINT UNSIGNED NOT NULL,
  connection_id BIGINT UNSIGNED NOT NULL,
  platform ENUM('facebook','instagram') NOT NULL,
  idempotency_key VARCHAR(128) NOT NULL,
  content_json JSON NOT NULL,
  status ENUM('queued','scheduled','publishing','published','failed','unknown') NOT NULL DEFAULT 'queued',
  scheduled_at DATETIME NULL,
  meta_post_id VARCHAR(128) NULL,
  permalink VARCHAR(1000) NULL,
  error_code VARCHAR(64) NULL,
  error_message VARCHAR(500) NULL,
  created_by BIGINT UNSIGNED NULL,
  started_at DATETIME NULL,
  finished_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_social_publication_request (business_id, connection_id, platform, idempotency_key),
  KEY ix_social_publication_schedule (status, scheduled_at),
  KEY ix_social_publication_business (business_id, created_at),
  KEY ix_social_publication_meta_post (business_id, platform, meta_post_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS social_media_uploads (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  business_id BIGINT UNSIGNED NOT NULL,
  uploaded_by BIGINT UNSIGNED NULL,
  original_name VARCHAR(255) NOT NULL,
  file_name VARCHAR(190) NOT NULL,
  mime_type VARCHAR(100) NOT NULL,
  file_size BIGINT UNSIGNED NOT NULL,
  deleted_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_social_media_filename (file_name),
  KEY ix_social_media_business (business_id, deleted_at, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS social_webhook_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  business_id BIGINT UNSIGNED NOT NULL,
  connection_id BIGINT UNSIGNED NOT NULL,
  platform ENUM('facebook','instagram') NOT NULL,
  account_id VARCHAR(64) NOT NULL,
  event_key CHAR(64) NOT NULL,
  field VARCHAR(32) NOT NULL,
  payload_json JSON NOT NULL,
  received_at DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_social_webhook_event (platform, account_id, event_key),
  KEY ix_social_webhook_business (business_id, received_at),
  KEY ix_social_webhook_connection (connection_id, received_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SELECT 'social_module_ready' AS migration_status;

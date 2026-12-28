-- Run once in EACH tenant database (never masterdb). Adds Meta integration
-- storage and preserves all original Meta lead form answers. No foreign keys.

CREATE TABLE IF NOT EXISTS meta_oauth_states (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  state_hash CHAR(64) NOT NULL,
  tenant_id BIGINT UNSIGNED NOT NULL,
  business_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  session_hash CHAR(64) NOT NULL,
  expires_at DATETIME NOT NULL,
  used_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_meta_oauth_state_hash (state_hash),
  KEY ix_meta_oauth_state_expiry (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS meta_oauth_grants (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  grant_id_hash CHAR(64) NOT NULL,
  tenant_id BIGINT UNSIGNED NOT NULL,
  business_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  meta_user_id VARCHAR(64) NULL,
  session_hash CHAR(64) NOT NULL,
  user_token_encrypted TEXT NOT NULL,
  pages_json MEDIUMTEXT NOT NULL,
  token_expires_at DATETIME NULL,
  expires_at DATETIME NOT NULL,
  consumed_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_meta_oauth_grant_hash (grant_id_hash),
  KEY ix_meta_oauth_grant_expiry (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS meta_connections (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  tenant_id BIGINT UNSIGNED NOT NULL,
  business_id BIGINT UNSIGNED NOT NULL,
  page_id VARCHAR(64) NOT NULL,
  page_name VARCHAR(190) NOT NULL,
  instagram_account_id VARCHAR(64) NULL,
  instagram_account_name VARCHAR(190) NULL,
  meta_user_id VARCHAR(64) NULL,
  page_token_encrypted TEXT NULL,
  selected_forms_json MEDIUMTEXT NOT NULL,
  connection_status ENUM('connected','reauthorization_required','disconnected') NOT NULL DEFAULT 'connected',
  subscription_status ENUM('pending','active','failed','inactive','unknown') NOT NULL DEFAULT 'pending',
  subscription_error VARCHAR(500) NULL,
  token_expires_at DATETIME NULL,
  connected_by BIGINT UNSIGNED NULL,
  connected_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  disconnected_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_meta_connection_page (page_id),
  KEY ix_meta_connection_business_status (business_id, connection_status),
  KEY ix_meta_connection_user (meta_user_id, connection_status),
  KEY ix_meta_connection_tenant (tenant_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS meta_webhook_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  connection_id BIGINT UNSIGNED NOT NULL,
  business_id BIGINT UNSIGNED NOT NULL,
  page_id VARCHAR(64) NOT NULL,
  meta_lead_id VARCHAR(128) NOT NULL,
  form_id VARCHAR(64) NULL,
  ad_id VARCHAR(64) NULL,
  adgroup_id VARCHAR(64) NULL,
  meta_created_time DATETIME NULL,
  payload_json JSON NOT NULL,
  processing_status ENUM('pending','processing','retry','processed','failed') NOT NULL DEFAULT 'pending',
  attempt_count INT UNSIGNED NOT NULL DEFAULT 0,
  next_retry_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_error VARCHAR(500) NULL,
  processed_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_meta_webhook_lead (connection_id, meta_lead_id),
  KEY ix_meta_webhook_worker (processing_status, next_retry_at),
  KEY ix_meta_webhook_business (business_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS meta_integration_audit (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  business_id BIGINT UNSIGNED NOT NULL,
  connection_id BIGINT UNSIGNED NULL,
  user_id BIGINT UNSIGNED NULL,
  action VARCHAR(40) NOT NULL,
  details_json JSON NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY ix_meta_audit_business_created (business_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Keep Meta form answers intact and permit real form submissions that omit
-- any of the common contact fields; never synthesize values for missing data.
ALTER TABLE online_queries
  MODIFY COLUMN name VARCHAR(100) NULL,
  MODIFY COLUMN email VARCHAR(150) NULL,
  MODIFY COLUMN phone VARCHAR(30) NULL,
  ADD COLUMN meta_lead_id VARCHAR(128) NULL,
  ADD COLUMN meta_page_id VARCHAR(64) NULL,
  ADD COLUMN meta_page_name VARCHAR(190) NULL,
  ADD COLUMN meta_form_id VARCHAR(64) NULL,
  ADD COLUMN meta_ad_id VARCHAR(64) NULL,
  ADD COLUMN meta_adgroup_id VARCHAR(64) NULL,
  ADD COLUMN meta_created_time DATETIME NULL,
  ADD COLUMN meta_field_data JSON NULL,
  ADD COLUMN meta_metadata JSON NULL,
  ADD UNIQUE KEY uq_online_query_meta_lead (business_id, meta_lead_id),
  ADD KEY ix_online_query_meta_page (business_id, meta_page_id);

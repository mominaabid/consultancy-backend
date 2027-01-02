-- Email campaigns are stored in each tenant database and always scoped by business_id.
CREATE TABLE IF NOT EXISTS business_email_connections (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  business_id BIGINT UNSIGNED NOT NULL,
  sender_name VARCHAR(160) NOT NULL,
  sender_email VARCHAR(254) NOT NULL,
  provider ENUM('gmail','custom') NOT NULL,
  smtp_host VARCHAR(253) NOT NULL,
  smtp_port SMALLINT UNSIGNED NOT NULL,
  smtp_tls TINYINT(1) NOT NULL DEFAULT 1,
  password_ciphertext TEXT NOT NULL,
  daily_limit INT UNSIGNED NOT NULL DEFAULT 200,
  connection_status ENUM('connected','failed') NOT NULL DEFAULT 'connected',
  last_error_code VARCHAR(64) NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_email_connection_business (business_id)
);

CREATE TABLE IF NOT EXISTS email_campaigns (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  business_id BIGINT UNSIGNED NOT NULL,
  name VARCHAR(180) NOT NULL,
  description TEXT NULL,
  campaign_type ENUM('marketing','transactional') NOT NULL DEFAULT 'marketing',
  subject VARCHAR(255) NOT NULL DEFAULT '',
  html_body MEDIUMTEXT NOT NULL,
  text_body MEDIUMTEXT NULL,
  fallback_values JSON NULL,
  audience_filters JSON NOT NULL,
  schedule_at DATETIME NULL,
  timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Karachi',
  followups JSON NULL,
  status ENUM('draft','scheduled','sending','paused','completed','cancelled','failed') NOT NULL DEFAULT 'draft',
  created_by BIGINT UNSIGNED NULL,
  started_at DATETIME NULL,
  completed_at DATETIME NULL,
  last_error_code VARCHAR(64) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_email_campaign_due (status, schedule_at),
  KEY idx_email_campaign_business (business_id, status)
);

CREATE TABLE IF NOT EXISTS email_campaign_attachments (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  business_id BIGINT UNSIGNED NOT NULL,
  campaign_id BIGINT UNSIGNED NOT NULL,
  file_name VARCHAR(255) NOT NULL,
  mime_type VARCHAR(160) NOT NULL DEFAULT 'application/octet-stream',
  file_size INT UNSIGNED NOT NULL,
  file_data LONGBLOB NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_email_campaign_attachment_owner (business_id,campaign_id)
);

CREATE TABLE IF NOT EXISTS email_templates (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  business_id BIGINT UNSIGNED NOT NULL,
  name VARCHAR(180) NOT NULL,
  subject VARCHAR(255) NOT NULL DEFAULT '',
  html_body MEDIUMTEXT NOT NULL,
  text_body MEDIUMTEXT NULL,
  fallback_values JSON NULL,
  branding JSON NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_email_template_business (business_id,updated_at)
);

CREATE TABLE IF NOT EXISTS email_campaign_recipients (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  business_id BIGINT UNSIGNED NOT NULL,
  campaign_id BIGINT UNSIGNED NOT NULL,
  step_no SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  recipient_key VARCHAR(80) NOT NULL,
  source_type ENUM('lead','online_query') NOT NULL,
  source_id BIGINT UNSIGNED NOT NULL,
  email VARCHAR(254) NOT NULL,
  recipient_name VARCHAR(180) NULL,
  country VARCHAR(160) NULL,
  course VARCHAR(180) NULL,
  consent_confirmed TINYINT(1) NOT NULL DEFAULT 0,
  status ENUM('pending','sending','sent','failed','retry','unknown','unsubscribed','skipped') NOT NULL DEFAULT 'pending',
  attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
  next_attempt_at DATETIME NULL,
  claimed_at DATETIME NULL,
  sent_at DATETIME NULL,
  error_code VARCHAR(64) NULL,
  clicked_at DATETIME NULL,
  unsubscribed_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_campaign_recipient_step (campaign_id, step_no, recipient_key),
  KEY idx_campaign_recipient_work (business_id, campaign_id, status, next_attempt_at),
  KEY idx_campaign_recipient_email (business_id, email)
);

CREATE TABLE IF NOT EXISTS email_suppressions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  business_id BIGINT UNSIGNED NOT NULL,
  email VARCHAR(254) NOT NULL,
  reason ENUM('unsubscribe','bounce','invalid') NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_email_suppression (business_id, email)
);

CREATE TABLE IF NOT EXISTS email_campaign_daily_usage (
  business_id BIGINT UNSIGNED NOT NULL,
  usage_date DATE NOT NULL,
  reserved_count INT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (business_id, usage_date)
);

-- Consent can be unknown for older/manual leads; only explicit false suppresses by consent.
SET @has_email_marketing_consent = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'leads' AND COLUMN_NAME = 'email_marketing_consent'
);
SET @email_marketing_consent_sql = IF(@has_email_marketing_consent = 0,
  'ALTER TABLE leads ADD COLUMN email_marketing_consent TINYINT(1) NULL DEFAULT NULL',
  'SELECT 1');
PREPARE email_marketing_consent_stmt FROM @email_marketing_consent_sql;
EXECUTE email_marketing_consent_stmt;
DEALLOCATE PREPARE email_marketing_consent_stmt;

SET @has_query_email_marketing_consent = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'online_queries' AND COLUMN_NAME = 'email_marketing_consent'
);
SET @query_email_marketing_consent_sql = IF(@has_query_email_marketing_consent = 0,
  'ALTER TABLE online_queries ADD COLUMN email_marketing_consent TINYINT(1) NULL DEFAULT NULL',
  'SELECT 1');
PREPARE query_email_marketing_consent_stmt FROM @query_email_marketing_consent_sql;
EXECUTE query_email_marketing_consent_stmt;
DEALLOCATE PREPARE query_email_marketing_consent_stmt;

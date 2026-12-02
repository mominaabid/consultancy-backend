-- Run this against the CENTRAL master database only.
-- It stores tenant connection metadata, not company business records.
CREATE TABLE IF NOT EXISTS companies (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  name VARCHAR(190) NOT NULL,
  code VARCHAR(64) NOT NULL,
  db_host VARCHAR(255) NOT NULL,
  db_port INT UNSIGNED NOT NULL DEFAULT 3306,
  db_name VARCHAR(128) NOT NULL,
  db_username VARCHAR(128) NOT NULL,
  db_password TEXT NULL DEFAULT NULL COMMENT 'Optional; plain password or enc:v1 encrypted value',
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_companies_code (code),
  KEY ix_companies_active (is_active)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


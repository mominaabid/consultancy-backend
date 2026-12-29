-- Run in every tenant database.
CREATE TABLE IF NOT EXISTS public_form_keys (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  public_key CHAR(43) NOT NULL,
  business_id BIGINT UNSIGNED NOT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_public_form_key (public_key),
  UNIQUE KEY uq_public_form_business (business_id),
  KEY ix_public_form_business_active (business_id, is_active)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS business_website_forms (
  business_id BIGINT UNSIGNED NOT NULL,
  header_title VARCHAR(160) NOT NULL DEFAULT 'Free Study Abroad Assessment',
  brand_color CHAR(7) NOT NULL DEFAULT '#0068B5',
  font_color CHAR(7) NULL,
  theme ENUM('light','dark') NOT NULL DEFAULT 'light',
  logo_url VARCHAR(1000) NULL,
  logo_drive_file_id VARCHAR(128) NULL,
  button_text VARCHAR(64) NOT NULL DEFAULT 'Apply now',
  button_corner ENUM('top-left','top-right','bottom-left','bottom-right') NOT NULL DEFAULT 'bottom-right',
  horizontal_offset SMALLINT UNSIGNED NOT NULL DEFAULT 20,
  vertical_offset SMALLINT UNSIGNED NOT NULL DEFAULT 20,
  allowed_domains_json JSON NULL,
  updated_by BIGINT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (business_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE online_queries ADD COLUMN preferred_countries JSON NULL AFTER preferred_country;
ALTER TABLE leads ADD COLUMN preferred_countries JSON NULL AFTER preferred_country;

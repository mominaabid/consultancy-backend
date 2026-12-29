-- Run in every tenant database that already has the embeddable form tables.
-- Company code is resolved through the existing master companies registry;
-- the public key and business mapping stay inside this tenant database.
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

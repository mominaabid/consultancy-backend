-- Run once in EACH tenant database (never in masterdb).
-- Review the inspection queries in 20261204_tenant_businesses_inspection.sql first.
-- Existing records/users remain unassigned (business_id NULL) until explicitly mapped.
-- No foreign keys and no business-user mapping table are created.

CREATE TABLE IF NOT EXISTS businesses (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  business_name VARCHAR(190) NOT NULL,
  business_code VARCHAR(64) NOT NULL,
  email VARCHAR(191) NULL,
  phone VARCHAR(64) NULL,
  address TEXT NULL,
  logo VARCHAR(500) NULL,
  status ENUM('active','inactive') NOT NULL DEFAULT 'active',
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_businesses_code (business_code),
  KEY ix_businesses_status (status),
  KEY ix_businesses_created_by (created_by)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Existing deployments use the roles in live_db_full_sync_migration.sql.
-- Extend the enum without changing or converting existing rows.
ALTER TABLE users
  MODIFY COLUMN role ENUM('admin','super_admin','business_admin','counsellor','student','processing_officer') DEFAULT NULL;

ALTER TABLE users ADD COLUMN business_id BIGINT UNSIGNED NULL;
ALTER TABLE users ADD KEY ix_users_business_id (business_id);

-- Business ownership columns are nullable to preserve existing records until
-- a Super Admin explicitly maps legacy records to the correct business.
ALTER TABLE leads ADD COLUMN business_id BIGINT UNSIGNED NULL;
ALTER TABLE leads ADD KEY ix_leads_business_id (business_id);
ALTER TABLE applications ADD COLUMN business_id BIGINT UNSIGNED NULL;
ALTER TABLE applications ADD KEY ix_applications_business_id (business_id);
ALTER TABLE student_documents ADD COLUMN business_id BIGINT UNSIGNED NULL;
ALTER TABLE student_documents ADD KEY ix_student_documents_business_id (business_id);
ALTER TABLE student_accounts ADD COLUMN business_id BIGINT UNSIGNED NULL;
ALTER TABLE student_accounts ADD KEY ix_student_accounts_business_id (business_id);
ALTER TABLE counsellors ADD COLUMN business_id BIGINT UNSIGNED NULL;
ALTER TABLE counsellors ADD KEY ix_counsellors_business_id (business_id);
ALTER TABLE processing_officers ADD COLUMN business_id BIGINT UNSIGNED NULL;
ALTER TABLE processing_officers ADD KEY ix_processing_officers_business_id (business_id);

CREATE TABLE IF NOT EXISTS business_admin_invitations (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id BIGINT UNSIGNED NOT NULL,
  business_id BIGINT UNSIGNED NOT NULL,
  token_hash CHAR(64) NOT NULL,
  expires_at DATETIME NOT NULL,
  used_at DATETIME NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_business_invitation_user (user_id),
  UNIQUE KEY uq_business_invitation_token (token_hash),
  KEY ix_business_invitation_expiry (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- OPTIONAL, only run where the inspection confirms these are present and
-- business-owned in this tenant. These statements are intentionally separate.
-- ALTER TABLE lead_educations ADD COLUMN business_id BIGINT UNSIGNED NULL, ADD KEY ix_lead_educations_business_id (business_id);
-- ALTER TABLE lead_activity_logs ADD COLUMN business_id BIGINT UNSIGNED NULL, ADD KEY ix_lead_activity_logs_business_id (business_id);
-- ALTER TABLE chat_conversations ADD COLUMN business_id BIGINT UNSIGNED NULL, ADD KEY ix_chat_conversations_business_id (business_id);
-- ALTER TABLE notifications ADD COLUMN business_id BIGINT UNSIGNED NULL, ADD KEY ix_notifications_business_id (business_id);

-- DELIBERATE ROLE ASSIGNMENT (replace the email; review result first):
-- SELECT id, name, email, role, business_id FROM users WHERE email = 'SUPER_ADMIN_EMAIL';
-- UPDATE users SET role = 'super_admin', business_id = NULL WHERE email = 'SUPER_ADMIN_EMAIL' AND role = 'admin';
-- Do not promote all existing admins automatically.


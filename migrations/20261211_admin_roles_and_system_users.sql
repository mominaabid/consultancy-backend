-- Adds tenant-specific role labels and the profile fields used by system-user invitations.
CREATE TABLE IF NOT EXISTS system_roles (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  business_id BIGINT UNSIGNED NOT NULL,
  name VARCHAR(100) NOT NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_system_roles_business_name (business_id, name),
  KEY ix_system_roles_business (business_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET @has_job_role_id = (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'users' AND column_name = 'job_role_id'
);
SET @ddl = IF(@has_job_role_id = 0,
  'ALTER TABLE users ADD COLUMN job_role_id BIGINT UNSIGNED NULL, ADD KEY ix_users_job_role_id (job_role_id)',
  'SELECT 1');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_address = (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'users' AND column_name = 'address'
);
SET @ddl = IF(@has_address = 0, 'ALTER TABLE users ADD COLUMN address TEXT NULL', 'SELECT 1');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

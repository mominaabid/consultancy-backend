-- Apply after tenant business ownership has been mapped and before deploying
-- code that writes identity_phone / identity_cnic. Safe to rerun per tenant DB.
-- This does not merge users or guess business ownership. Resolve the reported
-- NULL business assignments and duplicates before continuing.

SELECT DATABASE() AS target_tenant_database;
SELECT id, name, email, role FROM users WHERE business_id IS NULL AND role <> 'super_admin' AND id > 0;

-- Preflight: any returned rows must be reviewed before adding unique indexes.
SELECT COALESCE(business_id, 0) AS identity_scope,
       LOWER(TRIM(email)) AS normalized_email, COUNT(*) AS duplicates
FROM users
WHERE email IS NOT NULL AND TRIM(email) <> '' AND is_deleted = 0
GROUP BY COALESCE(business_id, 0), LOWER(TRIM(email)) HAVING COUNT(*) > 1;

-- Add each column independently so this script can recover from a partial run.
SET @has_identity_scope = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='users' AND column_name='identity_scope_id');
SET @ddl = IF(@has_identity_scope=0, 'ALTER TABLE users ADD COLUMN identity_scope_id BIGINT UNSIGNED GENERATED ALWAYS AS (COALESCE(business_id, 0)) STORED', 'SELECT 1');
PREPARE s FROM @ddl; EXECUTE s; DEALLOCATE PREPARE s;
SET @has_identity_email = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='users' AND column_name='identity_email');
SET @ddl = IF(@has_identity_email=0, 'ALTER TABLE users ADD COLUMN identity_email VARCHAR(320) GENERATED ALWAYS AS (NULLIF(LOWER(TRIM(email)), \'\')) STORED', 'SELECT 1');
PREPARE s FROM @ddl; EXECUTE s; DEALLOCATE PREPARE s;
SET @has_identity_phone = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='users' AND column_name='identity_phone');
SET @ddl = IF(@has_identity_phone=0, 'ALTER TABLE users ADD COLUMN identity_phone VARCHAR(64) NULL', 'SELECT 1');
PREPARE s FROM @ddl; EXECUTE s; DEALLOCATE PREPARE s;
SET @has_identity_cnic = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='users' AND column_name='identity_cnic');
SET @ddl = IF(@has_identity_cnic=0, 'ALTER TABLE users ADD COLUMN identity_cnic VARCHAR(32) NULL', 'SELECT 1');
PREPARE s FROM @ddl; EXECUTE s; DEALLOCATE PREPARE s;

-- Preserve existing contact identifiers from their owner profiles. Values are
-- filled only when linked by user_id; no identity is matched by email/CNIC.
UPDATE users u
LEFT JOIN (
  SELECT user_id, MAX(NULLIF(TRIM(phone), '')) AS phone,
         MAX(NULLIF(REGEXP_REPLACE(cnic, '[^0-9]', ''), '')) AS cnic
  FROM counsellors WHERE user_id IS NOT NULL GROUP BY user_id
) c ON c.user_id = u.id
LEFT JOIN (
  SELECT user_id, MAX(NULLIF(TRIM(phone), '')) AS phone,
         MAX(NULLIF(REGEXP_REPLACE(cnic, '[^0-9]', ''), '')) AS cnic
  FROM processing_officers WHERE user_id IS NOT NULL GROUP BY user_id
) p ON p.user_id = u.id
LEFT JOIN (
  SELECT user_id, MAX(NULLIF(TRIM(phone), '')) AS phone
  FROM leads WHERE user_id IS NOT NULL GROUP BY user_id
) l ON l.user_id = u.id
SET u.identity_phone = COALESCE(u.identity_phone, c.phone, p.phone, l.phone),
    u.identity_cnic = COALESCE(u.identity_cnic, c.cnic, p.cnic)
WHERE u.id > 0;

-- Review identity collisions before enforcing the indexes below.
SELECT identity_scope_id, identity_email, COUNT(*) AS duplicate_count
FROM users WHERE identity_email IS NOT NULL AND is_deleted = 0
GROUP BY identity_scope_id, identity_email HAVING COUNT(*) > 1;
SELECT identity_scope_id, identity_phone, COUNT(*) AS duplicate_count
FROM users WHERE identity_phone IS NOT NULL AND TRIM(identity_phone) <> '' AND is_deleted = 0
GROUP BY identity_scope_id, identity_phone HAVING COUNT(*) > 1;
SELECT identity_scope_id, identity_cnic, COUNT(*) AS duplicate_count
FROM users WHERE identity_cnic IS NOT NULL AND TRIM(identity_cnic) <> '' AND is_deleted = 0
GROUP BY identity_scope_id, identity_cnic HAVING COUNT(*) > 1;

-- Remove any old global unique index containing email so identical email
-- addresses can be registered by separate businesses. This leaves ordinary
-- lookup indexes intact and targets only unique keys on users.email.
SET @drop_email_indexes = (
  SELECT GROUP_CONCAT(DISTINCT CONCAT('DROP INDEX `', index_name, '`') SEPARATOR ', ')
  FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'users'
    AND non_unique = 0 AND column_name = 'email'
);
SET @drop_email_sql = IF(@drop_email_indexes IS NULL, 'SELECT 1',
  CONCAT('ALTER TABLE users ', @drop_email_indexes));
PREPARE drop_email_stmt FROM @drop_email_sql;
EXECUTE drop_email_stmt;
DEALLOCATE PREPARE drop_email_stmt;

SET @has_email_key = (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='users' AND index_name='uq_users_business_email');
SET @ddl = IF(@has_email_key=0, 'ALTER TABLE users ADD UNIQUE KEY uq_users_business_email (identity_scope_id, identity_email)', 'SELECT 1');
PREPARE s FROM @ddl; EXECUTE s; DEALLOCATE PREPARE s;
SET @has_phone_key = (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='users' AND index_name='uq_users_business_phone');
SET @ddl = IF(@has_phone_key=0, 'ALTER TABLE users ADD UNIQUE KEY uq_users_business_phone (identity_scope_id, identity_phone)', 'SELECT 1');
PREPARE s FROM @ddl; EXECUTE s; DEALLOCATE PREPARE s;
SET @has_cnic_key = (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='users' AND index_name='uq_users_business_cnic');
SET @ddl = IF(@has_cnic_key=0, 'ALTER TABLE users ADD UNIQUE KEY uq_users_business_cnic (identity_scope_id, identity_cnic)', 'SELECT 1');
PREPARE s FROM @ddl; EXECUTE s; DEALLOCATE PREPARE s;

SHOW INDEX FROM users;

-- Enforce one email, phone, and CNIC per tenant database, regardless of business.
-- Run the preflight queries first and resolve any returned duplicate rows before
-- applying the index changes. Run once against each tenant database.

SELECT DATABASE() AS target_tenant_database;

SELECT identity_email, COUNT(*) AS duplicate_count,
       GROUP_CONCAT(CONCAT(id, ':', COALESCE(business_id, 'NULL')) ORDER BY id) AS users
FROM users
WHERE identity_email IS NOT NULL
GROUP BY identity_email HAVING COUNT(*) > 1;

SELECT REGEXP_REPLACE(identity_phone, '[^0-9]', '') AS normalized_phone, COUNT(*) AS duplicate_count,
       GROUP_CONCAT(CONCAT(id, ':', COALESCE(business_id, 'NULL')) ORDER BY id) AS users
FROM users
WHERE identity_phone IS NOT NULL AND REGEXP_REPLACE(identity_phone, '[^0-9]', '') <> ''
GROUP BY REGEXP_REPLACE(identity_phone, '[^0-9]', '') HAVING COUNT(*) > 1;

SELECT REGEXP_REPLACE(identity_cnic, '[^0-9]', '') AS normalized_cnic, COUNT(*) AS duplicate_count,
       GROUP_CONCAT(CONCAT(id, ':', COALESCE(business_id, 'NULL')) ORDER BY id) AS users
FROM users
WHERE identity_cnic IS NOT NULL AND REGEXP_REPLACE(identity_cnic, '[^0-9]', '') <> ''
GROUP BY REGEXP_REPLACE(identity_cnic, '[^0-9]', '') HAVING COUNT(*) > 1;

-- Remove existing business-scoped keys before changing their generated scope.
SET @drop_identity_keys = (
  -- statistics has one row per indexed column, so DISTINCT avoids emitting
  -- the same DROP clause more than once for a composite key.
  SELECT GROUP_CONCAT(DISTINCT CONCAT('DROP INDEX `', index_name, '`') SEPARATOR ', ')
  FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'users'
    AND index_name IN ('uq_users_business_email', 'uq_users_business_phone', 'uq_users_business_cnic')
);
SET @ddl = IF(@drop_identity_keys IS NULL, 'SELECT 1', CONCAT('ALTER TABLE users ', @drop_identity_keys));
PREPARE s FROM @ddl; EXECUTE s; DEALLOCATE PREPARE s;

UPDATE users
SET identity_phone = NULLIF(REGEXP_REPLACE(identity_phone, '[^0-9]', ''), ''),
    identity_cnic = NULLIF(REGEXP_REPLACE(identity_cnic, '[^0-9]', ''), '')
WHERE identity_phone IS NOT NULL OR identity_cnic IS NOT NULL;

-- A constant scope makes the indexed identity unique across all businesses
-- that share this tenant database.
SET @scope_expression = (SELECT generation_expression FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='users' AND column_name='identity_scope_id');
SET @ddl = IF(@scope_expression='0', 'SELECT 1', 'ALTER TABLE users MODIFY COLUMN identity_scope_id BIGINT UNSIGNED GENERATED ALWAYS AS (0) STORED');
PREPARE s FROM @ddl; EXECUTE s; DEALLOCATE PREPARE s;

SET @has_email_key = (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='users' AND index_name='uq_users_tenant_email');
SET @ddl = IF(@has_email_key=0, 'ALTER TABLE users ADD UNIQUE KEY uq_users_tenant_email (identity_scope_id, identity_email)', 'SELECT 1');
PREPARE s FROM @ddl; EXECUTE s; DEALLOCATE PREPARE s;

SET @has_phone_key = (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='users' AND index_name='uq_users_tenant_phone');
SET @ddl = IF(@has_phone_key=0, 'ALTER TABLE users ADD UNIQUE KEY uq_users_tenant_phone (identity_scope_id, identity_phone)', 'SELECT 1');
PREPARE s FROM @ddl; EXECUTE s; DEALLOCATE PREPARE s;

SET @has_cnic_key = (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='users' AND index_name='uq_users_tenant_cnic');
SET @ddl = IF(@has_cnic_key=0, 'ALTER TABLE users ADD UNIQUE KEY uq_users_tenant_cnic (identity_scope_id, identity_cnic)', 'SELECT 1');
PREPARE s FROM @ddl; EXECUTE s; DEALLOCATE PREPARE s;

SHOW INDEX FROM users;

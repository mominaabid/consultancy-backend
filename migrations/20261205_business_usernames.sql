-- Run once in EVERY tenant database (never in masterdb).
-- This is an additive schema migration. It deliberately does not guess
-- abbreviations or business ownership for existing records.

SELECT DATABASE() AS target_tenant_database;

-- Add columns independently, so a partially applied migration can be resumed.
SET @has_business_abbreviation = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='businesses' AND column_name='business_abbreviation');
SET @ddl = IF(@has_business_abbreviation=0, 'ALTER TABLE businesses ADD COLUMN business_abbreviation VARCHAR(4) NULL AFTER business_code', 'SELECT 1');
PREPARE s FROM @ddl; EXECUTE s; DEALLOCATE PREPARE s;

SET @has_next_user_number = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='businesses' AND column_name='next_user_number');
SET @ddl = IF(@has_next_user_number=0, 'ALTER TABLE businesses ADD COLUMN next_user_number BIGINT UNSIGNED NOT NULL DEFAULT 1 AFTER business_abbreviation', 'SELECT 1');
PREPARE s FROM @ddl; EXECUTE s; DEALLOCATE PREPARE s;

SET @has_username = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='users' AND column_name='username');
SET @ddl = IF(@has_username=0, 'ALTER TABLE users ADD COLUMN username VARCHAR(64) NULL AFTER name', 'SELECT 1');
PREPARE s FROM @ddl; EXECUTE s; DEALLOCATE PREPARE s;

-- Preflight: resolve these manually before rolling out username login.
SELECT id, business_name, business_abbreviation
FROM businesses
WHERE business_abbreviation IS NULL
   OR UPPER(TRIM(business_abbreviation)) NOT REGEXP '^[A-Z]{3,4}$';

SELECT UPPER(TRIM(business_abbreviation)) AS abbreviation, COUNT(*) AS duplicate_count
FROM businesses
WHERE business_abbreviation IS NOT NULL
GROUP BY UPPER(TRIM(business_abbreviation))
HAVING COUNT(*) > 1;

SELECT id, name, email, role, business_id
FROM users
WHERE username IS NULL OR TRIM(username) = '';

-- Unique indexes enforce tenant-local uniqueness. NULL entries remain possible
-- during the manual legacy-account backfill; new account creation always writes one.
SET @has_abbreviation_key = (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='businesses' AND index_name='uq_businesses_abbreviation');
SET @ddl = IF(@has_abbreviation_key=0, 'ALTER TABLE businesses ADD UNIQUE KEY uq_businesses_abbreviation (business_abbreviation)', 'SELECT 1');
PREPARE s FROM @ddl; EXECUTE s; DEALLOCATE PREPARE s;

SET @has_username_key = (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='users' AND index_name='uq_users_username');
SET @ddl = IF(@has_username_key=0, 'ALTER TABLE users ADD UNIQUE KEY uq_users_username (username)', 'SELECT 1');
PREPARE s FROM @ddl; EXECUTE s; DEALLOCATE PREPARE s;

-- Backfill/migration summary: run scripts/migrateBusinessUsernames.js after
-- setting a unique valid abbreviation on every business. Review unresolved rows.
SELECT id, business_name, business_abbreviation, next_user_number
FROM businesses ORDER BY id;
SELECT id, name, email, role, business_id, username
FROM users WHERE username IS NULL OR TRIM(username) = '' ORDER BY business_id, id;

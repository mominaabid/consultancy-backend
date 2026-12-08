-- Run once in each tenant database after deploying the email/name-only code.
-- Removes every index on users.username before dropping that column.
SELECT DATABASE() AS target_tenant_database;

SET @username_indexes = (
  SELECT GROUP_CONCAT(DISTINCT CONCAT('DROP INDEX `', index_name, '`') SEPARATOR ', ')
  FROM information_schema.statistics
  WHERE table_schema = DATABASE()
    AND table_name = 'users'
    AND column_name = 'username'
    AND index_name <> 'PRIMARY'
);
SET @ddl = IF(@username_indexes IS NULL, 'SELECT 1', CONCAT('ALTER TABLE users ', @username_indexes));
PREPARE s FROM @ddl; EXECUTE s; DEALLOCATE PREPARE s;

SET @has_username = (
  SELECT COUNT(*)
  FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'users' AND column_name = 'username'
);
SET @ddl = IF(@has_username > 0, 'ALTER TABLE users DROP COLUMN username', 'SELECT 1');
PREPARE s FROM @ddl; EXECUTE s; DEALLOCATE PREPARE s;

SHOW COLUMNS FROM users;

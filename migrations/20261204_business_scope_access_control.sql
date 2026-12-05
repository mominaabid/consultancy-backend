-- Run in each tenant database before deploying business-scoped access checks.
-- Existing role/module settings become business 1's settings. Safe to rerun.

SELECT DATABASE() AS target_tenant_database;

-- Add business_id only when this tenant database does not have it yet.
SET @has_business_id = (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE()
    AND table_name = 'role_module_permissions'
    AND column_name = 'business_id'
);
SET @add_business_id_sql = IF(
  @has_business_id = 0,
  'ALTER TABLE role_module_permissions ADD COLUMN business_id BIGINT UNSIGNED NOT NULL DEFAULT 1 FIRST',
  'SELECT 1'
);
PREPARE add_business_id_stmt FROM @add_business_id_sql;
EXECUTE add_business_id_stmt;
DEALLOCATE PREPARE add_business_id_stmt;

-- Replace the legacy (role,module_key) primary key with a business-scoped key.
SET @primary_key_columns = (
  SELECT GROUP_CONCAT(column_name ORDER BY seq_in_index SEPARATOR ',')
  FROM information_schema.statistics
  WHERE table_schema = DATABASE()
    AND table_name = 'role_module_permissions'
    AND index_name = 'PRIMARY'
);
SET @replace_primary_key_sql = IF(
  @primary_key_columns = 'role,module_key',
  'ALTER TABLE role_module_permissions DROP PRIMARY KEY, ADD PRIMARY KEY (business_id, role, module_key)',
  'SELECT 1'
);
PREPARE replace_primary_key_stmt FROM @replace_primary_key_sql;
EXECUTE replace_primary_key_stmt;
DEALLOCATE PREPARE replace_primary_key_stmt;

-- Verify. The primary key should list business_id, role, module_key in order.
SHOW INDEX FROM role_module_permissions;
SELECT business_id, role, module_key, is_enabled
FROM role_module_permissions
ORDER BY business_id, role, module_key;

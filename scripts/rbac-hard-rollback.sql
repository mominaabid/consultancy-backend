-- WARNING: Back up each tenant database first and run rbac-export.sql before
-- proceeding. This permanently deletes RBAC tables, role customizations, and
-- assignment history. Run manually only after application code no longer uses RBAC.

-- Drop the users.role_id foreign key if present.
SET @has_users_role_fk = (
  SELECT COUNT(*) FROM information_schema.referential_constraints
  WHERE constraint_schema = DATABASE()
    AND table_name = 'users'
    AND constraint_name = 'fk_users_role_id'
);
SET @ddl = IF(@has_users_role_fk > 0,
  'ALTER TABLE users DROP FOREIGN KEY fk_users_role_id', 'SELECT 1');
PREPARE rbac_rollback_stmt FROM @ddl;
EXECUTE rbac_rollback_stmt;
DEALLOCATE PREPARE rbac_rollback_stmt;

-- Drop the users.role_id index if present.
SET @has_users_role_index = (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE()
    AND table_name = 'users'
    AND index_name = 'ix_users_role_id'
);
SET @ddl = IF(@has_users_role_index > 0,
  'ALTER TABLE users DROP INDEX ix_users_role_id', 'SELECT 1');
PREPARE rbac_rollback_stmt FROM @ddl;
EXECUTE rbac_rollback_stmt;
DEALLOCATE PREPARE rbac_rollback_stmt;

-- Drop users.role_id if present.
SET @has_users_role_column = (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE()
    AND table_name = 'users'
    AND column_name = 'role_id'
);
SET @ddl = IF(@has_users_role_column > 0,
  'ALTER TABLE users DROP COLUMN role_id', 'SELECT 1');
PREPARE rbac_rollback_stmt FROM @ddl;
EXECUTE rbac_rollback_stmt;
DEALLOCATE PREPARE rbac_rollback_stmt;

-- Drop dependent RBAC tables, then their parent tables.
DROP TABLE IF EXISTS rbac_audit_logs;
DROP TABLE IF EXISTS lead_assignments;
DROP TABLE IF EXISTS role_permissions;
DROP TABLE IF EXISTS roles;

-- The legacy users.role and legacy lead columns are intentionally untouched.

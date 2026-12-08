-- Read-only export of RBAC data before a manual rollback.
-- Run against each tenant database and save all three result sets.
SELECT id, lead_id, user_id, assigned_by, assigned_at, unassigned_at
FROM lead_assignments
ORDER BY id;

SELECT id, name, description, is_system, is_locked, lead_scope, created_by,
       created_at, updated_at
FROM roles
ORDER BY id;

SELECT id, role_id, permission_key, created_at
FROM role_permissions
ORDER BY role_id, permission_key;

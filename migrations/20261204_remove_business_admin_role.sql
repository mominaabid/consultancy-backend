-- Convert invited Business Admin accounts to regular Admin accounts while
-- preserving their business_id assignment. Run once per tenant database after
-- 20261204_tenant_businesses.sql. This does not change Super Admin accounts.

UPDATE users
SET role = 'admin'
WHERE role = 'business_admin'
  AND id > 0;

ALTER TABLE users
  MODIFY COLUMN role ENUM('admin','super_admin','counsellor','student','processing_officer') DEFAULT NULL;

-- Verify migrated accounts retain their assigned business.
SELECT id, name, email, role, business_id, is_active
FROM users
WHERE role = 'admin'
ORDER BY id;

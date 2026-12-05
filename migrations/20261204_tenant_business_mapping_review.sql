-- Run after 20261204_tenant_businesses.sql in each tenant database.
-- These are read-only review queries. Do not assign NULL rows until you know
-- which business owns each record; multi-business tenants need an explicit map.
SELECT id, business_name, business_code, status FROM businesses ORDER BY id;
SELECT role, business_id, COUNT(*) AS row_count FROM users GROUP BY role, business_id ORDER BY role, business_id;
SELECT COUNT(*) AS unassigned_users FROM users WHERE business_id IS NULL AND is_deleted = 0;
SELECT COUNT(*) AS unassigned_leads FROM leads WHERE business_id IS NULL AND is_deleted = 0;
SELECT COUNT(*) AS unassigned_applications FROM applications WHERE business_id IS NULL AND is_deleted = 0;
SELECT COUNT(*) AS unassigned_documents FROM student_documents WHERE business_id IS NULL AND is_deleted = 0;
SELECT COUNT(*) AS unassigned_accounts FROM student_accounts WHERE business_id IS NULL;
SELECT COUNT(*) AS unassigned_counsellors FROM counsellors WHERE business_id IS NULL AND is_deleted = 0;
SELECT COUNT(*) AS unassigned_processing_officers FROM processing_officers WHERE business_id IS NULL AND is_deleted = 0;

-- Example only: after reviewing ownership, replace the ID and predicate below.
-- SET @verified_business_id = 1;
-- UPDATE users SET business_id = @verified_business_id WHERE id IN (...verified user IDs...);
-- UPDATE leads SET business_id = @verified_business_id WHERE id IN (...verified lead IDs...);
-- UPDATE applications SET business_id = @verified_business_id WHERE id IN (...verified application IDs...);
-- UPDATE student_documents SET business_id = @verified_business_id WHERE id IN (...verified document IDs...);
-- UPDATE student_accounts SET business_id = @verified_business_id WHERE id IN (...verified account IDs...);


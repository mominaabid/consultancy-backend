-- Company 1 tenant bootstrap: make its current business the default business
-- with primary key 1, then map existing unassigned records to it.
--
-- Run only in Company 1's tenant database, after
-- 20261204_tenant_businesses.sql. Do not run in masterdb or another tenant.
-- Replace the display name/contact details below with the real business data.
-- Review the final verification SELECT before considering the mapping complete.

SELECT DATABASE() AS target_tenant_database;
SELECT id, business_name, business_code FROM businesses WHERE id = 1 OR business_code = 'COMPANY1';

-- Explicit id guarantees this is business #1. If id 1 already belongs to a
-- different business, this leaves it untouched; the guarded mapping below
-- will also leave existing records untouched unless id 1 has code COMPANY1.
INSERT INTO businesses (
  id, business_name, business_code, status
) VALUES (
  1, 'Company 1', 'COMPANY1', 'active'
)
ON DUPLICATE KEY UPDATE id = id;

-- To promote one existing Company 1 admin to Super Admin, review the account
-- first and then run these statements with its real email. Super Admin remains
-- global and is intentionally not assigned to business 1.
-- SELECT id, name, email, role, business_id FROM users WHERE email = 'YOUR_ADMIN_EMAIL';
-- UPDATE users
-- SET role = 'super_admin', business_id = NULL
-- WHERE email = 'YOUR_ADMIN_EMAIL' AND role = 'admin';

-- Map legacy rows that have not already been assigned. Super Admin accounts
-- remain global (business_id NULL); staff/student accounts belong to Company 1.
UPDATE users
SET business_id = 1
WHERE business_id IS NULL
  AND id > 0
  AND role <> 'super_admin'
  AND EXISTS (SELECT 1 FROM businesses WHERE id = 1 AND business_code = 'COMPANY1');

UPDATE leads
SET business_id = 1
WHERE business_id IS NULL
  AND id > 0
  AND EXISTS (SELECT 1 FROM businesses WHERE id = 1 AND business_code = 'COMPANY1');

UPDATE applications
SET business_id = 1
WHERE business_id IS NULL
  AND id > 0
  AND EXISTS (SELECT 1 FROM businesses WHERE id = 1 AND business_code = 'COMPANY1');

UPDATE student_documents
SET business_id = 1
WHERE business_id IS NULL
  AND id > 0
  AND EXISTS (SELECT 1 FROM businesses WHERE id = 1 AND business_code = 'COMPANY1');

UPDATE student_accounts
SET business_id = 1
WHERE business_id IS NULL
  AND id > 0
  AND EXISTS (SELECT 1 FROM businesses WHERE id = 1 AND business_code = 'COMPANY1');

UPDATE counsellors
SET business_id = 1
WHERE business_id IS NULL
  AND id > 0
  AND EXISTS (SELECT 1 FROM businesses WHERE id = 1 AND business_code = 'COMPANY1');

UPDATE processing_officers
SET business_id = 1
WHERE business_id IS NULL
  AND id > 0
  AND EXISTS (SELECT 1 FROM businesses WHERE id = 1 AND business_code = 'COMPANY1');

-- Verify: this should show Company 1 / COMPANY1 and zero unassigned legacy
-- business data (excluding global Super Admin users).
SELECT id, business_name, business_code, status FROM businesses WHERE id = 1;
SELECT role, business_id, COUNT(*) AS users_count
FROM users
GROUP BY role, business_id
ORDER BY role, business_id;
SELECT 'leads' AS table_name, COUNT(*) AS unassigned_rows FROM leads WHERE business_id IS NULL
UNION ALL SELECT 'applications', COUNT(*) FROM applications WHERE business_id IS NULL
UNION ALL SELECT 'student_documents', COUNT(*) FROM student_documents WHERE business_id IS NULL
UNION ALL SELECT 'student_accounts', COUNT(*) FROM student_accounts WHERE business_id IS NULL
UNION ALL SELECT 'counsellors', COUNT(*) FROM counsellors WHERE business_id IS NULL
UNION ALL SELECT 'processing_officers', COUNT(*) FROM processing_officers WHERE business_id IS NULL;

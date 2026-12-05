-- Read-only schema/data inspection. Run against one tenant database before migration.
SELECT DATABASE() AS tenant_database;
SHOW TABLES;
SHOW CREATE TABLE users;
SHOW CREATE TABLE leads;
SHOW CREATE TABLE applications;
SHOW CREATE TABLE student_documents;
SHOW CREATE TABLE student_accounts;
SHOW CREATE TABLE counsellors;
SHOW CREATE TABLE processing_officers;
SHOW CREATE TABLE notifications;
SHOW CREATE TABLE chat_conversations;
SHOW CREATE TABLE application_activity_logs;
SHOW CREATE TABLE lead_activity_logs;
SELECT role, COUNT(*) AS users_count FROM users GROUP BY role ORDER BY role;
SELECT id, name, email, role, is_active FROM users WHERE role = 'admin' ORDER BY id;
SELECT COUNT(*) AS leads_count FROM leads WHERE is_deleted = 0;
SELECT COUNT(*) AS applications_count FROM applications WHERE is_deleted = 0;
SELECT COUNT(*) AS documents_count FROM student_documents WHERE is_deleted = 0;


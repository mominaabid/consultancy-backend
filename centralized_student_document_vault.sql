-- Additive, re-runnable migration for the normalized-email document vault.
-- Existing files stay at their current storage paths; legacy documents are
-- linked into the application link table below.

SET @schema_name = DATABASE();

SET @sql = IF((SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=@schema_name AND table_name='student_documents' AND column_name='student_email')=0,
  'ALTER TABLE student_documents ADD COLUMN student_email VARCHAR(320) NULL AFTER student_id', 'SELECT 1'); PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;
SET @sql = IF((SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=@schema_name AND table_name='student_documents' AND column_name='original_file_name')=0,
  'ALTER TABLE student_documents ADD COLUMN original_file_name VARCHAR(255) NULL', 'SELECT 1'); PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;
SET @sql = IF((SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=@schema_name AND table_name='student_documents' AND column_name='mime_type')=0,
  'ALTER TABLE student_documents ADD COLUMN mime_type VARCHAR(100) NULL', 'SELECT 1'); PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;
SET @sql = IF((SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=@schema_name AND table_name='student_documents' AND column_name='size_bytes')=0,
  'ALTER TABLE student_documents ADD COLUMN size_bytes BIGINT UNSIGNED NULL', 'SELECT 1'); PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;
SET @sql = IF((SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=@schema_name AND table_name='student_documents' AND column_name='uploaded_by_role')=0,
  'ALTER TABLE student_documents ADD COLUMN uploaded_by_role VARCHAR(32) NULL', 'SELECT 1'); PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;
SET @sql = IF((SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=@schema_name AND table_name='student_documents' AND column_name='page_range')=0,
  'ALTER TABLE student_documents ADD COLUMN page_range VARCHAR(40) NULL', 'SELECT 1'); PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

-- Pre-application records have no application. Preserve the live schema's
-- integer widths/sign attributes (including any FK-compatible type) while
-- making the two relationship columns nullable.
SET @student_id_type = (SELECT column_type FROM information_schema.columns WHERE table_schema=@schema_name AND table_name='student_documents' AND column_name='student_id' LIMIT 1);
SET @application_id_type = (SELECT column_type FROM information_schema.columns WHERE table_schema=@schema_name AND table_name='student_documents' AND column_name='application_id' LIMIT 1);
SET @sql = CONCAT('ALTER TABLE student_documents MODIFY COLUMN student_id ', @student_id_type, ' NULL, MODIFY COLUMN application_id ', @application_id_type, ' NULL, MODIFY COLUMN status VARCHAR(32) NOT NULL DEFAULT ''pending'', MODIFY COLUMN uploaded_by VARCHAR(32) NOT NULL DEFAULT ''student''');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

CREATE TABLE IF NOT EXISTS application_document_links (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  application_id INT NOT NULL,
  document_id INT NOT NULL,
  attached_by INT NULL,
  attached_by_role VARCHAR(32) NULL,
  attached_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_application_document (application_id, document_id),
  KEY idx_document_links_document (document_id),
  KEY idx_document_links_application (application_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS document_audit_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  document_id INT NULL,
  student_email VARCHAR(320) NOT NULL,
  application_id INT NULL,
  action VARCHAR(24) NOT NULL,
  user_id INT NOT NULL,
  user_role VARCHAR(32) NOT NULL,
  details JSON NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_doc_audit_email (student_email),
  KEY idx_doc_audit_document (document_id),
  KEY idx_doc_audit_application (application_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Resolve student_email from the current lead foreign key, without altering
-- any existing file paths. Old application_id values become explicit links.
UPDATE student_documents d
JOIN leads l ON l.id = d.student_id
SET d.student_email = LOWER(TRIM(l.email))
WHERE (d.student_email IS NULL OR d.student_email = '') AND l.email IS NOT NULL;

-- Some older uploads were attached to an application without a lead id on
-- the document. Resolve those from the owning application/user as well.
UPDATE student_documents d
LEFT JOIN applications a ON a.id = d.application_id
LEFT JOIN leads al ON al.id = a.lead_id
LEFT JOIN users au ON au.id = COALESCE(a.user_id, al.user_id)
SET d.student_email = LOWER(TRIM(COALESCE(al.email, au.email)))
WHERE (d.student_email IS NULL OR d.student_email = '')
  AND COALESCE(al.email, au.email) IS NOT NULL;

UPDATE student_documents d
SET d.original_file_name = COALESCE(d.original_file_name, SUBSTRING_INDEX(d.file_path, '/', -1)),
    d.uploaded_by_role = COALESCE(d.uploaded_by_role, d.uploaded_by)
WHERE d.file_path IS NOT NULL;

INSERT IGNORE INTO application_document_links
  (application_id, document_id, attached_by, attached_by_role, attached_at)
SELECT application_id, id, uploaded_by_id, COALESCE(uploaded_by_role, uploaded_by), COALESCE(created_at, NOW())
FROM student_documents
WHERE application_id IS NOT NULL AND is_deleted = 0;

-- Student records and leads share normalized email. This backfill associates
-- pre-existing lead uploads with the canonical normalized identity.
UPDATE student_documents
SET student_email = LOWER(TRIM(student_email))
WHERE student_email IS NOT NULL;

SET @sql = IF((SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema=@schema_name AND table_name='student_documents' AND index_name='idx_student_document_vault_identity')=0,
  'CREATE INDEX idx_student_document_vault_identity ON student_documents (student_email, doc_value, is_deleted, status)', 'SELECT 1'); PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;

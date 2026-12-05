-- Backfill legacy uploads from their owning application/lead in each tenant DB.
-- This is safe to rerun and deliberately does not guess from email alone when
-- the same email could belong to several businesses.

SELECT DATABASE() AS target_tenant_database;

UPDATE student_documents d
LEFT JOIN applications a ON a.id = d.application_id AND a.is_deleted = 0
LEFT JOIN leads l ON l.id = COALESCE(d.student_id, a.lead_id) AND l.is_deleted = 0
SET d.business_id = COALESCE(a.business_id, l.business_id)
WHERE d.business_id IS NULL
  AND d.id > 0
  AND COALESCE(a.business_id, l.business_id) IS NOT NULL;

-- Review remaining rows. Assign these only after confirming their owner;
-- uploads without a linked application/lead cannot be safely inferred.
SELECT d.id, d.student_email, d.student_id, d.application_id, d.business_id,
       l.business_id AS lead_business_id, a.business_id AS application_business_id
FROM student_documents d
LEFT JOIN applications a ON a.id = d.application_id
LEFT JOIN leads l ON l.id = d.student_id
WHERE d.business_id IS NULL
ORDER BY d.id;

SELECT business_id, COUNT(*) AS uploaded_document_count
FROM student_documents
WHERE is_deleted = 0
GROUP BY business_id
ORDER BY business_id;

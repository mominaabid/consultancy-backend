-- Run once in each tenant database after the tenant business migration.
-- Legacy inquiries are assigned to Company 1 by default; inquiries already
-- converted to a lead inherit that lead's business.

ALTER TABLE online_queries
  ADD COLUMN business_id BIGINT UNSIGNED NULL AFTER id,
  ADD KEY ix_online_queries_business_id (business_id);

UPDATE online_queries q
LEFT JOIN leads l ON l.id = q.converted_lead_id
SET q.business_id = COALESCE(l.business_id, 1)
WHERE q.business_id IS NULL
  AND q.id > 0;

-- Verify that every existing inquiry is assigned before enabling scoped admin access.
SELECT business_id, COUNT(*) AS inquiry_count
FROM online_queries
GROUP BY business_id
ORDER BY business_id;

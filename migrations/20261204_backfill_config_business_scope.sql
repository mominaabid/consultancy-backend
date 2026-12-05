-- Run once in each tenant database after 20261204_business_scope_supporting_tables.sql.
-- Legacy dropdown/reference values were created before business scoping and
-- belong to the original business (business 1). New business-owned values are
-- left untouched. Safe-update clients can execute this because id is indexed.

SELECT DATABASE() AS target_tenant_database;
SELECT business_id, type, COUNT(*) AS row_count
FROM config_values
GROUP BY business_id, type
ORDER BY business_id, type;

UPDATE config_values
SET business_id = 1
WHERE business_id IS NULL
  AND id > 0;

-- Verify: legacy values should now belong to business 1; NULL rows are only
-- values intentionally created as global by Super Admin after this migration.
SELECT business_id, type, COUNT(*) AS row_count
FROM config_values
WHERE is_deleted = 0
GROUP BY business_id, type
ORDER BY business_id, type;

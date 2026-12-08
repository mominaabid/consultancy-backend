-- Run once in each tenant database after deploying code that no longer reads
-- businesses.business_abbreviation, businesses.logo, or businesses.next_user_number.
SELECT DATABASE() AS target_tenant_database;

-- Drop every index that references the abbreviation before removing its column.
SET @branch_column_indexes = (
  SELECT GROUP_CONCAT(DISTINCT CONCAT('DROP INDEX `', index_name, '`') SEPARATOR ', ')
  FROM information_schema.statistics
  WHERE table_schema = DATABASE()
    AND table_name = 'businesses'
    AND column_name IN ('business_abbreviation', 'logo', 'next_user_number')
    AND index_name <> 'PRIMARY'
);
SET @ddl = IF(@branch_column_indexes IS NULL, 'SELECT 1', CONCAT('ALTER TABLE businesses ', @branch_column_indexes));
PREPARE s FROM @ddl; EXECUTE s; DEALLOCATE PREPARE s;

-- Drop whichever legacy columns exist in this tenant, and safely allow reruns.
SET @branch_columns = (
  SELECT GROUP_CONCAT(CONCAT('DROP COLUMN `', column_name, '`') ORDER BY FIELD(column_name, 'business_abbreviation', 'logo', 'next_user_number') SEPARATOR ', ')
  FROM information_schema.columns
  WHERE table_schema = DATABASE()
    AND table_name = 'businesses'
    AND column_name IN ('business_abbreviation', 'logo', 'next_user_number')
);
SET @ddl = IF(@branch_columns IS NULL, 'SELECT 1', CONCAT('ALTER TABLE businesses ', @branch_columns));
PREPARE s FROM @ddl; EXECUTE s; DEALLOCATE PREPARE s;

SHOW COLUMNS FROM businesses;

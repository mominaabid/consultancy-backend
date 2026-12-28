-- A disconnected Page keeps its previous connection history. Permit the same
-- Page to have historical rows for different businesses while keeping one row
-- per Page within each business. Active cross-business conflicts are checked
-- across tenant databases by the application.

SET @drop_global_page_unique_sql = (
  SELECT IF(
    COUNT(*) > 0,
    'ALTER TABLE meta_connections DROP INDEX uq_meta_connection_page',
    'SELECT 1'
  )
  FROM information_schema.statistics
  WHERE table_schema = DATABASE()
    AND table_name = 'meta_connections'
    AND index_name = 'uq_meta_connection_page'
);
PREPARE drop_global_page_unique_stmt FROM @drop_global_page_unique_sql;
EXECUTE drop_global_page_unique_stmt;
DEALLOCATE PREPARE drop_global_page_unique_stmt;

SET @add_business_page_unique_sql = (
  SELECT IF(
    COUNT(*) = 0,
    'ALTER TABLE meta_connections ADD UNIQUE KEY uq_meta_connection_business_page (business_id, page_id)',
    'SELECT 1'
  )
  FROM information_schema.statistics
  WHERE table_schema = DATABASE()
    AND table_name = 'meta_connections'
    AND index_name = 'uq_meta_connection_business_page'
);
PREPARE add_business_page_unique_stmt FROM @add_business_page_unique_sql;
EXECUTE add_business_page_unique_stmt;
DEALLOCATE PREPARE add_business_page_unique_stmt;

SELECT 'meta_page_reconnect_ready' AS migration_status;

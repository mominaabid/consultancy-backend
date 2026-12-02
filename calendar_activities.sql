CREATE TABLE IF NOT EXISTS calendar_activities (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  title VARCHAR(150) NOT NULL,
  description TEXT NOT NULL,
  activity_date DATE NOT NULL,
  is_completed TINYINT(1) NOT NULL DEFAULT 0,
  lead_id BIGINT UNSIGNED NULL,
  created_by BIGINT UNSIGNED NOT NULL,
  created_by_name VARCHAR(150) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_calendar_activities_date (activity_date),
  KEY idx_calendar_activities_creator_date (created_by, activity_date),
  KEY idx_calendar_activities_lead (lead_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Upgrade installations where the calendar table already exists.
SET @calendar_activity_completion_sql = IF(
  (SELECT COUNT(*) FROM information_schema.columns
   WHERE table_schema = DATABASE()
     AND table_name = 'calendar_activities'
     AND column_name = 'is_completed') = 0,
  'ALTER TABLE calendar_activities ADD COLUMN is_completed TINYINT(1) NOT NULL DEFAULT 0 AFTER activity_date',
  'SELECT 1'
);
PREPARE calendar_activity_completion_stmt FROM @calendar_activity_completion_sql;
EXECUTE calendar_activity_completion_stmt;
DEALLOCATE PREPARE calendar_activity_completion_stmt;

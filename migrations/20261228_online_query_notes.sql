-- Keep each internal note as its own append-only row.
CREATE TABLE IF NOT EXISTS online_query_notes (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  business_id BIGINT UNSIGNED NOT NULL,
  online_query_id INT NOT NULL,
  note TEXT NOT NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY ix_online_query_notes_query (business_id, online_query_id, created_at, id),
  KEY ix_online_query_notes_author (created_by)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Preserve notes saved before this history table existed. The NOT EXISTS
-- check makes this backfill safe to run again.
INSERT INTO online_query_notes (business_id, online_query_id, note, created_by, created_at)
SELECT q.business_id, q.id, q.admin_note, NULL, COALESCE(q.updated_at, q.created_at)
  FROM online_queries q
 WHERE q.business_id IS NOT NULL
   AND NULLIF(TRIM(q.admin_note), '') IS NOT NULL
   AND NOT EXISTS (
     SELECT 1
       FROM online_query_notes n
      WHERE n.business_id = q.business_id
        AND n.online_query_id = q.id
        AND n.note = q.admin_note
   );

SELECT 'online_query_notes_ready' AS migration_status;

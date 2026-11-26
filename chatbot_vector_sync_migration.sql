-- Operational bookkeeping for incremental Pinecone sync; contains no student data.
CREATE TABLE IF NOT EXISTS chatbot_vector_sync_state (
  vector_id VARCHAR(180) PRIMARY KEY,
  source_table VARCHAR(64) NOT NULL,
  source_id VARCHAR(64) NOT NULL,
  chunk_index INT NOT NULL,
  content_hash CHAR(64) NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_chatbot_source (source_table, source_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Records completed indexing runs for the admin activity view. Live percentage
-- progress is not available from the current batch indexer.
CREATE TABLE IF NOT EXISTS chatbot_indexing_runs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  operation ENUM('full', 'sync') NOT NULL,
  status ENUM('running', 'succeeded', 'failed', 'paused') NOT NULL,
  started_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at TIMESTAMP NULL,
  sources_scanned INT UNSIGNED NULL,
  vectors_upserted INT UNSIGNED NULL,
  vectors_deleted INT UNSIGNED NULL,
  records_total INT UNSIGNED NOT NULL DEFAULT 0,
  records_processed INT UNSIGNED NOT NULL DEFAULT 0,
  embeddings_succeeded INT UNSIGNED NOT NULL DEFAULT 0,
  failed_records INT UNSIGNED NOT NULL DEFAULT 0,
  checkpoint VARCHAR(180) NULL,
  pause_requested TINYINT(1) NOT NULL DEFAULT 0,
  error_message VARCHAR(500) NULL,
  INDEX idx_chatbot_run_status (status, started_at),
  INDEX idx_chatbot_run_operation (operation, status, started_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Existing installations receive these columns automatically on chatbot admin/index requests.

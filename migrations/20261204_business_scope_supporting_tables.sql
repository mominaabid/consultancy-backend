-- Run once in each tenant database after 20261204_tenant_businesses.sql.
-- Existing config values remain shared defaults (business_id NULL). New values
-- created by a business admin are stored against that business.

ALTER TABLE config_values
  ADD COLUMN business_id BIGINT UNSIGNED NULL AFTER id,
  ADD KEY ix_config_values_business_id (business_id);

-- Notifications are user-targeted and retain their business for reliable
-- tenant/business reporting and future notification fan-out.
ALTER TABLE notifications
  ADD COLUMN business_id BIGINT UNSIGNED NULL AFTER user_id,
  ADD KEY ix_notifications_business_user (business_id, user_id, created_at);

UPDATE notifications n
JOIN users u ON u.id = n.user_id
SET n.business_id = u.business_id
WHERE n.business_id IS NULL
  AND n.id > 0;

-- Chat conversations belong to the counsellor's assigned business.
-- Run only if chat_conversations exists in this tenant database.
ALTER TABLE chat_conversations
  ADD COLUMN business_id BIGINT UNSIGNED NULL AFTER id,
  ADD KEY ix_chat_conversations_business_id (business_id);

UPDATE chat_conversations cc
JOIN counsellors c ON c.user_id = cc.counsellor_id
SET cc.business_id = c.business_id
WHERE cc.business_id IS NULL
  AND cc.id > 0;

-- Verify supporting table ownership. NULL config values are shared defaults.
SELECT business_id, type, COUNT(*) AS config_count
FROM config_values WHERE is_deleted = 0
GROUP BY business_id, type ORDER BY business_id, type;
SELECT business_id, COUNT(*) AS notification_count
FROM notifications GROUP BY business_id ORDER BY business_id;
SELECT business_id, COUNT(*) AS conversation_count
FROM chat_conversations GROUP BY business_id ORDER BY business_id;

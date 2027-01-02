-- Apply in every tenant database that already has email campaigns enabled.
-- Retain any templates created before visual branding/fallbacks were introduced.
SET @has_email_template_fallback_values = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'email_templates' AND COLUMN_NAME = 'fallback_values'
);
SET @email_template_fallback_values_sql = IF(@has_email_template_fallback_values = 0,
  'ALTER TABLE email_templates ADD COLUMN fallback_values JSON NULL AFTER text_body',
  'SELECT 1');
PREPARE email_template_fallback_values_stmt FROM @email_template_fallback_values_sql;
EXECUTE email_template_fallback_values_stmt;
DEALLOCATE PREPARE email_template_fallback_values_stmt;

SET @has_email_template_branding = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'email_templates' AND COLUMN_NAME = 'branding'
);
SET @email_template_branding_sql = IF(@has_email_template_branding = 0,
  'ALTER TABLE email_templates ADD COLUMN branding JSON NULL AFTER fallback_values',
  'SELECT 1');
PREPARE email_template_branding_stmt FROM @email_template_branding_sql;
EXECUTE email_template_branding_stmt;
DEALLOCATE PREPARE email_template_branding_stmt;

-- Store the nullable month that pairs with year_awarded on lead education.
-- Apply this migration to each tenant database before deploying the API.
ALTER TABLE lead_educations
  ADD COLUMN completion_month TINYINT UNSIGNED NULL AFTER year_awarded;

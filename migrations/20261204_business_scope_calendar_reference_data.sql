-- Run once in each tenant database after the business migration.
-- Existing tenant catalog/calendar data is assigned to its creator's business,
-- falling back to Company 1 for legacy records with no owner information.

ALTER TABLE calendar_activities
  ADD COLUMN business_id BIGINT UNSIGNED NULL AFTER lead_id,
  ADD KEY ix_calendar_activities_business_date (business_id, activity_date);

UPDATE calendar_activities ca
LEFT JOIN leads l ON l.id = ca.lead_id
LEFT JOIN users u ON u.id = ca.created_by
SET ca.business_id = COALESCE(l.business_id, u.business_id, 1)
WHERE ca.business_id IS NULL
  AND ca.id > 0;

ALTER TABLE countries
  ADD COLUMN business_id BIGINT UNSIGNED NULL AFTER user_id,
  ADD KEY ix_countries_business_id (business_id);

UPDATE countries c
LEFT JOIN users u ON u.id = c.user_id
SET c.business_id = COALESCE(u.business_id, 1)
WHERE c.business_id IS NULL
  AND c.id > 0;

ALTER TABLE cities
  ADD COLUMN business_id BIGINT UNSIGNED NULL AFTER user_id,
  ADD KEY ix_cities_business_id (business_id);

UPDATE cities ci
LEFT JOIN countries co ON co.id = ci.country_id
LEFT JOIN users u ON u.id = ci.user_id
SET ci.business_id = COALESCE(co.business_id, u.business_id, 1)
WHERE ci.business_id IS NULL
  AND ci.id > 0;

ALTER TABLE universities
  ADD COLUMN business_id BIGINT UNSIGNED NULL AFTER user_id,
  ADD KEY ix_universities_business_id (business_id);

UPDATE universities un
LEFT JOIN countries co ON co.id = un.country_id
LEFT JOIN users u ON u.id = un.user_id
SET un.business_id = COALESCE(co.business_id, u.business_id, 1)
WHERE un.business_id IS NULL
  AND un.id > 0;

-- Review the resulting ownership before using the scoped configuration pages.
SELECT 'calendar_activities' AS table_name, business_id, COUNT(*) AS row_count
FROM calendar_activities GROUP BY business_id
UNION ALL SELECT 'countries', business_id, COUNT(*) FROM countries GROUP BY business_id
UNION ALL SELECT 'cities', business_id, COUNT(*) FROM cities GROUP BY business_id
UNION ALL SELECT 'universities', business_id, COUNT(*) FROM universities GROUP BY business_id;

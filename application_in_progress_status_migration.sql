-- Add the pre-submission application stage and make it the default.
-- Existing application status values are preserved by this ALTER.

ALTER TABLE applications
  MODIFY COLUMN status ENUM(
    'application in progress',
    'application submitted',
    'offer letter',
    'fee submitted',
    'visa filed',
    'approved',
    'rejected'
  ) NOT NULL DEFAULT 'application in progress';

-- Verify the new value is supported and inspect current application statuses.
SHOW COLUMNS FROM applications LIKE 'status';
SELECT status, COUNT(*) AS application_count
FROM applications
GROUP BY status
ORDER BY status;

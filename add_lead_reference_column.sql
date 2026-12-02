-- Run once against the QUBIX database to persist the lead Reference field.
ALTER TABLE leads ADD COLUMN reference VARCHAR(100) NULL AFTER home_address;

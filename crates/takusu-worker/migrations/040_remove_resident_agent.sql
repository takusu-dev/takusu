-- Remove resident-only metadata; preserve tasks, schedules and work history.
DROP TABLE IF EXISTS event_delivery_claims;
DROP TABLE IF EXISTS event_ledger;
DROP TABLE IF EXISTS devices;
ALTER TABLE settings DROP COLUMN device_priority;

-- Resident event delivery and device arbitration are no longer supported.
-- Task, schedule, conversation, coverage, and work-session data are retained.
DROP TABLE IF EXISTS event_delivery_claims;
DROP TABLE IF EXISTS event_ledger;
DROP TABLE IF EXISTS devices;

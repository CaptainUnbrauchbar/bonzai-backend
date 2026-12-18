-- Power off after the print (AP-44, the owner's decision of 2026-12-19: no automatic off by idle time on the server, a
-- per-job switch instead; docs/ARCHITECTURE.md, "Smart plug").
-- `power_off_after`: 0 or 1. Set at the release or while the job has not ended; when the job ends COMPLETED with it,
-- the bridge switches the printer's plug off once the nozzle has cooled. 0 for every job before this migration.

ALTER TABLE jobs ADD COLUMN power_off_after INTEGER NOT NULL DEFAULT 0 CHECK (power_off_after IN (0, 1));

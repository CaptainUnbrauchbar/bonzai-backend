-- What the notice detectors remember (AP-40, `src/services/channel/notices.ts`), so that a restart of the bridge in
-- the middle of a pause, a finished print or an active HMS error does not report it a second time.
-- `detector`: `print` (the print last seen and how far it was reported: `active`, `paused`, `ended`) or `hms` (the HMS
-- errors reported and still active, or gone for less than a minute). `memory_json`: the detector's memory as JSON,
-- written in the same transaction as the notices it led to. Never a payload, never a name of a person.

CREATE TABLE notice_memory (
  detector TEXT PRIMARY KEY CHECK (detector IN ('print', 'hms')),
  memory_json TEXT NOT NULL CHECK (json_valid(memory_json)),
  updated_at TEXT NOT NULL
) STRICT;

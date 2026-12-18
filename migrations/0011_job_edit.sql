-- What a person sets on a job before it is released (to-do `bridge-job-edit-api`, docs/QUEUE.md "Editing a job").
-- Numbered after the last migration of `main` at the time of writing; other open branches add a 0011 as well, so
-- this file may be renumbered when they are merged first (the runner wants the numbers without gaps).
-- `filament_overrides_json`: the slots chosen by hand, a JSON list of `{ filament_id, target }` (target
-- `{ kind: 'ams', unit, slot }` or `{ kind: 'external' }`), passed as overrides to every pre-flight of the job;
-- NULL when every filament is mapped automatically.
-- `bed_leveling`, `flow_cali`: `off`, `on` or `auto` in `project_file`; `timelapse`: 0 or 1. The defaults are what
-- every start sent before this migration.

ALTER TABLE jobs ADD COLUMN filament_overrides_json TEXT;
ALTER TABLE jobs ADD COLUMN bed_leveling TEXT NOT NULL DEFAULT 'auto' CHECK (bed_leveling IN ('off', 'on', 'auto'));
ALTER TABLE jobs ADD COLUMN flow_cali TEXT NOT NULL DEFAULT 'auto' CHECK (flow_cali IN ('off', 'on', 'auto'));
ALTER TABLE jobs ADD COLUMN timelapse INTEGER NOT NULL DEFAULT 0 CHECK (timelapse IN (0, 1));

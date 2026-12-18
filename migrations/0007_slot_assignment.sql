-- The spools in the slots (AP-33): one row per AMS slot or the external holder that holds a spool of the app. The
-- spool belongs to the app and is read from `spool_copy` by `spool_id`; no foreign key, because a refresh replaces the
-- copy as a whole and a spool may be missing from it for a while. A spool sits in one slot at most.
-- `ams_id` + `tray_id`: the address (the external holder is 255 + 254). `source`: `manual` (assigned through the
-- API, the bridge wrote the slot), `bambu` (an original Bambu spool, known by its spool ID; never written), `scan`
-- (kept free for the assignment after an NFC scan). `tray_uuid`: the Bambu spool ID the slot showed, for a `bambu`
-- row only. `cali_idx`: the K profile the bridge selected last (-1 the printer default; NULL none).

CREATE TABLE slot_assignment (
  ams_id INTEGER NOT NULL CHECK (ams_id BETWEEN 0 AND 255),
  tray_id INTEGER NOT NULL CHECK (tray_id BETWEEN 0 AND 254),
  spool_id INTEGER NOT NULL UNIQUE CHECK (spool_id > 0),
  source TEXT NOT NULL CHECK (source IN ('manual', 'bambu', 'scan')),
  tray_uuid TEXT CHECK (tray_uuid IS NULL OR (length(tray_uuid) = 32 AND tray_uuid NOT GLOB '*[^0-9A-F]*')),
  assigned_at TEXT NOT NULL,
  cali_idx INTEGER CHECK (cali_idx IS NULL OR cali_idx >= -1),
  PRIMARY KEY (ams_id, tray_id),
  CHECK ((source = 'bambu') = (tray_uuid IS NOT NULL))
) STRICT;

-- The bridge's copy of the app's filament spools (to-do `bridge-app-access`, scope: `SpoolCopy`). Spools belong to
-- the app; this is what scanning, loading and printing need of them, so that they work without the internet. A
-- refresh from the app replaces all rows in one transaction; otherwise only the app's answer to a create or a link
-- writes a row. Nothing else edits it.
-- `app_id`: the item's ID in the app, never reused there. Temperatures and weights as the app holds them (one
-- decimal place at most); `quantity_g` is the filament left (`quantity` in the app). `tray_info_idx`: the filament
-- ID set on the spool; `filament_id`: the one to use (the app's `filament_id`, which falls back to the default of the
-- material). `updated_at`: the item's own time in the app; `synced_at`: when the bridge took it.

CREATE TABLE spool_copy (
  app_id INTEGER PRIMARY KEY CHECK (app_id > 0),
  name TEXT NOT NULL,
  material TEXT,
  color_name TEXT,
  color_hex TEXT CHECK (color_hex IS NULL OR (length(color_hex) = 7 AND color_hex GLOB '#[0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F]')),
  maker TEXT,
  diameter_mm REAL,
  nozzle_temp_min REAL,
  nozzle_temp_max REAL,
  bed_temp_min REAL,
  bed_temp_max REAL,
  quantity_g REAL NOT NULL CHECK (quantity_g >= 0),
  nominal_weight_g REAL,
  nfc_uid TEXT CHECK (nfc_uid IS NULL OR (length(nfc_uid) IN (8, 14, 20) AND nfc_uid NOT GLOB '*[^0-9A-F]*')),
  bambu_tray_uuid TEXT CHECK (bambu_tray_uuid IS NULL OR (length(bambu_tray_uuid) = 32 AND bambu_tray_uuid NOT GLOB '*[^0-9A-F]*')),
  tray_info_idx TEXT,
  filament_id TEXT,
  updated_at TEXT NOT NULL,
  synced_at TEXT NOT NULL
) STRICT;

-- A tag and an AMS spool ID point to one spool, as in the app.
CREATE UNIQUE INDEX spool_copy_nfc_uid ON spool_copy (nfc_uid) WHERE nfc_uid IS NOT NULL;
CREATE UNIQUE INDEX spool_copy_bambu_tray_uuid ON spool_copy (bambu_tray_uuid) WHERE bambu_tray_uuid IS NOT NULL;

-- The state of the refreshes: one row. `last_error`: why the last attempt failed (a code of the bridge, never a
-- text of the app, a URL or a token), cleared by the next success.
CREATE TABLE spool_sync (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_attempt_at TEXT,
  last_success_at TEXT,
  last_error TEXT,
  last_error_at TEXT,
  CHECK ((last_error IS NULL) = (last_error_at IS NULL))
) STRICT;

INSERT INTO spool_sync (id) VALUES (1);

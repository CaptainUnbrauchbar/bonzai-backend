-- Build plate on the bed (addition 20, choice B16) and parsed `.gcode.3mf` metadata on jobs (AP-20 / AP-22).
-- `plate.plate_type` is empty (NULL) until a person sets it, survives a start of the bridge, and setting it
-- never touches `plate.state`. Values are the canonical identifiers fixed with AP-20 (`src/shared/plate.ts`).

ALTER TABLE plate ADD COLUMN plate_type TEXT CHECK (
  plate_type IS NULL OR plate_type IN (
    'cool_plate',
    'eng_plate',
    'hot_plate',
    'textured_plate',
    'textured_cool_plate',
    'supertack_plate'
  )
);

-- Parsed metadata from the uploaded `.gcode.3mf` (AP-20). All nullable so existing rows remain valid.
ALTER TABLE jobs ADD COLUMN thumbnail_path TEXT;
ALTER TABLE jobs ADD COLUMN estimated_time_s INTEGER CHECK (estimated_time_s IS NULL OR estimated_time_s >= 0);
ALTER TABLE jobs ADD COLUMN weight_grams REAL CHECK (weight_grams IS NULL OR weight_grams >= 0);
ALTER TABLE jobs ADD COLUMN plate_type TEXT;
ALTER TABLE jobs ADD COLUMN nozzle_diameter REAL CHECK (nozzle_diameter IS NULL OR nozzle_diameter > 0);
ALTER TABLE jobs ADD COLUMN printer_model_id TEXT;
ALTER TABLE jobs ADD COLUMN printer_model TEXT;
ALTER TABLE jobs ADD COLUMN md5 TEXT;
ALTER TABLE jobs ADD COLUMN filaments_json TEXT;
ALTER TABLE jobs ADD COLUMN objects_json TEXT;

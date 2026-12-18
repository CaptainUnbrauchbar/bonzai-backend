-- The print records (AP-27, scope: `PrintRecord`): one row per print – of a queue job, or of a print started at the
-- printer's screen (`job_id` NULL, without file data). Written by `src/services/history/`: a queue job's row in the
-- transaction of the queue's change, a print from the screen from the queue's looks at the printer. A row stays when
-- its job is deleted (no foreign key: job ids are never reused).
-- `sent_at`: the start command went out (queue jobs only); `started_at`: the printer showed the print;
-- `finished_at` and `result` come together. `failure_reason`: why a failed print failed (the queue's reasons).
-- `start_timed_out_at`: the queue gave up on the job's start then (`start_timeout`, the job stays FAILED); when the
-- printer shows the print afterwards all the same, the record goes on and `result` says how the print really ended.
-- `outcome`: what a person said with the plate confirmation (`good`, `bad`), which comes later than the end.
-- `progress_percent`, `layer_current`, `layer_total`: how far the print got, as last reported while it ran.
-- `filaments_json`: per filament of the file the slicer's grams and metres and the slot and spool it was mapped to at
-- the start (AP-34 books the usage per spool from it). `energy_wh`, `price_per_kwh`: for AP-44, empty until then.

CREATE TABLE print_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER UNIQUE CHECK (job_id IS NULL OR job_id > 0),
  request_id INTEGER,
  file_name TEXT,
  plate INTEGER CHECK (plate IS NULL OR plate >= 1),
  print_ref TEXT,
  sent_at TEXT,
  started_at TEXT,
  finished_at TEXT,
  result TEXT CHECK (result IS NULL OR result IN ('completed', 'failed', 'cancelled')),
  failure_reason TEXT CHECK (
    failure_reason IS NULL OR
    failure_reason IN ('upload_failed', 'start_timeout', 'print_failed', 'printer_lost_print', 'bridge_restarted')
  ),
  start_timed_out_at TEXT CHECK (start_timed_out_at IS NULL OR job_id IS NOT NULL),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('good', 'bad')),
  outcome_at TEXT,
  progress_percent INTEGER CHECK (progress_percent IS NULL OR progress_percent BETWEEN 0 AND 100),
  layer_current INTEGER CHECK (layer_current IS NULL OR layer_current >= 0),
  layer_total INTEGER CHECK (layer_total IS NULL OR layer_total >= 0),
  estimated_time_s INTEGER CHECK (estimated_time_s IS NULL OR estimated_time_s >= 0),
  weight_grams REAL CHECK (weight_grams IS NULL OR weight_grams >= 0),
  filaments_json TEXT,
  energy_wh REAL CHECK (energy_wh IS NULL OR energy_wh >= 0),
  price_per_kwh REAL CHECK (price_per_kwh IS NULL OR price_per_kwh >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((finished_at IS NULL) = (result IS NULL)),
  CHECK ((result IS 'failed') = (failure_reason IS NOT NULL)),
  CHECK ((outcome IS NULL) = (outcome_at IS NULL))
) STRICT;

-- One printer: at most one print runs at a time.
CREATE UNIQUE INDEX print_records_one_open ON print_records ((1)) WHERE finished_at IS NULL;

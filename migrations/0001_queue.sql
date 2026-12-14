-- The machine queue (work package AP-22): the jobs and the state of the plate.
-- The rules are in docs/QUEUE.md and in src/services/queue/machine.ts; the constraints below repeat the ones
-- that must hold even if a mistake in the code tried otherwise.

CREATE TABLE jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- The request in the app that this job belongs to, if any. The app owns requests; this is only its id there.
  request_id INTEGER,
  filename TEXT NOT NULL,
  -- Where the uploaded .gcode.3mf lies, relative to the data folder.
  file_path TEXT NOT NULL,
  plate INTEGER NOT NULL CHECK (plate >= 1),
  status TEXT NOT NULL CHECK (
    status IN ('QUEUED', 'UPLOADING', 'STARTING', 'PRINTING', 'PAUSED', 'COMPLETED', 'FAILED', 'CANCELLED')
  ),
  -- Place among the queued jobs, counted from 1 without gaps. Only a queued job has one.
  queue_position INTEGER CHECK (queue_position >= 1),
  -- A job on hold is passed over by the queue. Every new job is on hold until a person releases it.
  on_hold INTEGER NOT NULL DEFAULT 1 CHECK (on_hold IN (0, 1)),
  preflight TEXT NOT NULL DEFAULT 'pending' CHECK (preflight IN ('pending', 'passed', 'blocked')),
  -- How the printer names the print this job started, as far as it tells.
  print_ref TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0, 1)),
  failure_reason TEXT CHECK (
    failure_reason IN ('upload_failed', 'start_timeout', 'print_failed', 'printer_lost_print', 'bridge_restarted')
  ),
  -- What a person said about the print when confirming the plate.
  outcome TEXT CHECK (outcome IN ('good', 'bad')),
  -- The ended job this one is a new attempt of.
  requeued_from INTEGER REFERENCES jobs (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  CHECK ((status = 'QUEUED') = (queue_position IS NOT NULL)),
  CHECK ((status = 'FAILED') = (failure_reason IS NOT NULL))
) STRICT;

-- There is never more than one job on its way to the printer or on it.
CREATE UNIQUE INDEX jobs_one_active ON jobs ((1))
WHERE status IN ('UPLOADING', 'STARTING', 'PRINTING', 'PAUSED');

CREATE UNIQUE INDEX jobs_queue_position ON jobs (queue_position)
WHERE queue_position IS NOT NULL;

-- One row: the plate of the one printer. `unknown` until a person has confirmed it.
CREATE TABLE plate (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  state TEXT NOT NULL CHECK (state IN ('clear', 'occupied', 'unknown')),
  since TEXT NOT NULL,
  -- The job whose print is on the plate or was the last one on it: the one the outcome is asked about.
  -- NULL when the last print was not started by the queue.
  last_job_id INTEGER REFERENCES jobs (id) ON DELETE SET NULL
) STRICT;

INSERT INTO plate (id, state, since) VALUES (1, 'unknown', strftime('%Y-%m-%dT%H:%M:%SZ', 'now'));

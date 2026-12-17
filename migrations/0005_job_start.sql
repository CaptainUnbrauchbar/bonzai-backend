-- What the queue runner keeps of a job's start (AP-24).
-- `hold_reason`: why the bridge put a job back on hold after its start failed before the start command was sent
-- (docs/QUEUE.md); only a queued job has one, and a person's release clears it.
-- `remote_name`: the job's file name on the printer's USB stick (`bonzai-<job id>-<stem>.gcode.3mf`), set once the
-- file is there. The stick cleanup never deletes the file of the job that prints or of a queued job.

ALTER TABLE jobs ADD COLUMN hold_reason TEXT CHECK (
  hold_reason IS NULL OR (
    status = 'QUEUED' AND hold_reason IN ('upload_failed', 'preflight_blocked', 'mapping_changed', 'start_refused')
  )
);
ALTER TABLE jobs ADD COLUMN remote_name TEXT;

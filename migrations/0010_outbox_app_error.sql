-- The app's own error of an outbox entry's last failed try (migration 0009), so that the admin sees why the app
-- refused a parked entry before sending it again (`POST /api/outbox/{id}/retry`, to-do `outbox-retry-parked`).
-- `app_error_code`: the `code` of the app's error body, such as `validation_error`; `app_error_message`: its
-- `message`, at most 500 characters, control characters replaced by spaces. Both `NULL` when the last try failed
-- without an error body of the app (no answer, a time-out) or the entry was not tried yet. Never a header, the token
-- or a payload.

ALTER TABLE outbox ADD COLUMN app_error_code TEXT
  CHECK (app_error_code IS NULL OR length(app_error_code) BETWEEN 1 AND 64);
ALTER TABLE outbox ADD COLUMN app_error_message TEXT
  CHECK (app_error_message IS NULL OR length(app_error_message) <= 500);

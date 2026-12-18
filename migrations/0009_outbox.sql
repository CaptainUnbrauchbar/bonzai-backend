-- The outbox (AP-27, scope: `Outbox`): events and usage bookings waiting for the app, each delivered exactly once –
-- at least once from here, with `id` as the idempotency key, and the app ignores a repeat. `src/services/outbox/`
-- delivers the entries one at a time in the order of `seq`.
-- `id`: a UUID made by the bridge. `kind`: what the entry is, as its caller names it. `method` + `path`: the target in
-- the app. `payload_json`: the body. `state`: `pending` (waits), `delivered`, `parked` (the app refused it for good;
-- `last_error` says why) or `expired` (its time to live ran out before it went out: `expires_at`).
-- `last_error`: a failure code of the bridge (`AppFailure`), never a text of the app; `last_status`: the app's HTTP
-- status with it.

CREATE TABLE outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE CHECK (length(id) = 36),
  kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 64),
  method TEXT NOT NULL CHECK (method IN ('POST', 'PUT')),
  path TEXT NOT NULL CHECK (path GLOB '/api/*'),
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'delivered', 'parked', 'expired')),
  created_at TEXT NOT NULL,
  expires_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TEXT NOT NULL,
  last_attempt_at TEXT,
  last_error TEXT,
  last_status INTEGER,
  delivered_at TEXT,
  CHECK ((state = 'delivered') = (delivered_at IS NOT NULL))
) STRICT;

CREATE INDEX outbox_pending ON outbox (seq) WHERE state = 'pending';

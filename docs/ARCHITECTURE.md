# Architecture and conventions

The detailed reference of the bridge, moved here from `CLAUDE.md` (2026-12-14) so that agents load it only
when they need it. Read the section of the area you change; keep it current in the same pull request.

## Architecture

- Node.js ≥ 24, TypeScript strict, Hono, Vitest. Same layering as the apps once features arrive:
  `routes/` (HTTP, validation with zod) → `services/` (logic) → hardware adapters and SQLite. Services must not
  import from Hono.
- Source runs directly in Node during development (type stripping): relative imports carry the `.ts` extension and
  only erasable TypeScript syntax is allowed (no enums, no parameter properties). `npm run build` rewrites the
  extensions and emits JavaScript to `dist/`.
- `src/app.ts` builds the Hono app without starting a server, so tests call it with `app.request()`.
  `src/index.ts` starts the server; it listens on loopback by default.
- Configuration: `src/config.ts` is the only module that reads the environment. `loadConfig(env)` checks it with
  zod and returns a plain `Config`, or throws a `ConfigError` that names every variable that is missing or
  malformed; `src/index.ts` loads `.env` first, prints the error and exits. A new variable goes into
  `src/config.ts`, `.env.example` and `test/config.test.ts` together. `Config` holds secrets: never log it whole.
- Routes: one file per area in `src/routes/`, each a function that takes what it needs and returns a router from
  `createRouter()` (`src/lib/openapi.ts`); `src/app.ts` mounts them. Every route is declared with `createRoute`
  from `@hono/zod-openapi`, with a tag and a summary, so that `GET /api/openapi.json` – the contract with the
  app – is complete. Invalid input becomes a `validation_error` with the fields concerned. JSON is snake_case.
- Access: every request under `/api/` needs a token, in `Authorization: Bearer <token>` or, as OctoPrint-style
  clients such as OrcaSlicer send it, in `X-API-Key: <token>`. A request with both headers must carry the same token
  in both; two different ones get 401 (`conflictingTokens`) – refusing is safer than letting one header win, as no
  reader of the request can then take another kind of token from it than the bridge did. Both are compared in
  constant time, and the OpenAPI document names both schemes (`bearer`, `api_key`) as alternatives. There are three
  kinds of token (`src/shared/roles.ts`: `admin`, `panel`, `slicer`), all from `.env`. `authenticate`
  (`src/lib/auth.ts`) answers 401 without a valid one. **Every route spreads `...allow('admin', …)` into its `createRoute`**: that refuses the
  other kinds with 403 and writes `x-roles` into the OpenAPI document. `test/access.test.ts` walks the document:
  a route without `x-roles`, or one that lets a kind in that it does not name, fails the test; so does a route
  that is missing from the document. Give a new route the fewest kinds it needs – the panel never gets file
  upload, G-code or settings (it runs the queue, the plate and the slots at the printer; a test lists what it must
  never get); the slicer may upload, read the printer and watch the camera, and nothing else (a test
  lists its routes; see "Device page" for why it reads and watches). A WebSocket handshake from a browser cannot
  carry a header token; it carries a ticket instead (`?ticket=…`, `src/lib/tickets.ts`, B5): fetched over REST with a token, 256 random bits, valid
  for 30 s, once, for the path it was issued for, and of the kind of the token that fetched it, so `allow(...)`
  decides on the WebSocket as on any route. `authenticate` takes a ticket only in a handshake (`Upgrade:
  websocket`) and only without a header token (neither `Authorization` nor `X-API-Key`); tickets live in memory, at
  most 64 waiting. A ticket also keeps the language of the request that fetched it (`Accept-Language`), because a
  browser's handshake carries the browser's languages, not the page's: the live feed sends its texts in it.
- Origins: `src/lib/origin.ts` answers CORS preflights and refuses any request with an `Origin` header that is
  neither in `APP_ORIGINS` nor the bridge's own loopback address (the touch panel). Requests without the header
  (scripts, the slicer's upload, a page's same-origin GET) pass and need a token like all others. The bridge's own
  public address, `https://<server>.<tailnet>.ts.net`, from which OrcaSlicer loads the device page, is not trusted
  from the `Host` header – a page under another name could send any `Host` (DNS rebinding) – but must stand in
  `APP_ORIGINS` beside the app's origin: the page's POST for a ticket and its WebSocket handshakes carry `Origin`. A WebSocket is not covered by CORS, so its handshake
  has to check `Origin` itself: it does, because the handshake runs through the Hono app like any request – the
  same guard refuses another origin with 403 before the ticket is looked at.
- Database: SQLite through the built-in `node:sqlite`. `src/db/database.ts` is the only file that knows the driver;
  everything else uses its `Database` interface (`run`, `get`, `all`, `exec`, `transaction`). SQL stands in the
  services, always with bound parameters. The schema is numbered SQL files in `migrations/` (rules in its README):
  a change is a new file, a released migration is never edited – `src/db/migrate.ts` keeps checksums and refuses
  to start on a changed file or on a database from a newer version. The file is `bridge.sqlite` in `DATA_DIR`;
  tests use `openDatabase(':memory:')`. Timestamps: ISO 8601 UTC to the second, from `isoNow()`.
- Logging: `createLogger` (`src/lib/log.ts`) writes one JSON object per line to stdout; on the server the
  systemd journal stores and rotates them. Use the logger handed in (`AppDeps`), never `console`. Never log the
  configuration, a token, the access code, a header or a query string; field names that look like a secret are
  replaced as a second line of defence. `src/lib/requestLog.ts` writes one line per request.
- Start and stop: `src/index.ts` builds configuration, logger, database and server, in that order, and
  `createShutdown` (`src/lib/shutdown.ts`) stops them in reverse on SIGINT and SIGTERM, with a time limit. A new
  long-lived resource gets a step there (the live connections and the camera connections have one before the HTTP server, which an open
  WebSocket would keep from closing, and so have the NFC reader, whose waiting write request holds its request open,
  and the app access, whose request to the app may hold a create or a link open, and the outbox, whose delivery under
  way is cut off and goes again after the restart; the printer connection one after it, and the print records'
  subscription to the queue before the database). An uncaught fault is logged and
  ends the process; systemd starts a fresh one.
- Queue and plate: `src/services/queue/machine.ts` is the safety-critical core, as pure functions without I/O,
  clock or database: the transitions of a job as one table, the rules of the plate, and `decide`, which says
  whether the next job may start. `docs/QUEUE.md` explains them with the same tables – **change code, tests and
  that page together.** Three things must hold whatever is added: the plate becomes `clear` only through
  `confirmPlate`; `decide` is the only way to a start and starts nothing unless the plate is `clear`; a job that
  has ended never starts again. Never build a path around these two functions, not for a slicer upload, not for
  a test, not for convenience. Names that come from the printer are looked up in a `Map`, never in an object.
  `service.ts` next to it applies these rules to the database (`store.ts` has the SQL; tables `jobs` and `plate`
  from migration `0001_queue.sql`, extended with `plate.plate_type` (B16) and parsed `.gcode.3mf` metadata columns
  in `0002_queue_metadata.sql`, the release mapping in `0003_job_print_mapping.sql` and the whole release
  pre-flight result in `0004_job_preflight_result.sql`, read tolerantly like the stored lists) – one transaction per
  change. `checkPreflight`, `recheckQueued` and a release run the release pre-flight inside that transaction, over
  the live snapshot (`docs/QUEUE.md`, "When the release pre-flight runs"); `preflight-recheck.ts` (stopped on
  shutdown) watches the queue and printer state store and debounces (`RECHECK_DEBOUNCE_MS`, 500 ms) an automatic
  re-check of all `QUEUED` jobs on the first fresh report after start, when the printer returns to sight (reconnect
  or silent gap > `REPORT_STALE_MS`), or when `preflightInputFingerprint` changes (plate type, AMS and
  external-spool trays, nozzle, printer model), plus any newly queued `pending` jobs while the printer is in sight –
  never running while the printer is out of sight or its model is not known yet (no `get_version` answer), so a
  switched-off printer or a missing model never revokes releases. The texts of `preflight_result` are built per
  request in `serialize.ts`. Creating the service *is* a start of the bridge: the
  plate becomes `unknown` (keeping `plate_type`) and a cut-off upload has failed. Setting `plate_type`
  (`setPlateType`) never changes `plate.state` or `since`. A refusal towards a person is an `AppError` (409) with
  a text from the catalog; an event of the bridge that does not fit is a programming error and throws. The schema
  repeats the rules that must never break (one active job, one plate, valid `plate_type` values); keep it that way
  in later migrations. `POST /api/jobs` reads the multipart body in memory, cut off at the file limit (256 MiB by
  default) plus 64 KiB for the form, also when it comes chunked (413 `payload_too_large`). The limit
  (`src/lib/body-limit.ts`, in place of Hono's `bodyLimit`) reads the rest of a body over it and throws it away
  before it answers: a browser reads the answer only after sending the whole body, and `@hono/node-server` closes
  the connection half a second after an answer, so a client still sending met a reset instead of the 413 (Chrome
  sent the upload again). Bounded: at most 1 GiB beyond the limit and 60 s; past that, or when `Content-Length`
  announces more, the 413 goes at once with `Connection: close` (to-do `upload-413-drain-body`);
  `files.ts` and `intake.ts` write the file to `DATA_DIR/files/` (held to the file limit), parse it with AP-20,
  extract plate thumbnails to `DATA_DIR/thumbnails/` and clean up unreferenced files when jobs are deleted;
  internal paths never leave the bridge. `src/services/retention/service.ts` removes the files of old ended jobs at
  the start and every hour (stopped on shutdown; skipped while a job is uploading or starting; only a plain
  `files/<name>` regular file inside the real `files` folder, each deletion re-checked under the database's write
  lock): never a file of a queued or active job or of the job on the plate; of the ended ones the newest `ENDED_JOB_FILES_KEEP` (default 100) keep theirs, together at
  most `ENDED_JOB_FILES_MAX_GIB` (default 20), the oldest going first; rows and thumbnails stay, and a job tells
  whether its file is still there (`has_file`, checked on disk per request); `queue.requeue` refuses a job whose
  file is gone (409, `QueueDeps.fileAvailable`), and `GET /api/queue` and `GET /api/jobs` hold only the newest 50
  ended jobs (`?ended=`, `ended_total`; the SQL limit is in `listJobs`) – the rules in `docs/QUEUE.md`, "The files
  of ended jobs". `wiring.ts` connects MQTT/replay `PrinterStateStore` events (using a real
  `task_id` as `printRef`, none without one; after every connect only once a report of that connection names
  `gcode_state` itself, since the store keeps the values of before an outage; an error of the queue is logged,
  not fatal) and, in simulation mode, a 1 s watcher (stopped on shutdown) to `queue.printerObserved`. `wiring.ts`
  also syncs `plate.type` automatically from fresh P2S build-plate camera detections (`detected_plate_type` mapped
  from `device.plate.cur_id`: `P0101` → `textured_plate`, `P0501` → `eng_plate`) only when `cur_id` differs from
  the one of the fresh report before (kept across reconnects; the first one after a bridge start is the baseline).
  So the `cur_id` reported after a bridge start never sets the plate type, not even an unset one (it can be the
  plate of an earlier print), and after a reconnect only a `cur_id` that changed during the outage does. Stage 11
  at a print start (`stg_cur === 11`, identifying the build plate) adds nothing of its own (to-do
  `plate-type-stage11-stale-cur-id`, 2026-12-18): in idle the P2S never updates `device.plate`, so until its camera
  has answered it reports the plate of the previous print, and the recordings show stage 11 only with an unchanged
  `cur_id`; an unchanged `cur_id` there is not taken, a changed one is taken once. The price: a detection that
  confirms the same plate as before does not correct a manual selection. An unreadable marker (`"00000"`, e.g.
  Cool Plate SuperTack) never overwrites a manual plate selection, and `plate.state` never changes.
  REST routes live in `src/routes/plate.ts` (`GET /api/plate`, `POST /api/plate/confirm`, `PUT /api/plate/type`,
  `POST /api/plate/detect` – admin, panel) and `src/routes/jobs.ts` (`GET /api/queue`, `GET /api/jobs`, `GET /api/jobs/{id}`,
  `GET /api/jobs/{id}/thumbnail`, `POST /api/jobs/{id}/cancel`, `POST /api/jobs/{id}/preflight`, `release` (runs
  the pre-flight first), `hold`, `move`, `requeue`, `DELETE` – admin, panel: the touch panel runs the queue at the
  printer, by the same rules; `POST /api/jobs` – admin only). `plate.type` flows into `GET /api/printer` and
  `GET /api/printer/live`.
- Errors: services throw an `AppError` (`src/lib/errors.ts`, no Hono import) with a code and a function on the
  message catalog; `app.onError` in `src/app.ts` answers `{ "error": { "code", "message", "details"? } }`. An
  unexpected error is logged and leaves as `internal` without its cause. The schema is in
  `src/shared/schemas.ts`, the single source for validation, types and the OpenAPI document.
- Languages: English and German, as in the app and without a library. `src/shared/i18n/api/en.ts` is the source
  catalog, `de.ts` has the same shape through `satisfies` (a missing key is a type error; German in the informal
  "du"). Texts for people never stand in the code. A request is answered in the language of `Accept-Language`,
  otherwise in `DEFAULT_LANGUAGE` (`src/lib/language.ts`); the live WebSocket in the language of its ticket's request,
  with a header token in that of the handshake (the texts of the printer's codes, below).
- Hardware access (printer, NFC reader, Bluetooth smart plug) goes behind interfaces with a mock implementation,
  switched by `MOCK_HARDWARE=true`. Printer and NFC reader have theirs (below); the plug's arrives with AP-44.
- Printer state: `GET /api/printer` (admin, panel, slicer) answers the **printer snapshot**, whose zod schema in
  `src/shared/printer.ts` is the contract with the app: connection (reachable since / unreachable since), state,
  current job, temperatures, AMS units with their trays, the external spool, the plate, firmware, USB stick and
  door. It is an abstraction over the MQTT reports, not a copy: our names and units, and `null` for every value the
  bridge does not know – never a guess. `schema_version` (`PRINTER_SNAPSHOT_VERSION`) is raised with every change an
  existing reader could misread; a new field does not raise it and is added as optional (step 1.7 added
  `filament_id` per filament position, `firmware.modules` and `usb_stick_space`). **`slicer_preset`** per AMS tray
  and on `external_spool`, next to `filament_id` (AP-37, for the OrcaSlicer plug-in, which selects that preset): the
  copy's `slicer_preset` of the spool the slot assignment holds for that position (`slicerPresets` of
  `src/services/slots/service.ts`, added by `snapshot.ts`). `null` for an empty position, one without an
  assignment, a spool whose type names no preset, a spool whose material is not the one the position reports
  (compared as the pre-flight does, `normalizeMaterial`; unknown on either side counts as different – this guards
  above all the external holder, whose assignment no report ends), and whenever the slot values are not fresh (the
  slot service's `freshness()`: an old name could belong to a spool that left meanwhile) – so a released
  assignment or an emptied slot never keeps a name; always
  `null` in the replay. An AMS slot must be reported occupied; the external holder has no sensor (`present` only
  while it feeds), so only a holder known empty has no name. Only the name leaves the spool copy; the slicer key,
  which reads the snapshot, sees nothing else of it.
- The state model (step 1.7), pure functions in `src/services/printer/`, tested against the recordings in
  `test/fixtures/printer/`: `report.ts` tells a status report (`print.command` `push_status`) from the answer to a
  command – answers carry fields with the names of a report and are never merged – and merges partial reports
  (objects key by key, arrays whole, so a pulled tray loses its spool); `model.ts` decodes the merged report into
  typed values and its header names the report field behind each one (Bambu spool by a non-zero `tag_uid` or
  `tray_uuid`; feed position by `device.extruder.info[0].snow`, because with the external spool loaded the P2S
  reports `tray_now` "0" – but no AMS feed while the AMS reads a slot of that unit (a bit of `tray_reading_bits`,
  or the named tray at 1, 5, 17 or 21, outside a print): then snow and `tray_now` point to the slot for moments
  without a feed (HARDWARE.md, recording `slot-insert`), and the feed is `none`; state 27 alone does not count, as
  a loaded slot sits at 27 with its hall bit, so the fill-level estimation after a Bambu read still reads as a feed
  for about 20 s (the model keeps no history); door by bit 0x00800000 of `stat`, confirmed at the printer on 2026-12-17; build plate
  marker by `device.plate.cur_id`, confirmed on 2026-12-17/18). Additive snapshot fields `print_error` (positive
  Bambu error/warning code, e.g. `83918929` = `0500-8051` mismatch, `83918946` = `0500-8062` unread marker),
  `detected_plate_id` and `detected_plate_type` surface on `PrinterSnapshot` without raising `schema_version`, and
  so do (AP-43, "HMS texts" below) `hms` – the active entries of `print.hms`, each
  `{ code: "0300-9600-0003-0001", severity, message }` (`attr` and `code` in hex as the printer's screen shows them,
  severity `fatal`/`serious`/`common`/`info` from the upper half of `code`, `[]` when there are none) – and
  `print_error_message`, the text of `print_error`. The same holds for what the printer is doing and its fans
  (AP-11, decoded only from what the recordings show; the `model.ts` header names the recording behind each value):
  `stage` – `{ code, name, label }` from `stg_cur`, finer than `state`: the 14 numbers the P2S sent in the
  recordings named as ha-bambulab names them (`none` for -1 between prints, `printing`, `homing_toolhead`,
  `identifying_build_plate_type`, `changing_filament`, `cleaning_nozzle_tip`, `auto_bed_leveling`, `heating_hotend`,
  `print_calibration_lines`, `purifying_chamber_air` …, `PRINTER_STAGES`), any other number `unknown` with its
  code, never dropped; `label` in the reader's language from the API catalogs (`printer.stages`, "Unknown stage
  (n)"); `fans` – `{ part_cooling_percent, chamber_percent, heatbreak_percent }` in percent, from the parts of
  `device.airduct` (ids 16 and 32) or the older 0–15 steps (`cooling_fan_speed`, `big_fan2_speed`,
  `heatbreak_fan_speed`, the last rounded up to steps of 10 % because its measured step wobbles between 14 and 15);
  the P2S reports no auxiliary fan; `airduct_mode` – `{ code, name, label }` from `device.airduct.modeCur`, for
  now always `name: unknown` with the code ("Unknown mode (1)"): the P2S sent 1 in every recorded report, idle and
  printing alike, so the recordings cannot confirm ha-bambulab's names (0 cooling, 1 heating). The names are ready
  in `model.ts` and are switched on once someone has read the mode on the printer's screen while the snapshot shows
  1 (to-do `snapshot-fans-airduct-recording`). And `firmware.check` – the **firmware guard**
  (`src/services/printer/firmware.ts`): `TESTED_FIRMWARE` names the printer firmware the bridge was tested with
  (01.03.00.00, with the AMS 2 Pro and filament buffer versions beside it and the date), and the check says
  `tested`, `older`, `newer` or `unknown` (no `get_version` answer yet), comparing the printer's own (`ota`) version
  segment by segment. `watchFirmware` logs one warning per connection when it differs, wired to the store of the
  printer and of the replay in `src/index.ts`; it checks only after the connection's own `get_version` answer,
  because the state keeps the previous connection's versions until then. It informs and refuses nothing: a refusal
  would lock the owner out after an automatic update. It sits in the snapshot rather than `GET /api/health` because
  the app and the panel read the snapshot and its firmware already. **After a new firmware is tested** (the owner's
  checks at the printer pass on it): raise the versions and the date in `TESTED_FIRMWARE`, with scope section 4 item
  1 and `docs/HARDWARE.md` of the main repository, then release and deploy the bridge – the running bridge compares
  with the constant of its own build, so it warns until the release is on the server;
  unconfirmed values (probable chamber temperature) stay in `unverified` and never reach the snapshot. `state.ts` is the reducer over time: events `connected`, `disconnected` and `message`, each
  with its own time; it keeps reachable since / unreachable since, the time of the last report, the start of a
  print the bridge saw begin (`null` for one already running at the first report) and the firmware from the answer
  to `get_version`. While the printer is unreachable the last values stay and the state is `unknown`. Because the
  merge keeps every value across an outage, the reducer also notes which pieces of the report the slot details are
  decoded from a status report of the current connection has carried (`slot_parts`, emptied at every connect and
  disconnect; see "AMS slots and spool assignment", fresh slot values).
  `createPrinterStateStore` wraps the reducer as a `PrinterStateSource`, fed by an adapter.
- Printer sources: `src/services/printer/snapshot.ts` puts the snapshot together from a `PrinterStateSource`
  (`src/services/printer/source.ts`) and the plate of the queue – the plate never comes from the source. The source
  names itself in `source`, so the app can mark a simulation or a replay. With `MOCK_HARDWARE=true` `MOCK_PRINTER`
  chooses between two: `simulation` (the default), the **simulation**
  (`src/adapters/printer/simulation.ts`), a clock-driven made-up printer that walks idle → preparing → printing →
  paused → finished (every second cycle failed) → unreachable in eight minutes, as a pure function of the time.
  With real hardware the **MQTT adapter** (`src/adapters/printer/mqtt.ts`, step 1.8) feeds the state store:
  MQTT.js over TLS on port 8883 without certificate check and, with an IP address as `PRINTER_HOST`, without SNI;
  user `bblp`, the access code as password; it subscribes to `device/<serial>/report` and sends nothing but
  `pushall` and `get_version` after every connect – reading only. MQTT.js's own reconnect is off: after a lost or
  failed connection the adapter waits 1 s, 2 s, 4 s … up to 60 s, and starts at 1 s again once a connection brought a
  report; the MQTT keepalive (30 s) finds a connection that died silently. `connected` (the broker accepted the
  login) and `disconnected` events give reachable since / unreachable since. It logs connects, losses, the first
  failure of a row (warn) and a refused login (error, once per row), with the error code only – never the host, the
  serial number, the access code or an error message, which names the address. Its tests run against an aedes broker
  behind TLS on 127.0.0.1 (`test/printer/fake-printer.ts`). With `MOCK_PRINTER=replay` the **replay**
  (`src/adapters/printer/replay.ts`, step 1.9) plays the recording named by `MOCK_PRINTER_RECORDING` (NDJSON as
  `spikes/printer/record.ts` writes it, gzipped or not; read by `recording.ts`, a file that cannot be read stops the
  start) into the same state store as the MQTT adapter, so it shows what the bridge shows at the printer: the reports
  at their recorded gaps divided by `MOCK_PRINTER_SPEED` (default 1; one gap at most 30 s), the events stamped with
  the time of playback; at the end it is "disconnected" for 5 s and starts again. The snapshot's `source` is
  `replay`.
- Live printer API (step 1.10): the snapshot over REST (`GET /api/printer`), its changes over a WebSocket
  (`GET /api/printer/live`, admin, panel and slicer). B4: `upgradeWebSocket` of `@hono/node-server` with `ws` as the
  WebSocket server (`src/lib/websocket.ts`, `noServer`, no compression, at most 4 KiB per message from a client –
  the feed expects none – larger closes with 1009). The handshake goes through the Hono app like any request:
  request log (path only, never the query with the ticket), origin guard, token or ticket, `allow(...)`, and only
  then the route upgrades; a plain GET gets 426 `upgrade_required`, a full feed 503 `unavailable`. A refused
  handshake has no body; a browser sees close code 1006. A browser fetches a ticket first:
  `POST /api/printer/live/ticket` (admin, panel, slicer) answers `{ ticket, expires_at, expires_in_seconds }`, and the
  client opens `wss://…/api/printer/live?ticket=…`, with a new ticket for every connection. Messages
  (`src/shared/live.ts`, documented in the OpenAPI document under the 101 answer of the route) are JSON texts with a
  `type`; a reader ignores a type it does not know: `{"type":"snapshot","snapshot":{…}}`, the whole snapshot of
  `GET /api/printer` with its own `schema_version`, first right after the connection opens and then whenever it
  changed (`generated_at` alone is no change); `{"type":"heartbeat","sent_at":"…"}` after 30 s without another
  message; for the admin and the panel (not the slicer) `{"type":"nfc","event":…,"state":{…}}` with the NFC state
  right after the first snapshot and at every NFC event, unthrottled (see "NFC reader"); for the admin and the
  panel also `{"type":"slots","event":…,"slots":[…]}` with the spools in the slots right after that and at every
  change of an assignment (see "AMS slots and spool assignment"). The feed
  (`src/services/printer/live.ts`, no Hono) reads the snapshot every 250 ms while a client is
  connected – the same path for MQTT, replay, simulation and the plate of the queue – and sends a client the new
  one when it differs from its last and that one is at least 1 s old: a first change goes out within 250 ms, a burst
  is coalesced into one message a second, the last state always arrives. Each client has a language (its ticket's,
  else its handshake's `Accept-Language`, else `DEFAULT_LANGUAGE`): a check reads the snapshot once per language that
  a due client has and serialises it once for all of them; the texts follow the codes alone, so a change shows in
  every language at once. It pings every 30 s and cuts off a client
  that did not answer the previous ping or has over 1 MiB waiting to be sent; at most 16 connections (close 1013
  for one that slips past the check of the handshake). At the stop it closes every connection with 1001, waits up
  to 1 s for the answers and cuts off the rest.
- HMS texts (AP-43): the printer reports codes only – HMS entries and `print_error`. `src/services/hms/catalogue.ts`
  says what they mean in English and German, and the snapshot service adds the text in the reader's language
  (`hms[].message`, `print_error_message`). The texts are Bambu Lab's HMS lists, and Bambu Lab claims copyright in
  its content and data without a licence; ha-bambulab (MIT), the template of `../docs/OPEN_SOURCE.md`, keeps a copy
  of them, but its licence covers its code, not Bambu Lab's texts. So **no text of Bambu Lab is in the repository**
  (the tests use made-up ones): `npm run hms:fetch` (`scripts/fetch-hms-catalogue.mjs`, pure part
  `src/services/hms/build.ts`) fetches ha-bambulab's `hms_en.json.gz` and `hms_de.json.gz` from GitHub at a pinned
  commit (`HA_BAMBULAB` in `build.ts`, the last commit that changed them, 2026-11-26), picks per code the text
  listed for the P2S, else the one most models share, and writes `<DATA_DIR>/hms-catalogue.json` (format 1:
  `source` with name, URL, commit, date and a notice whose texts these are; `hms` code → `[en, de]`, 16 hex digits;
  `print_error` the same with 8; `null` where a language has none; the codes in a fixed order – sorted, except
  that JavaScript lists all-digit codes below 2^32 such as `18008003` first – so a commit gives the same file byte
  for byte). The Ansible role runs it at every deploy (`bridge_hms_texts`); not Bambu Lab's own endpoint,
  because the scope rules out Bambu Lab's cloud APIs. Measured 2026-12-18: 6267 HMS and 1663 `print_error` codes
  (every model's, the packed lists do not say which a P2S has), 2.1 MB on disk, about 4.7 MB of heap, read in about
  40 ms; for about a quarter of the HMS codes Bambu Lab's current P2S list words it otherwise (older wording, or the
  shared text of other models). The bridge reads the file once at start, needs no network for it and never throws: a
  missing file is logged as info with the hint, a broken one as a warning; the snapshot then carries the codes alone.
  Lookup: the file's text in the language asked for, then our own text, then the file's English text, else `null`.
  Our own texts (`hms.printErrors` in the API catalogs) cover the codes confirmed on the P2S: `0300-400C` (stopped),
  `0500-8051` (plate mismatch), `0500-8062` (plate marker unread). A code without text keeps `message` `null`, and
  every reader shows the code then – never nothing. To refresh the texts, bump `HA_BAMBULAB.ref` and `date` (or
  `--ref`) and deploy.
- One host, one process setup: printer connection, queue, database, API and the local hardware all run on the
  home server.
- The bridge also serves a small touch-panel page for the display on the server, shown by Chromium in `cage`
  (kiosk) over loopback: bilingual, without text input (`cage` has no on-screen keyboard), with a token of its own
  that cannot upload files, send G-code or change settings.
- Kiosk path (role `kiosk`, `deploy/ansible/README.md`): `cage` runs Chromium full screen on tty1 → Chromium loads
  `/panel?lang=de` from a loopback proxy (`127.0.0.1:8788`, `proxy.mjs`, its own unit) → the proxy adds the panel
  token to requests to `/api/*`, forwards WebSocket upgrades without a key (the page gets a ticket first), rewrites
  `Origin` and `Host` to the bridge's loopback address and talks to the bridge on `127.0.0.1:8787`. **The page never
  holds the token**: it stays in a root-only file that systemd hands to the proxy as a credential, and the bridge's
  own rules (`allow(...)`, no upload, G-code or settings for the panel) still apply behind it.
- Deployment (steps 1.11 and 1.12; details and commands in `deploy/ansible/README.md`): the server is provisioned
  with the Ansible playbook in `deploy/ansible/`, run on the server itself – Windows cannot be an Ansible control
  node – from a checkout brought over as a git bundle, because the server has no GitHub credentials. The bridge and
  go2rtc run as plain systemd services, without containers (`../docs/DECISIONS.md`). Node.js 24 comes from
  NodeSource's package source (B10). The playbook exports the requested commit from the checkout into
  `/opt/bruno-bridge/releases/<commit>/`, builds it there as an account of its own (`npm ci`, build,
  `npm prune --omit=dev`) and links it as `current` (B11). The service runs as `bruno` on `127.0.0.1:8787`,
  hardened (read-only except `DATA_DIR` = `/var/lib/bruno-bridge`), and restarts after any exit. Its
  configuration is `/etc/bruno-bridge/bridge.env`, read by systemd: created once with random tokens, the printer's
  values entered by hand on the server, never in a repository. Logs go to the journal, whose size the `base` role
  limits. Tailscale Serve publishes the bridge at `https://<server>.<tailnet>.ts.net/` in the tailnet; the bridge
  knows nothing of it (`../docs/DECISIONS.md`, E3). A timer copies `bridge.sqlite` every night with SQLite's
  online backup into `/var/backups/bruno-bridge` and keeps 14 copies – on the server only, no copy elsewhere yet.
- Camera (step 1.12, decided 2026-12-17): go2rtc holds the printer's one RTSPS connection (`rtspx://`, port 322) and
  passes H.264 through without transcoding. Its API and web page have no authentication, so they listen on loopback
  only and are **never published** – not through Tailscale Serve, not in the home network. **The app reaches the
  camera through the bridge.** Rejected: Tailscale Serve on a path straight to go2rtc (anyone in the tailnet could
  add streams or restart go2rtc), and go2rtc's own basic authentication (a second secret in the app, no token
  kinds). The playbook sets go2rtc up this way (`deploy/ansible/README.md`, role `go2rtc`).
- Camera relay (to-do `camera-relay-route`): `GET /api/camera/live` (admin, panel, slicer) is a WebSocket that speaks
  go2rtc's own protocol, so go2rtc's player `video-rtc.js` points at it; each viewer gets a WebSocket of its own to
  go2rtc's `/api/ws?src=<GO2RTC_STREAM>` (`src/adapters/camera/go2rtc.ts`), and `src/services/camera/relay.ts`
  (no Hono, no `ws`) joins the two. The viewer never names the stream or a path: the bridge sets `src` itself and
  drops the viewer's query. Over the WebSocket go the WebRTC signalling and, as the fallback, MSE video; with WebRTC
  the video itself flows directly between the browser and go2rtc's port 8555 (TCP and UDP, all interfaces; go2rtc
  offers its addresses in the home network and in the tailnet, no public STUN server), and go2rtc's player closes
  the WebSocket once the video plays – the WebRTC session goes on without it. Where that port cannot be reached,
  MSE carries the video (about 1.8 Mbit/s) through the bridge and Tailscale Serve. Messages (go2rtc 1.10,
  `www/video-rtc.js`, `internal/api/ws`): JSON texts `{type, value}` and binary fMP4 from go2rtc. From the viewer
  only `webrtc/offer`, `webrtc/candidate` and `mse`, each with a string value, re-serialised as `{type, value}`;
  any other type gets go2rtc's own error shape `{"type":"error","value":"<type>: not available through the
  bridge"}` from the bridge and never reaches go2rtc – `webrtc` (the JSON offer, whose `ice_servers` go2rtc would
  contact), `mp4`, `hls` (needs go2rtc's HTTP paths) and `mjpeg` (transcodes). Binary from the viewer closes with
  1003, a text that is not such an object with 1007. From go2rtc only `webrtc/answer`, `webrtc/candidate`, `mse`,
  `error` and binary messages; other types are dropped. Access as for the live API: origin guard, token or a
  ticket from `POST /api/camera/live/ticket` (bound to the camera path; a live ticket does not open it, nor the
  other way round), `allow('admin', 'panel', 'slicer')` – the touch panel shows the camera, and so does the
  device page in OrcaSlicer, which carries the slicer's key. Limits: 4 viewers at once (each is a consumer of
  go2rtc; 503 in the handshake, 1013 for one that slips past), 64 KiB per message from a viewer (the WebSocket
  server's `maxPayload`, 1009; a browser's offer is a few kilobytes – the live feed keeps its own 4 KiB), 4 MiB per
  message from go2rtc, a viewer with more than 2 MiB waiting to be sent (some 9 s of video) is cut off, at most 32
  messages wait while go2rtc's WebSocket opens (1008 beyond), the handshake with go2rtc may take 5 s, a ping every
  30 s cuts off a viewer that did not answer the previous one. Either side closing closes the other: go2rtc
  unreachable or gone closes the viewer with 1014 and the reason "The camera is not reachable" or "The camera
  connection closed" (logged with the error code only, never go2rtc's address); a viewer gone closes go2rtc's
  WebSocket, which ends its consumer. At the stop (a step before the HTTP server) every viewer gets 1001 and
  go2rtc's side is closed at once. `GET /api/camera` (admin, panel, slicer) answers `{ "available": bool }`: whether a
  camera is set up – a route of its own rather than a snapshot field, because the camera is no printer state and
  its access may differ (the slicer); the snapshot stays as it is. `GO2RTC_URL` (default `http://127.0.0.1:1984`
  with real hardware; with `MOCK_HARDWARE=true` no camera unless it is set; `off`: no camera – an empty value means
  the default, as for every variable) and `GO2RTC_STREAM` (default `printer`; a plain name, because go2rtc would
  take a URL in `src` as a new source). The address for the app is the bridge's own (B6) plus the route:
  `wss://<server>.<tailnet>.ts.net/api/camera/live`.
- Camera in the app (for its task): fetch `GET /api/camera`; if `available`, fetch a ticket with
  `POST /api/camera/live/ticket` and open `wss://<bridge>/api/camera/live?ticket=…`. The simplest player is
  go2rtc's own `www/video-rtc.js` (MIT, one file, from the pinned version 1.10.0), with `mode = 'webrtc,mse'`
  (`hls`, `mp4` and `mjpeg` do not pass the bridge), `pcConfig.iceServers = []` (its default asks public STUN
  servers, which the camera decision rules out and the tailnet does not need) and `src` set to that URL. Its reconnect reuses the URL, and a ticket opens one connection only, so subclass
  `VideoRTC` and fetch a new ticket in `onconnect()` before calling the original (`onconnect` is synchronous: set
  `wsURL` and call it once the ticket is there). A minimal client of its own instead: an `RTCPeerConnection` with
  a recvonly video transceiver, send `{"type":"webrtc/offer","value":sdp}` and each candidate, apply
  `webrtc/answer` and `webrtc/candidate`; for MSE send `{"type":"mse","value":"avc1.640029"}`, create a
  `SourceBuffer` with the MIME type of the `mse` answer and append every binary message. Close codes: 1014 the
  camera is away (retry after a growing delay), 1013 too many viewers.
- Device page (`orca-device-tab-page`, done 2026-12-18): `GET /device` serves a read-only page with the camera
  and the print status for OrcaSlicer's Device tab. In OrcaSlicer 2.5.4 a Bambu printer preset with a third-party
  print host turns the Device tab into a web view (WebView2 on Windows) of the host's "Device UI" URL
  (`print_host_webui`); the owner enters `https://<server>.<tailnet>.ts.net/device` there. Tried on 2026-12-17: the
  page load itself carries no key, the page's own requests (fetch, XHR) carry the preset's API key as `X-API-Key`,
  a WebSocket handshake does not. So the page is served outside `/api` without a token, and its requests go to the
  API like the app's: `GET /api/printer`, `POST /api/printer/live/ticket` and the live WebSocket, `GET /api/camera`,
  `POST /api/camera/live/ticket` and the camera WebSocket. The preset's API key is the key of the upload, the slicer
  token, so the slicer kind may read the printer and watch the camera – OrcaSlicer holds one key per printer
  preset and sends exactly that one, so a read-only kind of its own could not be set up there; nothing that
  controls anything is open to it. A side effect: the filament-sync plug-in (`spikes/orca-plugin`) can use the
  slicer token instead of the panel token. The page's origin, the bridge's own tailnet address, must be in
  `APP_ORIGINS` (see "Origins"); without it the page shows one line naming the variable.
  Files: `public/device/` – `index.html`, `device.js` (DOM, feed, camera), `logic.js` (pure: texts, language,
  formatting, the messages of the live API, the reconnect delay; tested in `test/device-logic.test.ts`, types in
  `logic.d.ts`), `device.css`, and `vendor/video-rtc.js`, go2rtc's player from tag v1.10.0 (the version the
  go2rtc role pins), unchanged, and the two typefaces (`vendor/*.woff2`, OFL), with their licences and sources in
  `vendor/NOTICE`. No build step: plain ES modules.
  `src/routes/device.ts` serves them from a fixed list (`/device`, `/device/`, `/device/assets/<name>`), so no other
  file and no path a request names can be reached; it reads them on every request (a few kilobytes, once per
  view), from `public/` beside `src/` and `dist/`, which a release, exported from the whole commit, has. Headers: a
  CSP of `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; media-src 'self' blob:;
  img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` (`connect-src 'self'` covers the
  same origin's `wss:` in CSP 3, as in Chromium; `font-src 'self'` for the bundled typefaces; `blob:` for the player's MSE; WebRTC needs no source; no inline
  script or style – the script sets custom properties through the CSSOM), `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`, a `Permissions-Policy` without camera, microphone and location, and
  `Cache-Control: no-store` for the page, `no-cache` for its files. The page has no control, no text input, and
  never reads a key from the URL or asks for one.
  Behaviour: the live feed fetches a ticket and opens `/api/printer/live`; it ignores message types it does not
  know, takes 60 s without a message as a dead connection, and reconnects after 1 s, 2 s, 4 s … 30 s with a new
  ticket, polling `GET /api/printer` every 5 s until the WebSocket delivers again; a snapshot whose
  `schema_version` is not the page's (1) shows a note instead of values. The camera: `GET /api/camera`; with a
  camera, a subclass of go2rtc's `VideoRTC` with `mode = 'webrtc,mse'`, `media = 'video'` and no ICE servers,
  whose `onconnect()` fetches a ticket, opens through the original and clears the URL at once, so that no
  reconnect – the player's own after a close (at most one per 15 s), after a failed WebRTC connection or after the
  tab was hidden – reuses a spent ticket. States: `live`, `connecting`, `camera off` (none set up), `camera
  unreachable` (1014), `too many viewers` (1013), `offline`, on an opaque dark chip at the top left of the frame in
  both themes, so that it reads over a bright picture: `[live]` in light red `#FF7B72` (7.3:1 on the chip), the
  brackets and the other states in the chip's light tones (owner, 2026-12-18, `device-camera-live-badge-red`; the
  app's camera follows the same rule). Texts in English and German (`navigator.language`,
  which WebView2 takes from the system; `?lang=en|de` overrides), in the design of the main repository's
  `docs/DESIGN.md` (variant A, the OrcaSlicer look): Orca's greys and teal, the page's ground Orca's window colour
  (`#FFFFFF` / `#2D2D31`) with outlined boxes only, so that it blends into the tab; Inter for text and labels (sentence
  case), JetBrains Mono for figures, codes and the bracket states. Theme: `pickTheme` in `logic.js` (tested) takes
  `?theme=light|dark` of the URL first (it may stand beside `lang`; the owner sets it in the printer's Device UI
  to match OrcaSlicer's theme, as the web view neither follows it nor, from a remote page, gets Orca's own
  `data-orca-theme`), then a `data-orca-theme` attribute on `<html>` should Orca ever set one (watched, so also
  when it comes later), otherwise `prefers-color-scheme`, which WebView2 takes from Windows. `device.js` writes the
  result to `data-theme` on `<html>` – an attribute, so the CSP needs no inline script or style – and
  `device.css` keys its tokens on it, with the media query as the fallback for a page whose script did not run.
  Fonts: OrcaSlicer runs on Windows, where Inter is not installed, so the bridge serves the Latin subsets of Inter
  (`@fontsource-variable/inter` 5.3.2, 48 kB) and JetBrains Mono (`@fontsource-variable/jetbrains-mono` 5.3.1,
  40 kB), both variable woff2 under the SIL OFL 1.1, from `public/device/vendor/` with their licence texts and
  `NOTICE` (not dependencies of the bridge; taken unchanged from the packages), through the same fixed list and
  `font-src 'self'`. German umlauts and ß are in the subset; no font CDN. A 401 (no key: opened in a plain
  browser) stops the page with one line saying that it belongs in OrcaSlicer's Device tab with the slicer key in
  the printer preset; a 403 says to add the page's origin to `APP_ORIGINS`. Confirmed live inside OrcaSlicer's Device
  tab on the server (2026-12-18; follow-up `device-camera-live-badge-red`).
- OrcaSlicer plug-in (AP-37, `orca-plugin/`, not part of the build or of `npm run check`): one Python file that
  OrcaSlicer 2.5.4 loads on the owner's desktop. Its printer agent `bruno-bridge`, chosen in the bridge's printer
  preset, turns `GET /api/printer` into printer-shaped status messages, so OrcaSlicer's own AMS sync sets the
  filament slots and colours; its script part then moves each slot to the preset the snapshot names
  (`slicer_preset` per tray and for the external spool, see the printer snapshot above) or to the user's preset with the slot's
  `filament_id`. It reads with the preset's print host and API key (the slicer token, in `X-API-Key`), follows no
  redirect (the key goes to the print host only, so the bridge must answer `/api/printer` at that address itself)
  and stops with a notice on a `schema_version` other than 1, so a change that raises it needs a new plug-in too. Install
  guide, the fields it reads and the `slicer_preset` contract: `orca-plugin/README.md`; tests:
  `python -m unittest` in that folder.
- Touch panel (AP-45, `touch-panel-layout` done 2026-12-18, B12): `GET /panel` serves the kiosk page for the 8-inch display
  next to the printer (Waveshare 8DP-CAPLCD, landscape `1280 × 800` at `kiosk_scale: 1.5` → `853 × 533` CSS px;
  the scale is Chromium's page zoom, the output of cage stays at 1 so that text is sharp).
  Same serving model as `/device`: outside `/api` and without a token, static files from `public/panel/` (`index.html`,
  `panel.js`, pure `logic.js` + `logic.d.ts` tested in `test/panel-logic.test.ts`, `panel.css`, `icon.svg`) served by
  `src/routes/panel.ts` from a fixed allowlist (`/panel`, `/panel/`, `/panel/assets/<name>`), reusing both vendored
  typefaces (`Inter` and `JetBrains Mono`, OFL 1.1) from `public/device/vendor/` (no font CDN, works offline). Strict
  CSP without `media-src` (no live camera on the panel by default), `img-src 'self'` for job thumbnails
  (`/api/jobs/{id}/thumbnail`), no inline scripts or styles (only `--p`, `--c` and `--hold` set through the CSSOM),
  and touch only: `cage` has no on-screen keyboard, so the one text input will be the spool form with a keyboard
  inside the page (decided 2026-12-18, to-do `panel-spool-dialogs`, not built yet); today the page has no
  `<input>`/`<textarea>`/`<select>`. Styled in the dark OrcaSlicer look of
  `../docs/DESIGN.md` variant A (matching `bruno-workshop` v1.5+/v1.6: `#242428` / `#2D2D31` greys, `#00675B` /
  `#4DB6AC` teal accent, `4/6/8/12 px` radii, Inter for UI and JetBrains Mono for figures, codes and `[state]` tags);
  bilingual English and German (`?lang=de|en`, browser fallback; every API request sends `Accept-Language`).
  Because the printer's own screen stands right beside the display, the layout focuses on what only the bridge knows:
  the left column is dedicated to **AMS management** (full-width slot cards with spool rings, preset/material/RFID
  metadata, remaining fill bars, multi-AMS/AMS-HT tabs, tap-for-details sheet, and external spool); the right column
  is dedicated to the **print queue and plate clearance** (compact active-print bar with pause/resume, warning
  banner + "Ignore issue" action on ignorable build-plate warnings `0500-8051` / `0500-8062` via
  `POST /api/printer/ignore`, and 1.5 s hold-to-cancel when printing, prominent plate clearance gate that names
  the job the confirmation starts – the first released one – or says that none is released yet, shows a warm bed
  (≥ 45 °C) as an alert line (its place kept while the gate shows, invisible on a cool bed, so the buttons and the
  queue never move when the bed crosses 45 °C), and confirms on a **hold of 2 s** (to-do `panel-plate-hold-confirm`, owner
  2026-12-18: the panel stands at the printer, so there is no confirmation sheet; the app keeps its sheet, as it
  may confirm from afar): **Plate is clear** and, after a print of the queue, **Print failed**, each with the hint
  `hold 2 s`; a teal fill grows over the button (`--hold` through the CSSOM, on animation frames only while held),
  runs back when the finger lets go early or leaves the button, and the one `POST /api/plate/confirm` goes out
  when the hold completes (`holdProgress`, `PLATE_HOLD_MS`). **Plate is clear** records the outcome `good` after a
  completed print and none after a failed or cancelled one, **Print failed** records `bad`
  (`plateConfirmOutcome`). A press on the dimmed display holds (and wakes it: the display dims 30 s after the last
  touch, so the hold after taking the part off usually starts there); a touch on the standby image or the black
  screen only wakes it and starts no hold, also while the finger stays down as the page appears, and a hold
  stops when the gate closes – the printer out of sight, a job active – or a confirmation is under way
  (`plateHoldBlock`); live updates change the buttons' texts in place, so a hold survives them. Then the
  scrollable list of all queued jobs with thumbnails,
  released/on-hold badges, filament→slot chips, blockers, per-job pre-flight re-check and tap-for-details).
  **The panel runs the queue** (to-do `panel-queue-control`, owner 2026-12-18; the panel token may release, hold,
  move, queue again and delete, never upload): a queued job on hold whose pre-flight passed without warnings carries
  one main button on its card – **Start** when the release would start it right away (no active job, printer in
  sight and idle or ended, plate `clear`, no released job ahead: `startOutlook` over `GET /api/queue`'s decision
  and plate and the live snapshot; never while the printer reports no USB stick), otherwise **Release**, with the
  line why it waits (`startWaits`: plate occupied or unknown, printer busy or offline, no USB stick, a job active,
  another job first); with warnings the button opens
  the details, where the release sits under them (`cardAction`). Both are `POST /api/jobs/{id}/release`: the bridge
  runs the release pre-flight again, a release never confirms the plate, and the queue runner starts the job only
  once the plate is `clear`. The job details (a column of actions beside the facts) offer Start/Release or **Hold**
  for a released job, **Move up**/**Move down** (`POST …/move`, disabled at the ends: `moveOptions`), the re-check,
  and **Delete** behind a confirm step (filled danger button on the left, away from Delete in the rail; Cancel takes
  Delete's place). A refused release (`releaseRefusal`) shows the blockers (the job keeps the fresh result; the note
  goes once a re-check gives another result: `preflightKey`) or, for a changed filament mapping, the bridge's
  message above the new mapping with the button still there for a second release; any other failure the bridge's
  message with **Try again**, also when the bridge has not answered within 15 s (`JOB_ACTION_TIMEOUT_MS`); a job
  that started or is gone meanwhile closes its details with the message in the banner. Close, the backdrop and
  Escape stay usable while an action runs and give it up (the request is aborted); an answer changes only the
  details of its own job (`jobAnswerTarget`), with another job's details open it goes to the banner. **Taps after a
  layout change are swallowed** for 0.4 s (`TAP_ABSORB_MS`, the wake shield's mechanism: it stays over the page,
  transparent): whenever the visible top of the queue column, the open sheets, the job details' view or the
  Queue/History view change (`layoutKey`, looked at after every render), so the second tap of a double tap never
  reaches what moved under the finger – a card's Start behind a closed sheet, the delete confirm, a card that moved
  up when a completed plate hold closed the gate (there the lift of the holding finger swallows taps as well). A
  pointer the shield took, or one that was down while the layout changed, stays swallowed until it has clicked, also
  after the window: Chromium hit-tests a touch's click at the lift, where the shield may be gone (`createTapGuard`,
  by pointer id in the capture phase; `pointerup` passes, as only the ends of holds listen to it). The queue is read
  again when an input of the bridge's automatic re-check changes – plate type, nozzle, AMS trays (`recheckKey`; once
  more 1.5 s later, after the re-check) –, so a card shows the result and mapping its Start releases. Why the
  bridge put a job back on hold (`hold_reason`) is a line on the card and a sentence in the details
  (`holdReasonText`; a reason added later reads generically). A segmented control **Queue | History** in the
  card's head switches to the ended jobs (`selectHistoryJobs`: `COMPLETED`, `FAILED`, `CANCELLED` from the same
  overview, the latest 20 first, each with thumbnail, name, `[state]`, end time and the failure reason); their
  details offer **Queue again** (`POST …/requeue`: a new job on hold with a fresh pre-flight; the panel then shows
  the queue with the new job marked and in view) and Delete. Live updates rebuild the lists in place (each view
  keeps its scroll position) and never close an open sheet; the details close only when their job has started or
  is gone. The
  header keeps the build plate type picker always visible (`PUT /api/plate/type` plus idle camera scan via
  `POST /api/plate/detect` when `plate.state === 'clear'`, never confirming the plate clear) beside the chamber
  light toggle (`POST /api/printer/light`). Live state over `/api/printer/live` (ticket + 60 s silence watchdog + 5 s REST
  fallback) plus `GET /api/queue` on start, on state/plate/job transitions, after every panel action and every 10 s.
  **Auto-dim, standby lockscreen and screen-off:** `bruno-kiosk-idle.service`
  (`deploy/ansible/roles/kiosk/files/display-idle.mjs`, pure logic tested in `test/kiosk-idle.test.ts`) watches
  the touchscreen's `/dev/input/event*` devices (matched by name, never `by-id`) and printer reachability over the
  kiosk proxy's live WebSocket. It dims via `ddcutil` (`i2c` udev rule, unprivileged) to ~30 % (`24` of `80`) after
  30 s idle; after another 60 s, while the printer is reachable it enters `standby` (~10 % brightness `10`, showing
  the lockscreen image served by `proxy.mjs` at `/kiosk/standby` from `/etc/bruno-kiosk/standby.jpg`, installed
  from the role's `files/standby.jpg`),
  and while the printer is off/unreachable it turns the screen off (`wlr-randr` by default: brightness 0, disables
  the Wayland HDMI output so the Waveshare scaler does not wake back up on active HDMI sync, and sends VCP
  `0xD6 = 4`). After `kiosk_idle_standby_max_seconds` (3600 s, `0` = no limit; env
  `KIOSK_IDLE_STANDBY_MAX_SECONDS`) in `standby` it turns the screen off the same way even while the printer is
  reachable (backlight, image retention); only a touch wakes it from there, printer reachability changes keep it
  off. It keeps the output scale: every 15 s and on every wake it reads `wlr-randr` and re-applies
  `kiosk_output_scale` to an enabled output that lost it (cage recreates the output after an HDMI hotplug); a disabled
  output is never touched. Power-state updates are pushed to `/panel` via SSE (`/kiosk/events`) from tmpfs so Chromium hides
  the panel DOM, stops CSS animations and pauses queue polling while sleeping; any touch wakes straight back to
  active brightness (a finger still down as the page appears clicks nothing). When that stream breaks, the panel
  runs its own idle timer until the stream is back (`streamLossView`): after `active` or `dimmed` it treats the
  display as awake; after `off` or `standby` the display may still be dark (only the helper switches it on), so
  the page stays behind the standby shield and the first touch only reveals it, never acting on what lies under the
  finger. A touch on the standby image counts as awake at once, so a helper that stopped in `standby` or `off`
  never keeps the plate gate from confirming. The tap guard forgets, at each press, the lifted pointers whose click
  can no longer come. **Spools in the slots** (AP-33 step 1, see "AMS slots and spool assignment"): every slot row
  and the external row show the assigned spool of the copy (name, maker · material · `manual` or `Bambu RFID`, the
  grams left with a fill bar from `quantity_g` / `nominal_weight_g`; without an assignment what the AMS reports) and
  `[state]` hints for an unknown Bambu spool (`[new spool]`), an unverified slot (`unverified`, when the bridge sends
  it) and a loaded slot without an assignment. The list comes from `GET /api/slots` at the start, on a fallback to
  polling and every 10 s while polling, otherwise from the live `slots` messages (`parseLiveMessage`); a `released`
  event the panel did not ask for leaves a line in the open slot's details (`releaseReasonText`, unknown reasons
  read as released). The slot details add the assignment (source and time), the grams, the K profile last selected
  (its name when this panel assigned it, otherwise `printer default` or the profile index; the list has no names)
  and what the AMS reports, and offer **Assign spool**, **Link spool** for an unknown Bambu spool and **Remove
  assignment** behind a confirm step (filled danger button; `DELETE`). For an AMS slot (not the external holder) a
  row of two secondary buttons above adds **Check feed** (`POST …/check`, `[checking]` with a hint, then the
  outcome) and **Re-read tag** (`POST …/reread`, `[reading]` with the elapsed seconds counting up beside "usually
  20 to 40 s", then the outcome: a Bambu spool with its material and fill level, or a third-party spool that keeps
  its settings – `rereadOutcome`); they mirror `requireFeederSlot` in `slotFeederActions` (disabled while printing,
  for an empty, loaded or still-read slot, without the printer, and the re-read while any filament is loaded –
  `printActive`, `extruderLoaded` of the snapshot), and the details show one reason line (`slotReasonText`: the
  main action's first, then the re-read's, then the feed check's). The alert of an unverified slot suggests
  **Re-read tag**. The actions mirror the bridge's rules in
  `slotActions` (disabled with a reason: printer unreachable, app access off per `GET /api/app-access`, refreshed
  every 60 s and when the details open, slot assignment unavailable, slot feeding, empty, still being read, not
  reported; a known Bambu spool offers nothing, releasing is always allowed); the bridge still decides and its
  localised message is shown in the details with **Try again**. The **picker** has no text input: up to 200 spools
  (`GET /api/spools?limit=200`), filter chips per material and a touch-scrolled list of 60 px rows (colour ring,
  name, maker · material · colour, grams and fill bar, `[in A2]` for a spool that would move, `[in this slot]`), the
  slot's reported material first, then its family, then by name (`spoolCandidates`, `materialChips`); a spool
  without material, filament ID or colour is listed last, disabled, naming what to set in the app. A Bambu slot
  offers only the spool with its `tray_uuid`; linking (`POST /api/spools/{id}/link` with `bambu_tray_uuid`) offers
  only spools without a Bambu spool ID, and the bridge then assigns it by itself. The write shows `[writing]` until
  the answer, then the outcome with the K profile (`kProfileOutcome`: name, `printer default` with the reason, or a
  warning that it could not be selected). The list is rebuilt only on opening, loading and a chip, so a live update
  keeps its scroll position. Creating a spool from the panel is the later to-do `panel-spool-dialogs`. Tried with
  `MOCK_HARDWARE=true` through the kiosk proxy in headless Chrome at 853 × 533. Smart plug power control (AP-44)
  attaches later.
- `.gcode.3mf` parser (AP-20, B7, plate types of B16): `src/services/threemf/` (`parser.ts` for ZIP I/O, pure
  `metadata.ts` for XML/JSON parsing, no Hono), with schemas in `src/shared/threemf.ts` and the canonical plate
  types in `src/shared/plate.ts` (`cool_plate`, `eng_plate`, `hot_plate`, `textured_plate`, `textured_cool_plate`,
  `supertack_plate` – also the enum of `Plate.type` in the printer snapshot and OpenAPI). `yauzl` 3.x (MIT, B7)
  reads only the ZIP central directory and the small metadata entries (`Metadata/slice_info.config`, optional
  `Metadata/model_settings.config`, `Metadata/project_settings.config`, `Metadata/plate_N.json` and
  `Metadata/plate_N.gcode.md5`); large entries (`Metadata/plate_N.gcode`, `3D/3dmodel.model`) are never read or
  decompressed into memory. XML is parsed with `fast-xml-parser` (MIT) after well-formedness validation and a
  refusal of `<!DOCTYPE` / `<!ENTITY` declarations; caps guard against archive abuse (`MAX_ARCHIVE_ENTRIES` 2000,
  `MAX_METADATA_BYTES` 4 MiB, `MAX_MD5_BYTES` 1 KiB, `MAX_THUMBNAIL_BYTES` 4 MiB). Only plates with both a
  non-empty `Metadata/plate_N.gcode` and a matching `<plate>` in `slice_info.config` are returned – an OrcaSlicer
  upload of one plate from a multi-plate project carries thumbnails of all plates (spike A), so thumbnails never
  count as sliced plates. Precedence per plate: `plate_type` from `plate_N.json` → `model_settings.config` →
  `project_settings.config` (normalised from OrcaSlicer's display names to canonical `PlateType`, `auto`/`unknown`
  as `null`, unknown non-empty names kept trimmed so pre-flight never drops a future plate type); `nozzle_diameter`
  from `slice_info.config` → `plate_N.json` → `project_settings.config`; objects from `slice_info.config`
  (`identify_id` for `skip_objects`) enriched with `bbox` from `plate_N.json`. `extractThreeMfThumbnail` streams
  only the single thumbnail PNG (`thumbnail_file` from `model_settings.config` → `Metadata/plate_N.png` →
  `Metadata/plate_N_small.png`), checks the PNG signature and returns `null` when absent (CLI without Xvfb).
  Non-ZIP, unsliced, missing-metadata, corrupt or oversized files throw `AppError` (`validation_error`, 400) with
  texts in both catalogs (`en`, `de`).
- FTPS upload to the USB stick (AP-21): `src/adapters/printer/ftps.ts` (`basic-ftp` 6.2, MIT) behind the
  `PrinterFileUploader` interface, called by the queue runner (`src/services/queue/runner.ts`), with an in-memory
  mock (`src/adapters/printer/ftps-mock.ts`) for tests and for `MOCK_HARDWARE=true` (faults
  `no_stick`, `stick_full`, `connection_lost`, `size_mismatch`). Connects over implicit TLS on port 990
  (`secure: 'implicit'`), user `bblp`, password = access code, self-signed certificate (`rejectUnauthorized:
  false`), without SNI (no `servername` in `secureOptions`). Spike B saw TLS 1.2 on the control and TLS 1.3 on
  the data channel, working without session reuse; `basic-ftp` offers the control session on the data channel
  anyway. Writes only plain names in the stick root (`validateRemoteRootName` refuses paths, `..`, leading or
  trailing spaces and trailing dots, which FAT32 would strip; `remoteFileNameForJob` builds
  `bonzai-<job id>-<stem>.gcode.3mf`), since anything outside the root gets `553`.
  - **The file being printed is safe.** `upload`, `remove` and `cleanupOldFiles` take
    `printer: { state, activeFile }`: the state of the latest snapshot and the stored remote name of the job the
    printer runs or ran last (never a name from MQTT). While the printer is busy (any state but `idle`,
    `finished`, `failed`, `unknown` included) nothing is deleted to make room (`stickFull` instead) and
    `activeFile` is not overwritten (`conflict`); no call ever deletes `activeFile`. `remove` takes only bridge
    files (`bonzai-<job id>-….gcode.3mf`); user files and directories are never touched.
  - **Free space:** this firmware answers `500` to `AVBL`, so the caller passes the report's `usb_stick`,
    `usb_stick_space.free_bytes` and when that report arrived (`reported_at`). A value older than 30 s or not
    after the uploader's last write or deletion counts as unknown: no room is made, the upload is tried, and a full
    stick answers `552` (`stickFull`). Below `file size + 16 MiB` the adapter plans the deletions first (oldest job
    id first) and deletes only when they make enough room; otherwise `stickFull` with nothing deleted.
  - **Upload:** streams from disk (`createReadStream`) with progress, checks the byte count with `SIZE` (deleting
    the file on a mismatch), deletes a partial file after any failed transfer (on a fresh connection when the
    control connection died; best effort), and then keeps the 5 newest bridge files besides the protected ones
    (the new upload, `activeFile`, `protectedNames`). Age is the job id in the name: `basic-ftp` reads no time
    from vsFTPd's `LIST`. The calls of one uploader run one after another.
  - Errors map to localised texts (`en`, `de`): `unavailable` (503) for the printer's refusals and lost
    connections, `conflict` (409) for the file in use, `validation_error` (400) for names; logs record only
    FTP/error codes and never the host, IP address or access code. Tests run against an in-process implicit-FTPS
    server on `127.0.0.1` (`test/printer/fake-ftps.ts`: self-signed certificate, no SNI, TLS 1.2 on both channels
    with shared ticket keys so that the offered session shows, a partial file left after a dropped transfer).
- Pre-flight check and AMS mapping (AP-23): pure, deterministic functions in `src/services/preflight/`
  (`check.ts`, `mapping.ts`, `models.ts`, no I/O, no clock, no Hono), with schemas in `src/shared/preflight.ts`
  and localised blocker/warning texts in `en.ts` and `de.ts`. `PrinterReading` / `PrinterSnapshot` gained the
  additive optional field `nozzle_diameter` (`p.nozzle_diameter`, fallback `p.device.nozzle.info[0].diameter`;
  `schema_version` stays 1) so pre-flight reads both the printer model (`firmware.modules` `ota.product`) and the
  installed nozzle directly from the live snapshot (`preflightPrinterFromSnapshot`). Every check must pass or the
  result is `blocked` with typed blockers: printer reachable and ready (`idle`, `finished`, `failed`), plate
  confirmed `clear`, USB stick present (addition 2), printer model match (`N7` ↔ `Bambu Lab P2S` etc.), nozzle
  diameter match, plate type of the file vs. the plate set on the bed (addition 20, B16 – fails while unset), and
  every used filament mapped to a loaded tray or the external spool.
- **Scope and phase:** every blocker and warning carries a `scope`, fixed per code (`PREFLIGHT_BLOCKER_SCOPES`,
  `PREFLIGHT_WARNING_SCOPES` in `src/shared/preflight.ts`): `job` – does the job fit the printer (model, nozzle,
  plate type, filament mapping and its warnings); `moment` – can it start right now (printer reachable and ready,
  plate `clear`, USB stick, `external_spool_unverified`). `runPreflight(input, { phase })` answers one of two
  questions and names it in `result.phase`: `release` evaluates the job scope only and is what a job's stored
  pre-flight (`passed`/`blocked`) holds, so a compatible job can be released while another one prints; `start`
  (the default) evaluates everything, right before the start.
- **AMS filament mapping rule (AP-23):**
  1. **Match by material type and colour, never by filament ID (`tray_info_idx` / `filament_id`).** OrcaSlicer
     2.5.4 writes its own minted `OF…` filament IDs into `slice_info.config` while the AMS reports Bambu `GF…`
     IDs, so comparing IDs would fail on valid spools. Materials are compared case-insensitively as exact types
     (`PLA` ≠ `PLA-CF`, `PLA` ≠ `PETG`); colours are compared by 6-digit RGB hex ignoring alpha (`#FFFFFF` =
     `#FFFFFFFF`).
  2. **Used filaments only:** a filament with `used_grams === 0` (and `used_meters === 0` or `null`) is padded as
     unused (`-1` / `{ ams_id: 255, slot_id: 255 }`) in `ams_mapping`/`ams_mapping2`; a filament without usage
     numbers is conservatively treated as used.
  3. **Automatic candidate pool:** loaded AMS trays (`present === true` with a material) plus, for single-filament
     prints only, the external spool **only when proven loaded (`present === true`)** – never from stale
     `vir_slot` settings while unloaded. A tray chosen by a manual override is taken out of the pool.
  4. **Resolution & ambiguity:**
     - Zero matching-material candidates → blocked (`filament_no_matching_material`).
     - Exactly one exact RGB colour match → mapped automatically (`auto_exact`, no warning).
     - Multiple exact RGB colour matches → **ambiguous** (`filament_ambiguous`, listing all candidates): not
       started, waits in the queue until a person chooses a slot by hand.
     - No exact colour match and exactly one loaded slot with the material, not taken by an override → mapped
       automatically (`auto_material`) with a non-blocking `color_mismatch` warning.
     - No exact colour match and several loaded slots with the material (counting those taken by overrides) →
       **ambiguous** (`filament_ambiguous`): a slot left over after an override is a guess, not a match.
     - An auto-mapped filament sharing a physical tray with any other filament → **ambiguous**
       (`filament_ambiguous`); only deliberate manual overrides may map two filaments to the same AMS tray.
  5. **Manual overrides:** a person can override any used filament's target to an AMS tray or (for single-filament
     prints only) the external spool. Wrong material (`filament_material_mismatch`), empty target
     (`filament_target_empty`) and external spool on multi-filament prints (`external_spool_multi_filament`)
     always block; colour difference (`color_mismatch`), a matched slot without a colour (`color_unknown`),
     unverified external spool presence (`external_spool_unverified`), insufficient remaining grams
     (`low_filament`, from inventory grams when present or Bambu `remain_percent` × 1000 g estimate), an override
     for a filament the plate does not use (`override_filament_not_used`, ignored) and a spool loaded from the
     external holder while the print maps to the AMS (`external_spool_loaded`, unverified how the P2S starts then)
     warn without blocking.
  6. **Output payload:** AMS prints yield `use_ams: true`, `ams_mapping` (`unit * 4 + slot`, or `unit` for AMS HT
     `>= 128`, `-1` for unused indices) and `ams_mapping2` (`{ ams_id, slot_id }`, `{ 255, 255 }` for unused);
     external-spool prints yield `use_ams: false`, `ams_mapping: [-1]`, `ams_mapping2: [{ ams_id: 255, slot_id: 0 }]`.
  7. **Rule for the start (AP-24):** `print_mapping` is returned also when the result is `blocked` (for
     display); the start sends it only from a result of phase `start` that `passed`. It compares that
     `print_mapping` with the one of the phase `release` the person released (`jobs.print_mapping_json`, kept by
     `queue.setPreflight`; a released job whose release pre-flight passes with another mapping goes back on hold
     with `hold_reason` `mapping_changed`, one whose release pre-flight is blocked with `preflight_blocked`),
     and blocks when they differ (a spool changed after the release).
- Print start and basic control (AP-24): pure MQTT payload builders in `src/services/printer/commands.ts`
  (`project_file`, `pause`, `resume`, `ignore`, `stop`, `print_speed`, `ledctrl`, plus the fixed idle build-plate
  scan macro `DETECT_PLATE_GCODE` = `G28 A` → `G1 Z50 F1800` → `M400 P400` → `M972 S19 P1 T50000`, compact JSON
  without whitespace per scope section 4 item 2; never importing from `spikes/`). `project_file` sends `param: "Metadata/plate_N.gcode"`,
  `url: "ftp:///<name>"`, `md5` from `Metadata/plate_N.gcode.md5`, `bed_type` = the plate type on the bed, and
  `use_ams`, `ams_mapping`, `ams_mapping2` exactly as the pre-flight built them (the builder never maps by
  itself). `task_id` is a decimal number of 1 to 9 digits (`newTaskId()`, random; spike B used 9 digits): the
  printer echoes it in every report of the print, and it is the queue's `printRef`.
  `createMqttPrinterConnection` exposes `PrinterCommandTransport.publish(...)` alongside its read loop, and
  `createPrinterStateStore` exposes `subscribe(...)` delivering both status reports and parsed command replies
  (`parseCommandReply`, still never merged into `state.report`). The state model and snapshot gain optional
  `speed_level` (`spd_lvl` 1–4) and `chamber_light` (`lights_report` `chamber_light`) without raising
  `schema_version`, plus internal `ams_status` / `filament_changing` (`(ams_status >> 8) === 1`).
  `createPrinterControlService` (`src/services/printer/control.ts`, no Hono):
  - **Reachable for commands** means connected *and* a status report since that connection, at most 10 s old
    (`REPORT_STALE_MS`; the P2S reports about once a second). A half-open connection, which MQTT's keepalive
    finds only after about 90 s, takes no commands (`unavailable`, 503). The slot commands (`writeSlot`,
    `checkSlotFeed`, `rereadSlot`) need more: slot values of this connection (see "AMS slots and spool
    assignment", fresh slot values).
  - **Invariant #8:** every command subscribes before publishing, fails fast on a `result: "FAIL"` reply to its own
    command and `sequence_id` (`ERROR STATE` → 409, anything else → 503) or on a disconnect (503), and resolves
    only when a later status report shows the new state: `paused`; `printing`/`preparing` after a resume;
    `failed`, `idle` or `finished` after a stop; the new `speed_level`; the new `chamber_light`. Otherwise
    `timeout` (504). A `SUCCESS` reply alone confirms nothing.
  - **`startPrint(input, beforeSend)`** has no HTTP route. It runs the pre-flight of phase `start` itself against
    the live state and the queue's plate (one set of rules for the ready states, the plate, the USB stick, model,
    nozzle, plate type and filaments: `src/services/preflight/`), sends only from a `passed` result, only that
    result's `print_mapping`, and only when it equals `input.releasedMapping` (the job's `printMapping`). It
    also refuses during a filament change purge (spike B: the printer answers `ERROR STATE` then) and while
    another command waits for its confirmation (two starts at once). `beforeSend` runs once all checks passed,
    right before the publish: the queue's `startSent(id, taskId)` goes there, so the plate is occupied from the
    sent command on; if it throws, nothing is sent. The start counts as confirmed only by a report of
    `preparing`/`printing` that names its `task_id` (20 s). After a 503 or 504 the command may have reached the
    printer: the queue keeps the plate occupied and the job follows the reports (`docs/QUEUE.md`). Its only
    caller is the queue runner (`src/services/queue/runner.ts`: release → FTPS upload → start; `docs/QUEUE.md`,
    "The queue runner"), which also sends the stop after a cancel. The read-only `busy()` tells whether a command
    sequence is under way – also a feed check or a re-read of a slot, see "AMS slots and spool assignment" (the
    refusal `commandInProgress` of `startPrint`, `detectPlate`, `writeSlot`, `checkSlotFeed` and `rereadSlot`): the
    runner takes no job while it is true and, with the file on the stick, waits for it (up to 2 minutes) instead
    of putting the job on hold. `QUEUE_AUTOSTART=false` keeps it from starting
    anything.

  HTTP routes in `src/routes/printer.ts`: `POST /api/printer/pause`, `resume`, `ignore`, `stop`, `light`
  (`allow('admin', 'panel')`) and `POST /api/printer/speed` (`allow('admin')`); `POST /api/plate/detect` in
  `src/routes/plate.ts` (`allow('admin', 'panel')`, strictly gated on `plate.state === 'clear'`, printer idle, and
  no active queue job because homing moves the bed; turns on `chamber_light`, sends only the fixed scan macro –
  never arbitrary G-code – and persists `plate.type` when recognised without changing `plate.state`). The slicer
  gets none, and no route accepts arbitrary G-code. With `MOCK_HARDWARE=true`, simulation uses `createSimulatedPrinterControl`
  (`src/adapters/printer/control-mock.ts`) with the same rules and the same start gate (`prepareStart`), and the
  queue watches the simulation through it; replay uses `createReadOnlyPrinterControl` (503). Tested against the
  in-process aedes MQTT broker (`test/printer/commands.test.ts`, `test/printer/control.test.ts`).
- OrcaSlicer upload endpoint (AP-25, OctoPrint subset): `src/routes/slicer.ts` (`GET /api/version`,
  `POST /api/files/local`) behind `allow('slicer', 'admin')` (accepting `X-API-Key` or `Authorization: Bearer`;
  the touch panel token is refused with 403), with schemas in `src/shared/slicer.ts`. `GET /api/version` answers
  `{ api: "0.1", server: "1.10.2", text: "OctoPrint 1.10.2" }` for OrcaSlicer's print-host test button.
  `POST /api/files/local` streams the `file` part of `multipart/form-data` straight to disk via `busboy` (MIT,
  `src/lib/multipart.ts`, `JobFileStore.saveNodeUpload`) without buffering the whole archive in memory – declaring
  the request body as a plain OpenAPI schema object rather than a Zod schema so `@hono/zod-openapi` does not
  attach a buffering form validator before the stream handler. Both the file size (`maxUploadBytes`, default
  256 MiB) and the total multipart body (`maxUploadBytes + 64 KiB`, also for chunked transfers without
  `Content-Length`) are hard-capped with `413 payload_too_large`; every failure deletes partial or saved files.
  `queueSlicerUpload` (`src/services/queue/intake.ts`) parses the file (AP-20) using `plateindex` when given
  (never assuming plate 1), extracts the plate thumbnail, queues the job **on hold** (`QUEUED`, `on_hold: true`),
  and runs `phase: 'release'` pre-flight (AP-23) against the live printer snapshot to store `passed` or `blocked`.
  Invariant #5: even when OrcaSlicer sends `print=true` ("Upload and Print") and pre-flight passes and the plate
  is `clear`, the upload never releases or starts the job (`effectiveSelect: false`, `effectivePrint: false`).
- NFC reader (AP-30, AP-31, B8): the ACR1552U-M1 over PC/SC (`pcscd`, role `nfc`), NTAG215/216 stickers with
  OpenSpool data (scope section 4 item 8). Layers: `src/adapters/nfc/hardware.ts` is the boundary – an adapter
  reports PC/SC `available`/`unavailable`, readers attached and detached, cards inserted (with `transmit` for raw
  APDUs) and removed, and knows nothing of NDEF; `pcsc.ts` is the real one, `mock.ts` the mock with tags in memory
  (`emulated-tag.ts`); `src/services/nfc/` has the pure NDEF/OpenSpool code (`ndef.ts`, taken over from the spike
  and tested against its vector), the reader choice (`reader-choice.ts`), the card commands (`tag.ts`) and the
  service (`service.ts`, no Hono); schemas in `src/shared/nfc.ts`.
  - **Library:** `nfc-pcsc` 0.8 (MIT; its native part `@pokusew/pcsclite` ISC, with `bindings`, `file-uri-to-path`
    and `nan`, MIT) as an **optional dependency**, loaded with `createRequire` only when the adapter starts: the
    bridge builds and its tests run without it (Windows without build tools); without it NFC is `unavailable` and
    logged once. Automatic processing is off: nfc-pcsc only connects and reports the card; the bridge sends every
    command itself, one at a time (nfc-pcsc would send longer reads and writes in parallel). On the server the
    `bridge` role installs `build-essential`, `python3`, `libpcsclite-dev` and stops the play if the library does
    not load after `npm ci` (`deploy/ansible/README.md`).
  - **Reader choice:** watched are the readers whose name contains `NFC_READER_MATCH` (default `PICC`, any case)
    and not the word `SAM`; the adapter closes every other reader at once, so nfc-pcsc never connects to the SAM
    slot. Never by index or the number at the end of the name: after replugging on the server the slots swapped
    their numbers (spike C). Exactly one watched reader is used (`connected`); none `absent`, several `ambiguous`.
    The serial number the driver puts in parentheses into the name is dropped before the name is logged or
    answered (`displayReaderName`).
  - **Reconnect:** a reader unplugged and plugged in again comes back through the same PC/SC context. An `error`
    of the context (pcscd stopped or restarted) ends its monitoring for good (pcsclite's native loop exits): the
    adapter reports the readers gone and PC/SC `unavailable`, closes the context once the native callback has
    returned, and opens a new one after 1 s, 2 s, 4 s … up to 60 s, back to 1 s once a reader appears; it warns at
    the first failure of a row only. pcsclite's constructor retries `SCardEstablishContext` in a busy loop while
    PC/SC answers "no service", which would block the process, so the adapter opens a context only while pcscd's
    socket `/run/pcscd/pcscd.comm` exists (with `pcscd.socket` it always does and starts pcscd on demand). A
    fault of the service on a reader event is logged, never thrown into a native callback; reader `error`s always
    have a listener. The service starts without a reader and without PC/SC.
  - **Failed connect:** nfc-pcsc connects to a card as soon as it is placed; when that fails it swallows the error
    and reports no card. A card just placed can refuse the first connect ("Card is unpowered", 0x80100067, seen
    with a Bambu spool's tags on 2026-12-18), so the adapter wraps nfc-pcsc's connect: one more try after 500 ms if
    the same card still lies there, and if that fails too the card is reported anyway as one that answers no
    command – `tag_placed` with `unreadable`. Taking it off and placing it again starts afresh.
  - **Reading a tag** (`inspectTag`), once per placing, before `tag_placed`: the UID with `FF CA` (answered by the
    reader); the chip from the ATR (PC/SC storage card, card name `00 03` = MIFARE Ultralight family, which NTAG
    reports as; `00 01`/`00 02`/`00 26` MIFARE Classic 1K/4K/Mini; another ATR `iso14443_4` or `unknown`). A UID
    that cannot be read makes any tag `unreadable`, the chip still from the ATR. Anything
    but the Ultralight family is `foreign`: nothing but the UID is read, no authentication, no key, no block read,
    no write – the MIFARE Classic of an original Bambu spool among them. An NTAG: pages 0–3 (`FF B0`, 16 bytes per
    read), the capability container (size → `ntag213`/`ntag215`/`ntag216`, else `ntag_or_ultralight`; none →
    `empty`, `not_formatted`), the dynamic lock bytes, then the data area as far as the first NDEF TLV needs. Kinds:
    `openspool` (an `application/json` record with `protocol` `openspool`; each field checked on its own and
    `null` where malformed – texts without control characters and length-capped, temperatures 0–500, the colour
    `RRGGBB` with an alpha channel dropped), `empty`, `ntag_other_content` (other records, other JSON, damaged
    TLVs), `foreign`, `unreadable` (a command failed). `writable` and `refusal`: `locked` (static or dynamic lock
    bits), `read_only` (CC access byte), `not_formatted`, `unsupported` (a data area that is not the one of an
    NTAG213/215/216), `too_small` (smaller than the smallest record there can be; whether a given record fits is
    checked when writing), `foreign`, `unreadable`.
  - **Writing** (`writeOpenSpool`): the record as one NDEF message with one MIME record `application/json`, keys
    in OpenSpool's order and values as strings (`protocol` `openspool`, `version` `1.0`). Right before writing it
    checks again: Ultralight family, CC present, version 1.x and read-write, the data area of an NTAG213/215/216
    (`unsupported` otherwise: only with a known size does reading its dynamic lock page show that the chip is that
    large, so a CC that claims more than the chip has cannot send writes onto lock or configuration pages), no lock
    bit, the content fits that data area (`too_small`). Lock and memory control TLVs in front of the NDEF TLV are
    kept. One page (`FF D6`, 4 bytes) per command, one after the other, only pages 4 to the end of the declared data
    area – planned by `pageWrites` and checked again in `writePage`; never pages 0–3, a lock byte or a configuration
    page. Then the written bytes are read back and compared byte by byte and parsed (`verify_failed` otherwise).
    **Tags are never locked**: no code path writes lock bits or makes the CC read-only.
  - **Write request** (one at a time): writes onto the tag on the reader, or onto the next one placed within
    `timeout_seconds` (default 30, at most 120; the reader may be unplugged and plugged in meanwhile); with
    `expected_uid` another tag fails with `uid_mismatch`. A tag that is not writable fails with its refusal, without
    a write; an `unreadable` one leaves the request waiting, so that the tag can be placed again. Cancellable while
    it waits; while it writes (well under a second) a cancel is refused (409), as a half-written tag helps nobody.
    At the stop a waiting request ends with `stopping`. After a write the tag is read again for the state. Every
    command to one card runs in one queue, so reading and writing never overlap; a card taken off mid-way ends the
    write with `tag_removed`, and a command of an old card can never reach the next one (the adapter checks the
    card's generation).
  - **API** (`src/routes/nfc.ts`, `allow('admin', 'panel')`, not the slicer): `GET /api/nfc` answers `NfcState` –
    `reader` (`status` `off`/`unavailable`/`absent`/`ambiguous`/`connected`, `name`, `since`), `tag` (`uid`,
    `kind`, `chip`, `atr`, `data_area_bytes`, `writable`, `refusal`, `openspool`, `placed_at`) or `null`, `write`
    (the current or last request: `id`, `status` `waiting`/`writing`/`succeeded`/`failed`/`cancelled`/`timed_out`,
    `openspool`, `expected_uid`, `uid`, `failure`, `started_at`, `expires_at`, `finished_at`) or `null`, and
    `mock`. `POST /api/nfc/write` with `{ openspool: { type, color_hex, brand, min_temp, max_temp },
    expected_uid?, timeout_seconds? }` answers once the tag is written and read back: `{ uid, openspool,
    written_at }`; errors carry the reason in `details[0].path` as `nfc.<reason>` (the convention of the pre-flight's
    409): 409 `conflict` for `nfc.foreign`, `nfc.locked`, `nfc.read_only`, `nfc.not_formatted`, `nfc.unsupported`,
    `nfc.too_small`, `nfc.uid_mismatch`, `nfc.cancelled`; 503 `unavailable` for `nfc.unreadable`, `nfc.tag_removed`,
    `nfc.verify_failed`, `nfc.io_error`, `nfc.stopping`; 504 `timeout` for `nfc.timed_out`; without a reader 503
    and with another request under way 409, both without details; 400 for a record that is not valid (the schema's
    messages are translated: `validation` in the catalogs). `DELETE /api/nfc/write` answers `{ cancelled }`. With
    NFC off `GET` says `off` and a write gets 503. No new error codes: the app's parser stays as it is.
  - **Events** on the live WebSocket (`GET /api/printer/live`), for the admin and the panel only:
    `{"type":"nfc","event":…,"state":{…}}` – `state` as `GET /api/nfc` answers it after the event; `event` `null`
    right after the connection opens (after the first snapshot) and for a change without a named event (a reader
    status between the not-connected ones, a write that starts writing), otherwise one of `reader_connected`,
    `reader_disconnected` (the status became or stopped being `connected`), `tag_placed` (with `tag`, once per
    placing, after it was read; a tag taken off before that is announced neither way), `tag_removed` (with `uid`),
    `write_started` and `write_finished` (with `write`), each with `at`. Readers that do not know `nfc` ignore it:
    the app's `printerLive.ts`, `/device` and `/panel` take only `snapshot` and `heartbeat`. A later "scan, then load
    into a slot" (AP-33) listens for `tag_placed`; the app's "write the tag of this spool" calls `POST
    /api/nfc/write` with the spool's values and, for a spool that already has a tag, its UID as `expected_uid`.
  - **Mock** (`MOCK_HARDWARE=true`): two readers named like the real slots (the SAM one ignored), plugged in at the
    start, no tag. Admin-only routes, registered only with the mock: `POST /api/nfc/mock/tag` (`chip` `ntag213`/
    `ntag215`/`ntag216`/`mifare_classic_1k`, `uid`, `content` `blank`/`unformatted`/`other`/`damaged`, `openspool`,
    `locked`, `read_only`), `DELETE /api/nfc/mock/tag`, `PUT /api/nfc/mock/reader` `{ connected }`; each answers
    the state once the bridge has read the tag. The emulated tags answer the same commands as on the ACR1552U and
    record them, so the tests see which pages were read or written.
  - **Configuration:** `NFC_ENABLED` (default `true`), `NFC_READER_MATCH` (default `PICC`). Logs: reader status,
    tags placed and removed (kind and chip, no UID), write requests and their end; never the serial number.
  - Tried against the fake nfc-pcsc and the mock, and on 2026-12-18 on the server with the real reader, built and
    run by the playbook: tags of Bambu spools `foreign` (MIFARE Classic) with their UID, OpenSpool and blank
    NTAG215 read, an OpenSpool record written and read back (about 0.3 s, the tag stays writable), replugging and
    `systemctl restart pcscd` while it runs recovered.
- App access (to-do `bridge-app-access`): the bridge's own client of the app, for the spools. **Spools belong to the
  app** (inventory items of type filament); the bridge keeps a read-only copy, `SpoolCopy` of the main repository's
  data model, so that scanning, loading and printing work without the internet, and it creates and links spools in
  the app for the panel's "new spool" and "link a spool" dialogs. The bridge always starts the connection: HTTPS
  with an admin API token of the app as `Authorization: Bearer` (`../docs/ARCHITECTURE.md`, data ownership).
  - **Configuration:** `APP_URL` (the app's origin, `https://`; `http://` only for `localhost`, `127.0.0.1` or
    `[::1]`, for development against `npm run dev` of the app) and `APP_API_TOKEN` (an admin's token, `pq_` and 43
    characters, created in the app under More > For scripts and AI agents; a malformed one stops the start like any
    malformed variable). With either one empty the access is **off** and the bridge runs as before; with exactly one
    set it warns once at the start (`missing`). `APP_SYNC_MINUTES` (1–1440, default 10): the refresh period. With
    `MOCK_HARDWARE=true` and no `APP_URL`/`APP_API_TOKEN` a **fake app in memory** (`src/adapters/app/fake.ts`, three
    spools: an original Bambu spool, one with a tag, one without) stands in, so the whole path runs in development
    and tests without the internet; with both set, mock hardware talks to the real app (for example the app on this
    machine). The token is never logged, never part of an error, never answered; the URL is not logged either.
  - **Client** (`src/adapters/app/client.ts`, no Hono): `fetch` with a time limit per attempt (10 s, including the
    body; at most 8 MiB read), redirects refused. Network errors, time-outs and 5xx answers are tried again twice
    after 0.5 s and 1 s – a GET or the PATCH of spool fields (the same keys twice give the same item) after any of
    them, a **POST only when the connection was never made** (`ECONNREFUSED`, `ENOTFOUND`, …), because
    the app may have created the item before its answer was lost – unless it carries an idempotency key (the
    outbox's deliveries, see "Outbox"). A 4xx answer is never tried again. Failures
    (`AppFailure` in `src/shared/spools.ts`): `network`, `timeout`, `server_error`, `unauthorized` (401: the app
    does not take the token), `forbidden` (403: the token's person is no admin), `not_found`, `conflict` (409),
    `rejected` (another 4xx), `invalid_response`, `aborted` (the bridge stops). The app's error body
    (`{ error: { code, message, details } }`) is kept with the failure; `Accept-Language` carries the language of
    the person, so a refusal of the app's validation reaches them in their language. **The outbox** of usage
    bookings and events (AP-27, AP-34; see "Outbox") delivers through this client's `deliver`, with the same limits
    and retries; its idempotency keys (B14) make a POST safe to repeat.
  - **The copy** (`spool_copy`, migration `0006_spool_copy.sql`; SQL in `src/services/spools/copy.ts`, mapping in
    `mapping.ts`): per filament item the app's ID, name, material, colour name and `#RRGGBB`, maker, diameter,
    nozzle and bed temperature range (from the app's range texts "230–250"), filament left (`quantity`), nominal
    weight (for the fill level), `nfc_uid`, `bambu_tray_uuid`, `tray_info_idx` (the app's attributes of AP-32:
    uppercase hex of 4/7/10 bytes; 32 hex digits, never all zeros – the AMS reports zeros for a spool without a Bambu
    tag; 2 to 16 letters and digits), `filament_id` (the filament ID to use: the app's read-only `filament_id`,
    which falls back to the default of the material, or `tray_info_idx` from an app without it), `slicer_preset`
    (migration 0011: the app's read-only name of the OrcaSlicer filament preset of the item's category, trimmed;
    `null` when the category names none or the app does not send it – v1.9.0 and older; a value that is no string,
    or breaks the app's own rule – longer than 120 characters or with a control character such as a line break –
    counts as none rather than dropping the item (a cut name would name another preset); it changes with the category, not the item, so the item's
    `updated_at` stays and the next refresh takes it), the item's `updated_at` and the bridge's `synced_at`. A
    value the bridge cannot read is `null`, never guessed. `GET /api/spools` and the slots' `spool` carry
    `slicer_preset` too.
    Tag UIDs and AMS spool IDs are unique in the copy, as in the app;
    should the app hold one twice (data from before AP-32), the most recently changed item keeps it and a warning is
    logged. The copy changes only (1) by a **refresh**, which reads `GET /api/admin/inventory/items?type=filament`
    page by page (`limit=100&offset=…` until a short page; an app from before AP-32 ignores the two and answers
    everything at once – more than a page, or the same items again, ends the reading) and replaces all rows in one
    transaction – at the start, every `APP_SYNC_MINUTES`, and on demand; a refresh
    under way is joined, never started twice – and (2) by the app's answer to a create or a link, written at once
    (a row that still holds the same tag UID loses it). A create or link that ends while a refresh runs is kept if
    it is newer than the refresh's list. **A failed refresh keeps the copy** and records its time and failure code in
    `spool_sync` (never a text of the app, a URL or a token); the first failure of a row is a warning in the log, a
    success afterwards an info line. Lookups and the search never ask the app.
  - **Create** (`create`, the panel's "new spool"): the fields are checked with zod (`SpoolCreateSchema`: material
    required; name, variant, maker, colour name and hex, diameter, nozzle and bed temperature from/to, nominal,
    empty and gross weight, quantity; a tag UID and/or an AMS spool ID required; `tray_info_idx`) and mapped onto
    the app's German attribute keys (`material`, `zusatz`, `hersteller`, `farbe_name`, `farbe_hex`,
    `durchmesser_mm`, `temp_duese`, `temp_bett`, `nenngewicht_g`, `leergewicht_g`, `bruttogewicht_g`, `nfc_uid`,
    `bambu_tray_uuid`, `tray_info_idx`) in category `Filament`. Without a name the app builds it; without a quantity
    the empty and gross weight give it, otherwise the nominal weight (a new spool is full). A tag UID that another
    spool of the copy has is refused (after one refresh, in case the copy is out of date); the app's own 409, whose
    `details` name the field (`attributes.nfc_uid`, `attributes.bambu_tray_uuid`), is answered the same way after a
    refresh, naming the spool that has it if the copy now knows it. The app's lookup route
    (`GET …/items/lookup`) is not used: the copy is the lookup, also without the internet. Writing the tag
    stays a request of its own (`POST /api/nfc/write`), so the panel asks for the tag again after the create.
  - **Link** (`link`, the panel's "link an existing spool"; to-do `bridge-link-via-spool-fields`): reads the item
    from the app (a part or an unknown ID is 404; a spool that already has another tag UID or AMS spool ID is refused
    unless `replace` is `true`; one linked this way already is answered without a write), then sends **only the keys
    that change** – `nfc_uid`, `bambu_tray_uuid`, `tray_info_idx` – to the app's key-only route
    `PATCH /api/admin/inventory/items/{id}/spool-fields` (app v1.8.1 and newer; `setSpoolFields` of the client),
    which changes them in one statement and no other attribute. So a weighing, a booking or an edit that reaches the
    app between the bridge's read and its write keeps its values; a PATCH of the whole item would put back the
    weight read before, and the read itself wakes the outbox, which may send a waiting booking in exactly that gap.
    **The bridge sends no PATCH of a whole item** at all (the client has none), so the app's token for the bridge
    needs no right to one. The route's 409 is answered as a create's. Its 404 is a spool removed meanwhile or an
    **app older than v1.8.1** without the route; a second read of the spool tells which: 404 `not_found` for the
    first, 503 `unavailable` with "the app is too old to link spools: it needs version 1.8.1 or newer"
    (`spools.appOutdated`, a warning in the log) for the second. There is no fall-back to the whole item: nothing is
    changed.
  - **API** (`src/routes/spools.ts`, `allow('admin', 'panel')`, not the slicer; schemas in `src/shared/spools.ts`):
    `GET /api/app-access` – `{ configured, source: app|fake|null, missing_variable, reachable, refreshing,
    last_attempt_at, last_success_at, spool_count, sync_interval_minutes, last_error: { code, message, at } | null }`
    (the message in the language of the request); `POST /api/app-access/refresh` – the same after a refresh, or the
    failure; `GET /api/spools?q=&limit=` – `{ spools, synced_at }`, every word of `q` in name, material, colour,
    colour code or maker, by name (default 50, at most 200); `GET /api/spools/by-nfc-uid/{uid}` and
    `GET /api/spools/by-tray-uuid/{uuid}` – a `Spool` or 404; `POST /api/spools` – 201 with the `Spool`;
    `POST /api/spools/{id}/link` with `{ nfc_uid?, bambu_tray_uuid?, tray_info_idx?, replace? }` – 200 with the
    `Spool`. Errors: with the access off 503 naming the two variables; the app unreachable, refusing the token or
    failing 503 (`unavailable`), a link to an app older than v1.8.1 503 (`spools.appOutdated`), a time-out 504; the app's validation 400 with its fields as `app.<field>` in
    `details`; 409 as `SpoolConflict`: the usual error plus `spool`, with the reason in `details[0].path` –
    `spools.nfc_uid_taken`, `spools.tray_uuid_taken` (`spool` the one that has it, `null` if unknown),
    `spools.already_linked` (`spool` the spool itself), `spools.conflict`. Texts in `en` and `de` (`spools` in the
    catalogs).
  - **Later:** the slot assignment (AP-33) reads spools of the copy with `find`/`findByTrayUuid` of the service
    (see "AMS slots and spool assignment"); the outbox
    (see "Outbox") uses the same client, and every request of the copy that succeeds lets its waiting entries go. Tried with the fake app and against a fake of the
    app's HTTP API (`test/app/fake-app-server.ts`), and on 2026-12-18 against the app itself (v1.7.1, AP-32): the
    token set on the server with `set-app-access.sh`, the first sync read the spools.
- AMS slots and spool assignment (AP-33, step 1; built 2026-12-18, **not yet tried at the printer**): which spool of
  the app sits in which AMS slot or the external holder, writing a slot for its spool and selecting the slot's K
  profile. `src/services/slots/` (no Hono): `service.ts` (the rules and the watcher), `store.ts` (the SQL),
  `rules.ts` (the watcher's rules, pure), `setting.ts` (spool → slot values, pure), `source.ts` (where the slots
  come from); `src/routes/slots.ts`, schemas in `src/shared/slots.ts`; on the printer side `commands.ts`,
  `kprofile.ts`, `writeSlot`, `checkSlotFeed` and `rereadSlot` in `control.ts` and the slot details in `model.ts`.
  - **Address:** `ams_id` + `tray_id` – an AMS slot (`ams_id` 0–3 with `tray_id` 0–3; an AMS HT 128–135 with
    `tray_id` 0, Bambu Studio's numbering, no AMS HT here) or the external holder (`ams_id` 255, `tray_id` 254).
    Never one AMS assumed: the slots are what the report names.
  - **Slot details** (`PrinterStatus.slots`; internal, never in the snapshot): per AMS tray and for the external
    holder (`vir_slot` id 255, else `vt_tray`) the raw tray `state` (10 empty, 1/17 inserted, 5/21 reading, 27 read
    or rotating, 11 ready; spike B), the presence as in the snapshot, `tray_type`, `tray_info_idx`, `tray_color`
    (`RRGGBBAA` as reported), the nozzle temperatures (strings in `vir_slot`), `tray_uuid` and `tag_uid` (`null`
    when absent or all zeros), `cali_idx`, `remain`, Bambu spool or not, in use (no feed while the AMS reads the
    slot, see the state model), `reading` (its bit of `tray_reading_bits`) and `hall_out` (its bit of
    `tray_hall_out_bits`: filament at the slot's outlet, the whole time it is loaded and for a moment during a feed
    check; both by unit × 4 + slot, `null` for an AMS HT and the external holder). Tested against the recordings.
  - **Fresh slot values** (to-do `slots-stale-after-reconnect`): the store merges reports and keeps the last
    values across an outage, and the protocol allows partial reports. So after a (re)connect the slot list is the
    one of before until the new connection's reports say otherwise – a first report that is partial (a
    temperature, say) would pass it off as the printer's now: a slot that was empty before the outage as empty,
    and the next full report as an insertion. **Proof that a slot's values are new:** a status report of the
    current connection has itself carried every piece of the report the slot details are decoded from
    (`SLOT_PARTS` in `model.ts`) – the AMS units with their trays (`ams.ams`), the bit fields beside them
    (`tray_exist_bits` for the presence, `tray_reading_bits`, `tray_hall_out_bits`), the feed
    (`device.extruder.info` with `snow`, and `ams.tray_now`), `gcode_state` (which decides whether a slot named
    as the feed is only being read) and the external holder (`vir_slot`, or `vt_tray`) – **and what else the
    guards of the slot commands read:** `ams_status` (a filament change under way; no slot value, but the only
    thing that keeps a write, a feed check or a re-read away from an AMS that loads or unloads while the printer
    is idle, started at its screen) and the nozzle (`nozzle_diameter`, `device.nozzle.info`: the K profile of a
    written slot is chosen for it, and with the nozzle of before an outage the wrong one would be selected
    without a word). Each piece is one value of
    the merge: an array or a plain value, which a report replaces whole – so a report that carries the AMS units
    leaves no unit and no tray of before behind, and **a unit it does not name is gone from the slot list, not
    kept** – or, for `vt_tray`, an object, which counts only when the report leaves out none of the keys the
    merged one has. The trays alone are not enough: with the presence bits of before a new tray reads as absent,
    with the feed of before the slot that feeds reads as free. A piece the merged report does not hold at all is
    not asked for (a printer without an AMS, the very first report). The answer to a command is no status report
    and proves nothing. The reducer keeps what was carried per connection (`slot_parts`, emptied at every connect
    and disconnect); `slotPartsMissing(state)` names the pieces still of before. **Until it is empty nobody acts on
    slot values:** the slot source of the store (`slotSourceFromStore`) reports the list as not fresh – as it does
    without a connection – and calls no listener, so the watcher neither releases nor assigns, `PUT` answers 503
    and whoever else listens to the source hears nothing; and the control refuses `writeSlot`, `checkSlotFeed` and
    `rereadSlot` with 503 (the log names the missing pieces). `GET /api/slots` and the snapshot go on showing the
    last values, as during an outage – marked as such, see "Visible" below. In practice the wait ends with the
    answer to
    `pushall`, which the bridge asks for at every connect: **every one of the 5512 status reports in the 25
    recordings carries all pieces, the first one after each recorded connect included** (the test says so), so on
    firmware 01.03 nothing changes. The queue has the same rule for `gcode_state` (`namesGcodeState` in
    `src/services/queue/wiring.ts`). **Not covered here:** the other commands and the start's pre-flight read the
    merged status with the 10 s rule only (to-do `commands-stale-status-after-reconnect`).
  - **When the slot values do not come** (to-do `slots-not-fresh-visible`; `src/services/printer/slot-resync.ts`,
    wired for the real printer in `src/index.ts`): a piece the merged report holds and the printer never sends
    again – a firmware that drops a field while the bridge runs, an answer to `pushall` that got lost – would
    leave the slots not fresh for as long as the connection lasts, and nobody would know why. So, **while status
    reports arrive**: 10 s after the connection was made (`SLOT_RESYNC.graceMs`) with a piece still missing, the
    log gets **one warning that names the missing pieces – once per connection, not per report** – and the bridge
    asks the printer for a full report again (`pushall`, as the connection does after every connect; scope
    section 4 item 2). **Asked again only with a growing pause and a bound:** a second time no sooner than 60 s
    after the first, a third no sooner than 5 minutes after the second, then no more (`pausesMs`). The count
    starts anew only once the slot values were current – not at a reconnect, which brings its own `pushall` – so
    a connection that comes and goes cannot make the bridge flood the printer: three extra requests at most per
    time the slots stay not fresh, never sooner than 10 s after a connect. When the reports carry everything
    again the log says so once. No timers: each step is taken when a status report arrives, and time is counted
    on a monotonic clock. A printer that sends no status report at all is another matter (`printer_silent`
    below, and the 10 s rule of every command). **What asking cannot cure:** a piece the printer has stopped
    sending for good – then the warning stays, and a restart of the bridge, which forgets the merged report, is
    the cure (after a firmware update of the printer, restart the bridge). On none of the 25 recordings does any
    of this fire (the test replays them all).
  - **Visible** (`fresh`, `stale_since`, `stale_reason`; additive, old clients read `slots` as before):
    `GET /api/slots` and the live `slots` message say whether the reported values are the printer's right now.
    `fresh` `false`: they are the last ones known, to be shown as such and not as fact, and a `PUT`, a feed check
    and a re-read answer 503 until it is `true`; the assignments are the bridge's own and stay valid.
    `stale_since` is the time of the last report that showed the slots as the printer's (`slots_as_of` of the
    reducer: the list is as of then; `null` when there has been none since the bridge started). `stale_reason`:
    `no_report` (nothing heard of the printer since the bridge started), `printer_unreachable`, `printer_silent`
    (connected, but no status report since the connect or for more than 10 s), `awaiting_slots` (connected and
    reporting, but the reports since the connect have not carried the slot values – the state this to-do is
    about). The simulation's source does not say why: its slots are stale only while it plays an unreachable
    printer. **Live:** freshness changes without any event of the slot assignment – a printer that goes quiet –
    so every check of the live feed (250 ms) compares it with what each client was last told and sends the list
    again with `event` `null` when it differs; a message of an assignment says it too. A change of what the
    printer reports of a slot still sends no `slots` message: the snapshot shows the AMS.
  - **The refusal while the slots are awaited** (`slotsAwaitedError` in `control.ts`): `PUT /api/slots/…`,
    `…/check` and `…/reread` answer 503 `unavailable`, as for a printer out of reach, but with a text of their own
    in English and German ("The printer is connected, but since the connection was made it has not yet reported
    what is in the AMS and on the external holder …") and `details[0].path` `slots.awaiting_slots` – the way the
    bridge names a reason below its ten error codes (`nfc.<reason>`, `preflight.<code>`), so that no client meets
    an error code it does not know. A printer that is unreachable or silent keeps `slots.printerUnknown`,
    without `details`.
  - **For the panel and the app** (not built here): with `fresh` `false`, keep the slot view but mark it – greyed
    values and a line "as of 19:42" from `stale_since` – and disable "assign", "check feed" and "read again". The
    line by `stale_reason`: `awaiting_slots` → "Waiting for the AMS's state from the printer" (the printer page
    beside it is live, so never "printer unreachable"; it resolves by itself within seconds, the bridge asks
    again); `printer_unreachable` → "Printer not reachable"; `printer_silent` → "No report from the printer";
    `no_report` → "Not yet heard from the printer". A 503 with `details[0].path` `slots.awaiting_slots` shows its
    message as a passing hint, not as an error.
  - **Writing a slot** (`writeSlot`): only to a printer that may take commands (reachable, a fresh report) and
    whose slot values are of this connection (above).
    Refused (409) while another command waits for its confirmation (and a start or a plate scan is refused while a
    slot is written), during a filament change, for the slot that feeds the extruder, for an AMS slot that is not
    present or not ready (`state` 11 with its tag fields reported – until then it may still turn out to be a Bambu
    spool), and **always for an original Bambu spool** (own text); 404 for a slot the report does not name; the
    external holder has no sensor and no state, so neither check applies to it. Sends `ams_filament_setting` – for
    an AMS slot with exactly the seven fields of spike B (`ams_id`, `tray_id`, `tray_info_idx`, `tray_color`,
    `nozzle_temp_min`, `nozzle_temp_max`, `tray_type`; value types as recorded), for the external holder (the
    bridge's 255/254) as `ams_id` 255, `tray_id` 0, `slot_id` 0, the way Bambu Studio wrote it in the recording
    `print-external` (the printer's echo at 00:07:02, success, `vir_slot` changed) – and counts it as done only
    when a later report shows material, filament ID, colour (by RGB, any case) and both temperatures in the slot
    (10 s, then 504). A `FAIL` answer or a lost connection fails fast, as for every command.
  - **Feed check and re-read** (to-do `ams-slot-check-and-reread`; built 2026-12-18, **not yet tried through the
    bridge** – the two commands are confirmed on the P2S with an AMS 2 Pro from the screen and over MQTT,
    `../docs/HARDWARE.md`): `checkSlotFeed` sends `ams_select_slot`, `rereadSlot` sends `ams_get_rfid`, both
    `{ sequence_id, command, ams_id, slot_id }` and only for an AMS slot (400 for the external holder, which has no
    feeder and no reader; an AMS HT passes the address check, untried). Both need a printer that may take
    commands, and refuse (409, `requireFeederSlot`, shared with the mock) while another command waits, during a
    print (preparing, printing, paused) or a filament change, and for a slot that is empty, loaded (`in_use`) or
    not ready (`state` 11, no read bit); 404 for a slot the report does not name. The re-read also refuses unless
    the extruder is empty (feed `none`; a loaded AMS slot, the loaded external spool or an unknown feed refuse):
    the AMS reads no tag then. Both count as busy while they run, so a start, a plate scan and a slot write wait
    or refuse. A `FAIL` answer or a lost connection fails fast. **Feed check:** confirmed by a later report that
    shows the slot's hall bit or `state` 27, done when it is back at 11 without the hall bit, within 10 s
    (`DEFAULT_SLOT_CHECK_TIMEOUT_MS`; about 3.6 s at the printer), otherwise 504. The loaded slot is refused: it
    sits at 27 with its hall bit already, so a check of it could not be confirmed. **Re-read:** started when a
    later report shows the slot being read (1, 5, 17, 21 or its read bit; 10 s,
    `DEFAULT_SLOT_READ_START_TIMEOUT_MS`), done when the slot is back at 11 without the read bit and with its tag
    fields reported (60 s, `DEFAULT_SLOT_READ_TIMEOUT_MS`; about 21 s for a third-party spool, 37 s for a Bambu
    spool, whose fill level is estimated again at 27 before 11); a Bambu spool is done only once it reports its fill
    level (`remain` ≥ 0) as well – it is ready with its tag fields about 18 s before (`slot-insert`) – and if that
    never comes, the answer is the slot as last read when the 60 s are up; 409 when the spool is pulled out meanwhile. The
    answer carries the slot as read. Tested with synthetic reports and against the re-read the printer's screen
    started in `slot-insert` (`ams_get_rfid` at 23:43:18: 1 at 23:43:19, ready at 23:43:39). That recording also
    holds four `ams_select_slot` from the screen (23:38–23:43) with no hall bit or `state` change in the reports –
    unlike the test of 2026-12-18; the hardware test will tell whether the confirmation holds.
  - **K profile** (decided by the owner on 2026-12-18; no K-profile field in the app): `extrusion_cali_get`
    (`filament_id: ""`, the nozzle as `"0.4"`) and its answer, which `parseCommandReply` hands out whole
    (`CommandReply.body`; `parseKProfiles` reads `filaments`: `cali_idx`, `filament_id`, `name`, `k_value`,
    `nozzle_diameter`, `extruder_id`), within 5 s. Finding no profile the printer answers `result: "fail"`,
    `reason: "Not find"` with `filaments: []` (recordings `session`, `filament-setting`, `print-external`): an
    empty list, not a failure – the command's own answer is looked at before the general `FAIL` rule.
    `chooseKProfile`: exactly one profile with the spool's filament ID
    (any case) and the nozzle's diameter gives its `cali_idx`; none or several give `-1`, the printer default. Only
    when that differs from the slot's reported `cali_idx`, `extrusion_cali_sel` (`tray_id` global – unit × 4 +
    slot, 254 for the external holder –, `ams_id`, `slot_id` – 0 for the external holder –, `cali_idx`,
    `filament_id`, the nozzle as a string), confirmed by a report that shows the slot's new `cali_idx` (10 s). The
    result names it: `k_profile.status` `set`, `unchanged` (selected already), `default` (`-1`) or `failed`, with
    `cali_idx`, `name` and `reason` (`matched`, `none`, `ambiguous`). **A K step that fails** – no nozzle known, no
    or a `FAIL` answer, no confirming report – **does not undo the filament values**; it is logged and the result
    says `failed`. **Not sent by the bridge yet:** `extrusion_cali_sel` is built as Bambu Studio sends it; for the
    external holder (`tray_id` 254, `slot_id` 0, `cali_idx` -1) the recording `print-external` shows Bambu Studio
    sending it with success (00:07:02), as it shows the external form of `ams_filament_setting`. The hardware test
    has to confirm `extrusion_cali_sel` for an AMS slot and with a profile other than -1, and that the report then
    shows the slot's new `cali_idx`.
  - **Spool → slot values** (`setting.ts`): the material trimmed and in upper case as `tray_type`, the copy's
    `filament_id` as `tray_info_idx`, the colour `#RRGGBB` as `RRGGBBFF`; a spool without one of them is refused
    (409, naming the spool and what to set in the app). The nozzle temperatures are the spool's when it has both,
    otherwise by the material family (the letters it starts with, so `PLA-CF` is PLA): PLA 190–230, PETG 220–260,
    ABS and ASA 240–270, TPU 200–250, PA and PC 260–290, any other 190–250 °C.
  - **Assignments** (`slot_assignment`, migration `0007_slot_assignment.sql`): one row per slot, a spool in one slot
    at most, `source` `manual` or `bambu` (`scan` kept free for the next step), the Bambu spool ID of a `bambu` row,
    `assigned_at`, and `cali_idx`, the K profile selected last (`null` for a Bambu spool or after a failed K step).
    No foreign key to the copy, which a refresh replaces whole; an assignment whose spool left the copy is listed
    with `spool: null`. It survives a restart.
    - **Assign** (`PUT`): needs fresh slot values (503), a slot the report names (404), the app access (503) and the
      spool in the copy (404). A slot with an original Bambu spool is never written: it takes only the spool whose
      `bambu_tray_uuid` is the slot's `tray_uuid` (otherwise 409), with `k_profile: null`, and not while the slot
      is `unverified` (409 `bambuUnverified`: the spool ID may be the spool before; re-read the tag). A spool with a Bambu
      spool ID goes by hand only onto the external holder (409 `bambuSpoolElsewhere` for any other AMS slot: the
      AMS recognises it itself, and the watcher would take it back to the slot that shows its ID). Any other slot is
      written first and assigned only when the write was confirmed; a spool assigned elsewhere moves (the other
      slot is released with `moved`), and another spool the slot held is released with `replaced`.
    - **Release** (`DELETE`): forgets the assignment; nothing is sent to the printer.
    - **Read-only** for the replay (`MOCK_PRINTER=replay`, the service's `readOnly`): the slots of a recording are
      no printer's now, so the watcher does not start and `PUT` and `DELETE` answer 503.
    - **Watcher** (fresh slot values only: every status report of a reachable printer once its connection's
      reports have carried the slot values; the simulation is polled every second): an AMS slot reported empty
      (`present === false`) is released (`removed`), never on an unknown
      presence and never the external holder, which has no sensor; once the AMS has read the slot (`state` 11;
      while it reads, the tag fields may be zeros for a moment) a slot of a Bambu spool that shows another
      spool ID or no Bambu spool any more is released (`tray_changed`), and a slot of any other spool that now shows an
      original Bambu spool is released (`bambu_spool`); an original Bambu spool in a slot without an assignment
      whose spool ID a spool of the copy has is assigned to it (`source: 'bambu'`), unless that spool's own slot
      still shows it or the slot is unverified. **Unverified:** during a print or with another slot loaded the AMS
      reads no tag (spike B), and a slot filled again then comes back with the values of the spool before, without a
      read state (`print-external` 00:15:04–00:15:14: 10 → 3 → 27 → 11). So a slot seen empty counts as unverified
      – in memory, per slot – until a report shows a read state (1, 5, 17, 21) or its read bit; **the way out is a
      re-read** (`POST …/reread`): the watcher sees its read states like those of a push, so the slot is verified,
      a known Bambu spool is assigned by its spool ID and any other slot keeps its assignment (the release rules
      wait for state 11, so tag fields that are zeros for a moment during the read release nothing); a confirmed
      re-read also verifies the slot when the watcher missed a report (the simulation is polled), and the watcher
      looks at the latest report once more before the answer. A slot not seen empty since
      the bridge started counts as read, and the external holder, which has no reader, never as unverified. An
      unverified slot is neither assigned by itself nor offered as an unknown Bambu spool, and the API marks it.
      Every assignment and release is logged with the address, the spool's ID and the source or reason. Writing a
      slot while a print runs is allowed for any slot but the one feeding: the data does not change what
      the print feeds, and the AMS reads no spool during a print anyway.
  - **API** (`allow('admin', 'panel')`, not the slicer): `GET /api/slots` – `{ slots, fresh, stale_since,
    stale_reason }` (the last three: "Visible" above), every reported slot (by
    `ams_id`, `tray_id`) and the external holder last, each with `external`, `present`, `state`, `in_use`,
    `reported` (what the printer reports: `tray_type`, `tray_info_idx`, `color_hex`, temperatures, `cali_idx`,
    `bambu`, `tray_uuid`), `assignment`, `spool` (from the copy), `unverified` (the AMS has not read the spool since
    it was pushed in: the values may be the spool's before) and `unknown_bambu_spool` (a Bambu spool no spool of the
    copy knows, in a slot that is not unverified: the panel offers to create or link it); a slot the report does not
    name is listed while it has an assignment; `reported.remain_percent` is a Bambu spool's fill level as the AMS
    estimates it (`null` for any other spool and while it estimates). `PUT /api/slots/{ams_id}/{tray_id}` with
    `{ spool_id }` – `{ slot, k_profile }`.
    `DELETE /api/slots/{ams_id}/{tray_id}` – the slot afterwards. `POST /api/slots/{ams_id}/{tray_id}/check` –
    `{ moved_at, finished_at, slot }`; `POST /api/slots/{ams_id}/{tray_id}/reread` – `{ started_at, finished_at,
    slot }` (under `/api/slots`, not `/api/printer`: they act on one slot, answer with its `Slot` view and its
    assignment, and need the same token kinds as the slot routes). The live WebSocket sends `slots` messages to the
    admin and the panel (`{ type, event, slots }`: the list right after the first snapshot, then at every change
    with the event `assigned` or `released` and its reason: `released`, `removed`, `bambu_spool`, `tray_changed`,
    `moved`, `replaced`). Texts in `en` and `de` (`slots`, and `control` for the
    builders' checks).
  - **Mock hardware:** the control mock derives the slot details from the simulation (slot 0 holds the fake app's
    PLA Basic White by its spool ID, slot 2 a Bambu spool the fake app does not know), keeps what it writes and
    chooses the K profile from a fixed list (`GFG00` "Bambu PETG Basic" `cali_idx` 0, as recorded; `GFG99` "Generic
    PETG" `cali_idx` 1), so the whole path runs with `MOCK_HARDWARE=true`. Its feed check (2 s) and re-read (5 s,
    `MOCK_SLOT_TIMELINE`) take a while: the slot shows 27 with its hall bit or 5 with its read bit, the polled
    watcher sees the read, and meanwhile the mock is busy and refuses the other waiting commands as the real one
    does. It has no filament change, so of the real refusals it lacks only that one. The replay is read-only: no
    watcher, and a change of an assignment, a write, a feed check or a re-read answers 503.
  - **Next (step 2 of AP-33):** the 60 s window after an NFC scan with the automatic slot detection, and teaching
    tag UIDs; later the K profile selected again before a print.
- Print records (AP-27, to-do `bridge-print-records-outbox`; built 2026-12-18): the print history of the scope's
  `PrintRecord`, one record per print, in SQLite (`print_records`, migration `0008_print_records.sql`), so it survives
  a restart of the bridge and the deletion of its job (no foreign key; job ids are never reused).
  `src/services/history/` (no Hono): `service.ts` (when a record begins, follows and ends), `store.ts` (the SQL);
  `src/routes/history.ts`, schemas in `src/shared/history.ts`.
  - **Fields:** job, request, file name and plate; `sent_at` (the start command went out), `started_at` (the printer
    showed the print, the job's `startedAt`), `finished_at`, the duration between the two; `result` (`completed`,
    `failed` with the queue's `failure_reason`, `cancelled`; `null` while it runs); the `outcome` a person gave with
    the plate confirmation (`good`, `bad`; addition 4) and when; `start_timed_out_at` (below); how far it got
    (`progress_percent`, `layer_current`, `layer_total`: the highest values reported while it ran – a stop may report
    lower ones before the end –, 100 % and the last layer for a completed print – so a cancelled print can be booked
    proportionally, AP-34); the slicer's time and weight; per filament of the file its
    grams and metres and **the slot and spool at the start** (the slot from the job's released mapping,
    `ams_mapping2`, or the external holder 255/254 for a print without the AMS; the spool of `slot_assignment` there
    and its name in the copy at that moment – AP-34 books the usage per spool from it); `energy_wh` and
    `price_per_kwh`, empty until AP-44 fills them (choice B13: the price is kept with the record). At most one record
    is open (a unique index), as there is one printer.
  - **A queue job's record** follows the job through the queue's hook `onJobSaved` (`QueueDeps`, the one addition to
    the queue: called inside the queue's transaction right after a job is written), so the record and the job change
    together: it **begins when the start command is sent** (`UPLOADING` → `STARTING`; a record still open is ended as
    `printer_lost_print` first), takes `started_at` at `PRINTING`/`PAUSED`, and **ends with the job, for every way a
    job can end** (`docs/QUEUE.md`, transitions) – also a cancelled upload and a restart during one, which never
    reached the printer: those get a record that is ended at once, without `sent_at` and without spools. A start that
    fails before the send (back on hold) leaves no record; the start afterwards begins one. The outcome arrives the
    same way, later than the end: `confirmPlate` writes it on the job, and the hook copies it with its time.
  - **Through the queue's subscription** (`watch`, after each change, so also after each look at the printer): the
    progress of a running job's print, written whenever progress or layer changes; and **a print started at the
    printer's screen** gets a record too (`source: printer`, `job_id` null, the printer's name for the file and its
    plate, no file data and no spools – the scope's "every print occupies the plate", and the history shows it): it
    begins when the queue sees a print that no job started (the queue's own rule: printing or paused, no job or one
    still uploading), follows its progress, and ends with the printer's state – `FINISH` completed, `FAILED` with
    `print_error` 50348044 (stopped) cancelled, other `FAILED` failed (`print_failed`), `IDLE` or another named print
    failed (`printer_lost_print`). It has no outcome: the plate confirmation asks only about a queue job
    (`docs/QUEUE.md`). Not for the replay of a recording (`foreignPrints: false`), whose prints are no printer's now.
  - **A start that timed out and printed after all** (`docs/QUEUE.md`: "a start that timed out may still have
    begun"): the job ends `FAILED` (`start_timeout`) and its record with it, `failed`/`start_timeout`, with
    `start_timed_out_at`. When the printer then shows the print named by the job's `task_id` (the record's
    `print_ref`), that record goes on – reopened, so the file's filaments and the spools at the start stay with the
    print that ran, never a second record from the screen – and ends with the printer's state like a print from the
    screen: `result` and `failure_reason` say how **the print** really ended (`completed`, `failed`/`print_failed`,
    `cancelled`, `failed`/`printer_lost_print`), `start_timed_out_at` keeps when the queue gave up on it, and the job
    itself keeps `FAILED`/`start_timeout` (`GET /api/jobs/{id}`): the queue's rules stand, the history never writes a
    job. A reader sees both in the record: a `start_timed_out_at` with a `result` other than `failed`/`start_timeout`
    is a late start. A print with another `task_id`, or none, right after it gets a record of its own.
  - **A restart in the middle of a print** changes nothing: the open record stays in the database, and the job's
    first report afterwards ends it (a record no active job follows – a print from the screen, a late start – goes on
    while the printer shows no other named print).
  - **Never in the way of the queue:** every write runs in a savepoint of its own (`SAVEPOINT print_record`); one
    that fails is undone and logged – once for a run of failures of its kind (the watch runs at every printer
    report), again after a write succeeded – and the queue's change is kept. The queue guards its hook itself as
    well (`docs/QUEUE.md`).
  - **No backfill:** jobs that ended before migration 0008 have no record, and an outcome given for one of them
    goes nowhere, without an error (it is still kept on the job). **Deploy the change while no job is active:** a job
    that is starting or printing when the bridge restarts into this version has no record yet, so it ends with a
    record made at its end – without `sent_at`, progress or spools.
  - **API:** `GET /api/history?limit=&before=` (`allow('admin', 'panel')`, never the slicer) – `{ records,
    next_before }`, newest first by record id, `limit` 1–200 (default 50), `before` the `next_before` of the page
    before (`null` on the last page); each record as `PrintRecord` (above, snake_case, `duration_s`). 503 on a
    bridge without print records (tests of other areas). The panel's own history view still lists ended jobs from
    `GET /api/jobs`.
- Outbox (AP-27, choice B14, to-do `bridge-print-records-outbox`; built 2026-12-18 against the fake app; the job
  events go through it since to-do `bridge-events-progress-wiring` – see "Job events and progress" below –, the
  usage bookings will with AP-34): the scope's `Outbox`, events and usage bookings waiting for the app, each delivered
  exactly once, also across an outage of the internet and a restart of the bridge. `src/services/outbox/` (no Hono):
  `service.ts` (the worker), `store.ts` (the SQL, table `outbox`, migrations `0009_outbox.sql` and
  `0010_outbox_app_error.sql`);
  `src/routes/outbox.ts`, schemas in `src/shared/outbox.ts`.
  - **Exactly once** is at least once from here and at most once in the app: every entry's id is a UUID made by the
    bridge and goes as `Idempotency-Key`; an entry whose fate is open is sent again with the same key, and the app
    ignores a key it has seen (its intake: to-do `app-bridge-inbox`). The client (`deliver` in
    `src/adapters/app/client.ts`) therefore retries a request **with a key** after a time-out, a lost connection and a
    5xx like a GET – the explicit exception to "a POST only when never sent", for these requests only – and counts a
    2xx whose body it cannot read as delivered.
  - **The gate** (contract 1 of the bridge → app channel, `../docs/BRIDGE_APP_CHANNEL.md`, section 3): nothing is
    delivered until `GET /api/bridge/hello` answered `200` with the bridge's contract (`APP_CHANNEL_CONTRACT` in
    `src/adapters/app/client.ts`, today 1) in `contracts`. An app from before the contract answers `404` on every
    path; without the gate it would have every entry parked on its first try (a wrong release order, a rollback of the
    app, another `APP_URL`). States: `unchecked` (after the start, until `hello` answered), `open`, `closed` with a
    reason. **`hello` is asked only while an entry waits:** for the first one after the start and after a delivery met
    `401`, `403` or `404`; a bridge with an empty outbox sends no request at all. A closed gate **delivers nothing and
    parks nothing** – the entries wait – and asks again: every **hour** for `no_endpoints` (`404`), `contract`
    (another contract number) and `invalid_answer` (a `200` it cannot read, another `4xx`); after **15 min** for
    `unauthorized` (`401`) and `forbidden` (`403`); after the growing delay below for `unreachable` (no answer, a
    time-out, `5xx`, `408`, `429`). Once the last waiting entry is delivered or expired, the asking stops; the next
    entry asks at once if the time for the next ask has passed, otherwise at that time (`next_check_at` is `null`
    while nothing waits). The hourly check is the whole signal for a changed app: the app is always released first, so
    a newer bridge finds the channel with its first entry, and a rollback is found within the hour while entries wait,
    or else by the next delivery's `404`. **A successful spool request never opens the gate** – it proves that the app
    is there and takes the token for its spools, not that it has the channel; for `unreachable`, `unauthorized` and
    `forbidden` it lets `hello` be asked at once, which decides. A `hello` whose `now` is more than 5 minutes off the
    bridge's clock is logged as a warning. Its `limits` are not used yet: the outbox sends one item per call.
    `askGate()` lets a sender outside the outbox – the progress snapshots, never queued – have `hello` asked while
    nothing waits: once at once while the gate is unchecked or its next ask is due, never while it is open, and
    without a timer of its own, so a closed gate is asked no more often than with entries waiting.
  - **Enqueue:** `outbox.enqueue({ kind, path, method?, payload, ttlMs?, id? })` → the id. Synchronous, without a
    transaction of its own: called inside the transaction of the change it reports, both are kept or neither; the
    worker looks once that transaction is over. `path` must be under `/api/`; `id` (a UUID in lower case) only when
    the caller also puts it into the payload. The payload is never logged and never shown.
  - **The worker:** one delivery at a time, in the order of the entries (`seq`), so the entries of one print keep
    their order. States: `checking` (`hello` under way, or an entry waits for the first one), `idle`, `delivering`,
    `waiting` (the next entry's try lies ahead), `paused` (the gate is closed), `off` (no app access: entries are kept
    and wait), `stopped`. A failure that may pass – a time-out, a lost connection, a 5xx, 408, 429 – keeps the entry
    waiting 2 s, 4 s, 8 s … at most 5 min for failures in a row (the row starts again once the app answers or is
    reached), and the entries behind it wait too. **A `404` never parks:** the entry waits its delay, the gate closes
    and `hello` is asked at once (contract, section 7). The entry's own refusals – **`400`, `413`, `415`** and any
    other `4xx` but `401`, `403`, `404`, `408` and `429` – **park** it with its error and the app's own error code and
    message (`parked`, never sent again by itself; an admin can, see "Sending a parked entry again") and the next one
    goes; the contract's table names `400`, `413` and `415` and says the app answers no other `4xx` for an event or a
    booking. **`401` or `403` close the gate** (the token is wrong, or may not call the
    channel). An entry whose **time to live** runs out before it went out is marked `expired` and never sent, also
    while the gate is closed – a parked one too, at the next round, as it could not be sent again any more; so
    `parked` counts the entries an admin can still send again. **When the app is reached again** – any request of the spool copy that succeeds
    (`signalReachable` wraps the inventory in `src/index.ts`: the refresh every `APP_SYNC_MINUTES`, a create, a link)
    – the waiting entries are due at once (through an open gate; see the gate for what it does there). The signal
    never changes the request's answer: should the outbox fail there, that is logged and the app's answer passed on (a
    create the app took must not look failed, or a person creates the spool twice). At the **stop** of the bridge the
    delivery or `hello` under way is cut off (an entry stays waiting) and nothing is asked any more; after a restart
    `hello` is asked if entries wait, and what waited goes on, the first entry after the wait it had. Delivered
    entries are kept 7 days, parked and expired ones 30 after their last try (or their making, never tried), then
    deleted.
  - **Sending a parked entry again** (to-do `outbox-retry-parked`): a parked usage booking would be filament never
    deducted, so the admin can send a parked entry again once the cause is fixed – `outbox.retry(id)`,
    `POST /api/outbox/{id}/retry` (admin only). It waits again **at its old place in the order** (its `seq` stays),
    due at once, with its **same id** as `Idempotency-Key`, so the app still takes it only once should an earlier
    try have reached it after all. The old place rather than the end: the order is the outbox's promise, and the
    entries made after it that still wait then follow it as they would have; the ones already delivered cannot be
    called back either way. Its attempts and the error of its refusal (`last_error`, `app_error`) stay until the next
    try, which replaces them; a refusal again parks it again, and the next one goes. Only a parked entry: a waiting
    or delivered one is `409` (`conflict`, `outbox.notParked` in `en` and `de`), an unknown id `404`, and a parked
    one whose time to live has run out becomes `expired` and is `409` as well – it is never sent. With the app
    access off the entry waits like any other. The app's error code and message (`app_error_code`,
    `app_error_message`, migration `0010_outbox_app_error.sql`) come from the app's error body of the last failed
    try – never a header, the token or a payload; the message at most 500 characters, control characters replaced.
  - **API:** `GET /api/app-access` (admin, panel) carries the summary as `outbox`: `{ worker, pending, parked,
    expired, oldest_pending_at, next_attempt_at, last_delivered_at, gate: { state, reason, message, status, since,
    checked_at, next_check_at, app_version, contracts }, last_error: … | null }` (`null` without an outbox), so the
    panel and the app see a closed gate, since when and why (the gate's `message` in English or German from the
    catalog's `outbox.gate`); its `parked` is the count for a hint that entries wait for an admin.
    `GET /api/outbox?state=&limit=` (admin only) – `{ summary, entries }`, newest first: id, kind, method, path,
    state, created, time to live, attempts, the next try, the last error with the app's status (messages from the
    catalog's `spools.failures`) and `app_error: { code, message } | null`, the app's own error of the last failed
    try as it sent it. `POST /api/outbox/{id}/retry` (admin only) – the entry, waiting again (see above).
  - **Fake app:** `createFakeApp()` returns a `delivery` beside the inventory – a generic receiver for any path
    that takes an entry once per key and counts repeats (`controls.received()`: id, method, path, body, `receipts`),
    and can be told how to answer the next deliveries (`controls.queueDeliveryOutcomes(...)`: `accept`,
    `accept_then_timeout`, `timeout`, `network`, `hang`, `server_error`, `too_many_requests`, `request_timeout`,
    `unauthorized`, `forbidden`, `rejected`, `payload_too_large`, `unsupported_media_type`, `not_found`);
    `deliveryAttempts()` and `maxConcurrentDeliveries()` for the tests. It answers `hello` by contract 1;
    `controls.setHello('no_endpoints' | 'other_contract' | 'invalid' | 'ok')` plays an app without the channel (404
    on `hello` and on every delivery), one of another contract, or an unreadable answer, and `helloCalls()` counts
    the asks. `test/app/fake-app-server.ts` serves it over HTTP under `/api/bridge/`. With mock hardware and no
    `APP_URL` the outbox delivers to it.
- Job events and progress (AP-27, AP-47, to-do `bridge-events-progress-wiring`; built 2026-12-18 against the fake
  app): what the app hears of a job that points to one of its requests, by contract 1 of the bridge → app channel
  (`../docs/BRIDGE_APP_CHANNEL.md`, sections 4 and 6). `src/services/channel/` (no Hono): `events.ts` (the job
  events), `progress.ts` (the snapshots); the bodies' schemas in `src/shared/channel.ts`, written from the contract in
  its stricter reading where the app's own schemas are looser (any UUID version, fractions of a second, unknown fields,
  optional end fields): the bridge sends nothing only one side would take. **Off without app access**
  (`APP_URL`/`APP_API_TOKEN` unset and no mock hardware): no event is written, no snapshot sent – so the changes of
  such a period never reach the app, also not once the access is set (by design: nothing piles up for an app that is
  not there). Every call to
  `/api/bridge/*` – `hello`, the outbox's deliveries, the progress – carries **`X-Bridge-Time`**, the bridge's clock
  when that attempt goes out (`BRIDGE_TIME_HEADER` in `src/adapters/app/client.ts`; set per attempt, never stored with
  an outbox entry), so that the app corrects an event's `occurred_at` for the difference between the two clocks
  before it compares it with a person's last change.
  - **Job events** go through the outbox, written by the queue's hooks inside the transaction of the change they
    report (`src/index.ts` composes `onJobSaved` from the print records' hook and then the events', and sets the new
    `onJobDeleted`, which the queue calls in `remove` after the delete, guarded like `onJobSaved`): an event exists if
    and only if its change was saved; its id (a UUID) is made once and is the item's `id` and the entry's
    `Idempotency-Key`; `occurred_at` is the time of the change (`startedAt`, `finishedAt`, the outcome's
    `updated_at`), never of the delivery. The outbox is opened before the queue, because the queue's opening can end
    a job already (`bridge_restarted`). The body is the whole call, `{ "events": [ <one event> ] }`, to
    `POST /api/bridge/events`; the entry's `kind` is the event's type. `job_started` at `STARTING` → `PRINTING` or
    `PAUSED` (with `estimated_seconds` from the file, `data` left out without one); `job_completed`, `job_failed` (the
    job's `failure_reason`), `job_cancelled` at the end (with `open_jobs`, `print_seconds` between `startedAt` and
    `finishedAt`, `energy` from the print record – `null` until AP-44 – and for a failed or cancelled print
    `printed_share`, the record's highest progress, `null` for a job that never printed); `job_outcome` with the
    plate confirmation's outcome; `job_removed` for a deleted `QUEUED` job. `open_jobs` counts the other jobs of the
    request that are `QUEUED`, `UPLOADING`, `STARTING`, `PRINTING` or `PAUSED`, in the same transaction. A job's
    `filename` and `plate` stay as they were when it is queued again (`requeue`), so the app knows the reprint of a
    failed plate. **A job without a request sends none** (the owner's own prints): the contract has no job event
    without one; the notices for push messages (`print_finished`, `print_paused`, `hms_error`) go for every print
    (below). The bridge cannot set or change a job's request
    after its upload, so the contract's `job_started` for a request set on an active job and `job_removed` for a
    request taken away never arise. A job event never expires (no `expires_at`): however long the app lacked the
    channel, the events go in their order once the gate opens – how the app keeps weeks-old events from becoming
    pushes is the app's (see the contract). Writing an event runs in a savepoint of its own (`SAVEPOINT job_event`):
    one that fails is undone and logged (once for a run of failures), and the change goes through without it – the
    app never hears of it. So it is **counted as `lost`** (`Outbox.lost(kind)`) and shown in the outbox's summary
    (`lost: { count, last_at, last_kind }` in `GET /api/app-access` and `GET /api/outbox`). The count lives in memory
    and starts at 0 with every start of the bridge; with the log line for each run that is enough for now – a table
    would need a migration for something that should not happen.
  - **Progress snapshots** (`PUT /api/bridge/requests/{request_id}/progress`) are **direct calls, never outbox
    entries** (contract, section 6: never queued, never repeated): while a job with a request is active, each look of
    the queue at the printer may send one – at once when `state` changes (`preparing` for `UPLOADING`, `STARTING` or a
    printer that prepares, `printing`, `paused`) and the end state once when the job ends (`finished` with 100 %, the
    last layer and 0 minutes; `failed`, `cancelled` with the last values and no time left); otherwise at most every
    30 s and only when a value changed; with values unchanged once every 90 s while the printer reports, so that a
    paused print does not go stale in the app (120 s). Values only of a print the printer has shown (before, its
    reading names the print before); unknown ones `null`, never 0; `expected_end_at` is `captured_at` plus the
    remaining minutes. A snapshot that fails is dropped – the next one goes at its time, so only the newest travels.
    **Only what was sent counts as sent:** while the outbox's gate is not open (the first job after a start, before
    `hello` answered) and for 15 minutes after a `401` or `403`, the snapshot stays due – it asks for the gate
    (`askGate`, at most once per 30 s) – and the moment the gate opens (`Outbox.onGateOpened`) a fresh one goes; a
    job that ended meanwhile sends its end state then. **Nothing silences a job for good:** after a `404` (no such 3D
    request, or an app that lost the channel – its outbox then closes the gate) the job waits until the gate opens
    again; after `stored: false, reason: ended` (the app has not taken the job's `job_started` yet, as after a new
    database, or the job is over there) it tries again after a minute. One log line per failure class, never the
    body. The snapshot names nothing of the printer. The interval is the contract's 30 s, not
    yet the `limits` of the app's `hello` (the outbox does not keep them).
  - **Fake app:** `createFakeApp({ checkChannel: true })` (mock hardware and these tests) refuses an events body that
    does not fit `src/shared/channel.ts` with 400, as the app does, and keeps the progress snapshots
    (`controls.progress()`, answered `stored`, `older` for an older `captured_at`, or as `queueProgressOutcomes`
    says); `test/app/fake-app-server.ts` serves `PUT /api/bridge/requests/{id}/progress`. The contract's examples are
    fixtures in `test/fixtures/channel/` (`hello.json`, `progress.json`, one events body per job event type and per
    notice type, `print_finished_screen.json` for a print without a job; `print_failed.json` is the bridge's own example
    of its addition, not yet the contract's): the bodies the bridge sends equal them but
    for the ids and the time, and the app's tests should assert the same files.
- Notices (AP-40, to-do `push-event-detectors-bridge`; built 2026-12-18 against the fake app): what a person wants to
  hear about at the printer, for the admins' devices, by section 4.3 of the contract. `src/services/channel/notices.ts`
  (no Hono): the detectors as pure functions over one look at the printer and what they remember, and the watch that
  runs them after every change of the queue (which hears of every fresh printer report) and writes their notices into
  the outbox – `kind` is the notice's type, `expires_at` its `occurred_at` plus the time to live, which is also the
  entry's: a late notice is dropped, never delivered hours late. **Off without app access and in the replay** (its
  prints are no printer's now).

  | Notice | Fires | Lives |
  | --- | --- | --- |
  | `print_finished` | once per print: `FINISH` of a print the bridge saw running or paused – a queue job's (with or without a request) or one from the printer's screen (`job: null`, `data.name` the printer's name of it) | 6 h |
  | `print_failed` | once per print: `FAILED` of a print the bridge saw running or paused that no person stopped; `reason` (`filament_runout`, `error`, `unknown`), `print_error`, `message` (the catalogue's text of the code) and `name` as for `print_finished` – the bridge's addition to the contract | 6 h |
  | `print_paused` | once per pause the printer made, again after a resume; `cause`, `print_error` and `message` (below); **never a pause a person made** (cause `user`) | 1 h |
  | `hms_error` | once per code of severity `fatal` or `serious` **while the printer prepares, prints or is paused**, again when it comes back after it was gone for a minute or more (a shorter gap is the same error flickering); never for a code that explains the pause told, while that pause lasts; `message` the catalogue's text in English and German, `null` without one | 1 h |

  - **A look** is the printer's state, how it names the print (the queue's `printRef`, the `task_id`; a print from
    the screen by its name), `print_error`, the HMS list and, from the MQTT state store where there is one, whether
    the AMS is in a filament change and when the printer last confirmed a `pause` or a `stop` command. No look while
    the queue sees the printer out of sight – it hears of a new connection only from its first report that names
    `gcode_state` – nor while the state is unknown: a reconnect never reports from stale values. Besides the queue's
    changes the watch looks once more when a wait ends (a timer), in case no report comes before.
  - **Once per occurrence, also across a restart:** what the detectors remember – the print last seen, its name and
    how far it was told (`active`, `pausing`, `paused`, `finishing`, `failing`, `ended`; a phase that waits with
    since when, a told pause with the HMS codes that explain it), the HMS errors told and since when they are gone –
    is kept in `notice_memory` (migration 0012), written in one savepoint with the notices it led to; a write that
    fails is undone, logged once for a run of failures, and tried again at the next look. Waits and the minute of a
    gone HMS code count on the monotonic clock; after a restart they go on from the wall-clock time they began. A
    restart in the second between the printer's confirmation of a pause or a stop and the report that shows it loses
    the confirmation (the hints live in the process): that pause or stop then counts as no person's. A `FINISH` of a
    print the bridge never saw running is no news (the first look after a start, a print from the screen that came
    and went out of sight) – unless the queue completed the print's job within the last minute, so that every
    `job_completed` has its `print_finished`; a finish, a failure or a pause that happened while the printer was out
    of sight or the bridge was down, of a print it saw running, is told when it is seen, `occurred_at` then being
    that moment. A `FAILED` the bridge never saw running is no news either.
  - **No pause for the queue's own filament changes:** the printer stays `RUNNING` while the AMS changes (recordings
    `print-ams`, `pause-resume-stop`); only `PAUSE` counts.
  - **A pause waits for its code** (`PAUSE_CODE_WAIT_MS`, 20 s): the printer names a code some seconds after the
    state (the recordings: `print_error` 2 s after its HMS entry; the stop's `0300-400C` 6 and 16 s after `FAILED`).
    It goes the moment `print_error` names one, a person's pause (a `pause` confirmed at most 30 s before it began,
    from the panel, the app or the slicer in the network) is settled at once and sends nothing, and any other goes
    when the wait ends with the cause known then; a pause that ends before its wait (a resume) sends nothing.
    `occurred_at` is the moment the pause began.
  - **The cause of a pause:** a runout by `print_error` (`xxxx-8011`, `xxxx-801A` of the AMS and the external spool,
    `0300-8004`, `0300-8015`; every code of that shape says so in Bambu Lab's lists) or an HMS runout entry
    (`07xx-2s00-0002-0001`); a prompt of the AMS or the external spool to load or unload (`xxxx-C0xx`, the external
    spool's `07FF-C006` while a spool was fed by hand) `filament_change`; any other code `error` (a cut that failed,
    a jam, a clog, the plate warnings); without a code `user` for a confirmed `pause` (sends nothing), then `error`
    for an active HMS error, `filament_change` while the AMS is in one, else `unknown`. `message` is the catalogue's
    text of `print_error`, else of the first HMS error that explains the pause. The simulation has no state store:
    its pauses are never a person's.
  - **What explains a pause:** its HMS runout entry, the HMS errors of the module its `print_error` names (the first
    four digits: `0700-2000-0002-0001` for `0700-8011`), or, without a code, the HMS errors that paused it. None of
    them is an `hms_error` while the pause lasts – one runout is one push – and an HMS error that appears while the
    pause waits for its code is held until the pause is settled.
  - **A failure waits for the signs of a stop** (`FAIL_CODE_WAIT_MS`, 30 s): the stop's code `0300-400C`, a `stop`
    the printer confirmed at most 30 s before, or the queue's cancel of the job (`CANCELLED`) – then it sends nothing
    (a person did it). Another code sends `print_failed` at once (`filament_runout` for a runout, else `error`),
    none at the end of the wait (`error` with an active HMS error, else `unknown`).
  - **The job events first:** the finish or failure of a queue job's print is told only once the queue has ended the
    job (`JOB_END_WAIT_MS`, 60 s, for a queue that cannot: its look at the report failed), so that `job_completed` and
    `job_failed` are in the outbox before `print_finished` and `print_failed`; the queue tells its listeners also
    after a change that threw, and the store's state alone would run ahead.
  - **The job of a notice** is the queue job that printed the print (`printRef`), with its `request_id` (`null` for a
    job without a request), `null` for a print from the screen; an HMS error, which goes only while the printer works
    on a print, names that print's job. For a job with a request the outbox keeps the order of `job_completed` before
    the `print_finished` of the same job: the app tells the request's owner from the job event and the admins from
    the notice, and an admin who owns the request hears it once (the app's rule).

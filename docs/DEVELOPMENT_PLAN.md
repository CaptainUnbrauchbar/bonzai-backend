# Development plan

As of 2026-12-18. How the bridge gets built: the target, the decisions that bind it, the planned structure, the
order of work, and the way of working in this repository.

The project scope and the decisions are kept in the main repository [bruno][main] and stay the authority:
[PROJECT_SCOPE.md][scope], [DECISIONS.md][decisions], [ARCHITECTURE.md][architecture] and
[OPEN_SOURCE.md][opensource]. This plan repeats from them only what someone working here needs at hand. Where the
two disagree, the main repository is right and this file gets corrected. The work packages (AP-xx) are the
[issues of the main repository][issues].

**Tried on the owner's hardware so far (2026-12-18):** Debian on the server with the playbook's roles, the NFC
reader (spike C and the bridge's NFC service), the upload from OrcaSlicer (spike A and the bridge's endpoint), the
slicer's command line on the N150, the printer (spike B, the plate-detection spike, the bridge reading
it), the camera through go2rtc and the bridge, and the display with the kiosk. Not yet: a print sent
through the bridge's queue (the first print from afar), the smart plug. Released: `v0.3.0` (2026-12-18). Section
2.3 lists what was looked up, and where.

## Status

| Phase | Content | State |
| --- | --- | --- |
| 0 – Clarify | Spikes at the printer, the NFC reader and the slicer; Debian on the server | Prepared without the hardware (2026-12-14): the spike scripts, the Ansible roles `base` and `nfc`, the setup guide and the installer answers in the main repository. **2026-12-16:** 0.1 done (Debian 13 on the server, the roles `base` and `nfc` applied; findings in `docs/HARDWARE.md` of the main repository), 0.2 done (spike A), 0.4 done (spike C), 0.7 in part (first half in WSL on 2026-12-15; `setup.sh` and the test models on the N150 on 2026-12-16). **2026-12-17:** 0.3 done (spike B in two runs; rest open: `extrusion_cali_sel` with a K profile of a third-party spool, a plate mismatch with a file sliced for another plate, whether the `md5` is checked, a second plate for `device.plate`), 0.8 done (spikes E and E2: OrcaSlicer's own AMS sync through our printer agent, live test passed; three small tests open), 0.6 done (findings in scope section 4 and `docs/HARDWARE.md`; the recordings scrubbed into `test/fixtures/printer/`; B8 stays open until the plug's spike decides B9, both NFC options work). **2026-12-17:** 0.5 done (the display: landscape, touch 1:1, power from a USB port, DDC/CI brightness; findings in `docs/HARDWARE.md` of the main repository; the role `kiosk`). **2026-12-18:** B8 decided (`nfc-pcsc`, PR #48). Open: of 0.7 the owner's presets and real models and a start on the printer (`spikes/README.md`) |
| 1 – Read | Skeleton, printer state, live API, operation on the server, camera | Steps 1.1 to 1.6 done (2026-12-14): AP-10 complete. 1.7 onwards can start: the recordings of step 0.3 are in `test/fixtures/printer/` (2026-12-17). **1.7 done (2026-12-17):** the typed state model, the merge of partial reports and the reducer over time as pure functions in `src/services/printer/`, tested against the recordings; USB stick with its free space, door (confirmed at the printer), firmware of every module; the snapshot gained the optional fields `filament_id`, `firmware.modules` and `usb_stick_space` without a new `schema_version`. **1.8 done (2026-12-17):** the MQTT adapter (MQTT.js, TLS without certificate check and without SNI, reading only: `pushall` and `get_version` after every connect), reconnecting after 1 s, 2 s, 4 s … up to 60 s, reachable since / unreachable since; tested against an aedes broker and confirmed at the printer (connect, snapshot, a 67 s outage with reconnect). **1.9 done (2026-12-17):** the replay of a recording beside the simulation (`MOCK_PRINTER=replay`, `MOCK_PRINTER_RECORDING`, `MOCK_PRINTER_SPEED`), feeding the same state store as the MQTT adapter, at the recorded pace, in a loop; snapshots named `replay`. **1.10 done (2026-12-17):** `GET /api/printer/live`, a WebSocket that sends the snapshot first and then each change, at most one a second per client, with a ping and a heartbeat every 30 s; a single-use ticket over REST for browsers (`POST /api/printer/live/ticket`); origin, token and kind checked on the handshake as on any request; at most 16 connections; closed with 1001 at the stop (B4, B5). Ahead of 1.7 and 1.10 (2026-12-16), so that the app can build its printer view: a provisional, versioned printer snapshot contract (`src/shared/printer.ts`), `GET /api/printer` over REST, and a clock-driven simulated source for `MOCK_HARDWARE=true` (`docs/ARCHITECTURE.md`, "Printer state"). 1.7 fills it from the real reports, 1.9 adds the replay beside the simulation, 1.10 the WebSocket **1.11 and 1.12 done (2026-12-17), applied to the server on 2026-12-17:** the Ansible roles `node` (B10), `bridge` (B11; service, env file, data folder), `tailscale_serve`, `backup` (nightly, local only) and `go2rtc` (camera, credentials from the bridge's env file), tried in a Debian 13 container; the camera reaches the app through a relay route of the bridge, a follow-up (`docs/ARCHITECTURE.md`, "Camera"). **Camera relay route (2026-12-17, PR #33), tried on the server on 2026-12-17: MSE through the relay, a stream parameter in the URL ignored, a type outside the allowlist refused; WebRTC from a browser comes with the first page that plays the camera:** `GET /api/camera/live` (admin, panel), a WebSocket in go2rtc's protocol relayed to go2rtc's `/api/ws` for the one stream of `GO2RTC_STREAM` (WebRTC signalling and the MSE fallback, an allowlist of message types each way), with a ticket of its own (`POST /api/camera/live/ticket`), at most 4 viewers, cut off when 2 MiB behind, 1014 with a reason when go2rtc is away, closed with 1001 at the stop; `GET /api/camera` says whether a camera is set up; `GO2RTC_URL` (`off` switches it off; none with mock hardware unless set), tested against a fake go2rtc (`docs/ARCHITECTURE.md`, "Camera relay"). **Device page live in OrcaSlicer (PR #34, confirmed inside OrcaSlicer on 2026-12-18, `orca-device-tab-page` done; follow-up `device-camera-live-badge-red`):** `GET /device`, a read-only page with the camera (go2rtc's player from v1.10.0, vendored unchanged, a fresh ticket for every connection) and the print status (live API with polling as the fallback) for OrcaSlicer's Device tab, served without a token; the bridge accepts a token in `X-API-Key` as well (both headers must agree), and the slicer kind may read the printer and watch the camera, because OrcaSlicer sends the preset's one key from that page; the page's origin goes into `APP_ORIGINS` (`docs/ARCHITECTURE.md`, "Device page"). Live in OrcaSlicer and in the browser: the camera plays over WebRTC straight from go2rtc in 1920×1080, the WebSocket closes once it plays, the status and the AMS match the printer. AP-14 done in the app (the printer view over the live API, app PR 53, released in v1.5.0). **Snapshot completion built (2026-12-18, to-do `snapshot-completion`, AP-11):** additive `stage` (14 named stage numbers with texts in `en`/`de`, any other as unknown with its number), `fans` (part cooling, chamber, heat break in percent, the heat break in steps of 10 %) and `airduct_mode` (its code, named `unknown` until the names are compared with the printer's screen), decoded only from what the recordings show, and the firmware guard `firmware.check` (tested, older, newer, unknown against 01.03.00.00, one log warning per connection after its version answer, refusing nothing); left for the owner's recording session: what the air duct's modes mean, the parts 48 and 160 it lists but never reports, and the packed `device.fan`. Next: the camera in the app. **720p stream for the phone layout built (2026-12-19, to-do `camera-phone-stream-720p`, not yet on the server):** the role `go2rtc` installs `vainfo`, `intel-media-va-driver` and `ffmpeg`, puts go2rtc's account into `render` and adds `printer_720p`, re-encoded by go2rtc's own ffmpeg on the graphics (VAAPI, 1280 × 720, 30 frames a second, about 1.1 Mbit/s, started by its first viewer, never in software); the relay takes `?quality=1080p|720p` (default 1080p) and maps it to `GO2RTC_STREAM` or `GO2RTC_STREAM_720P`; open: the check on the server (the graphics in use, an hour's heat, the added delay) and the app's choice by layout |
| 2 – Print | File parsing, upload, machine queue with plate clearance, slicer upload, touch panel | **AP-20 done (2026-12-17, PR #35):** random-access `.gcode.3mf` parser (`src/services/threemf/`, `yauzl` 3.x + `fast-xml-parser`, B7) and canonical plate types (`src/shared/plate.ts`, B16; `src/shared/threemf.ts`), reading plates, thumbnails, print time, weight, filaments (type, colour, `tray_info_idx`, grams/metres), objects with `identify_id`, nozzle, printer model, plate type and `Metadata/plate_N.gcode.md5` without loading G-code into memory; localised `validation_error` texts (`en`, `de`). Confirmation against real `.gcode.3mf` exports from OrcaSlicer on the owner's machine stays open. **AP-22 done (2026-12-17, PR #36):** migration `0002_queue_metadata.sql` (`plate.plate_type` for B16 + parsed job metadata), `.gcode.3mf` intake with a body limit and reference-safe file cleanup (`files.ts`, `intake.ts`), printer-to-queue wiring (`wiring.ts`, tested against real P2S recordings and the simulation), and the REST API (`src/routes/plate.ts`, `src/routes/jobs.ts`, `src/shared/queue.ts`, `plate.type` in `GET /api/printer`). **AP-23 done (2026-12-17, PR #37):** pure pre-flight check and AMS/external-spool filament mapping (`src/services/preflight/`, `src/shared/preflight.ts`, additive `nozzle_diameter` in `PrinterSnapshot`), matching strictly by material and RGB colour (ignoring OrcaSlicer `OF…` vs Bambu `GF…` filament IDs; since to-do `preflight-colour-hue-matching`, 2026-12-18, the colour by what a person sees – an equal RGB first, then the only slot of the material in the `same` or a `similar` colour while all others are `different` (a green for a green, `auto_similar`), then the clearly nearest slot judged `same` in OKLab, never a merely `similar` one among several, `color_mismatch` only for a strong deviation and for black on a clear slot until a sliced file proves OrcaSlicer's `#000000`, `00000000` as clear filament, and no automatic choice by colour while the AMS reads a spool, `ams_reading`, while an equal RGB maps during a read), a tray chosen by hand kept out of the automatic match, every blocker and warning with a scope (job or moment) and the phases release and start, blocking ambiguities/mismatches/missing stick/unconfirmed plate/unset bed plate, warning on colour mismatch, unknown tray colour, a loaded external spool and low filament, with localised texts (`en`, `de`) and the mapping rule in `docs/ARCHITECTURE.md`. **AP-25 done (2026-12-17; tried with OrcaSlicer on 2026-12-18: an upload arrived as a job):** OctoPrint upload subset (`src/routes/slicer.ts`, `GET /api/version`, `POST /api/files/local` behind `allow('slicer', 'admin')` with `X-API-Key` or Bearer), streaming `.gcode.3mf` straight to disk via `busboy` (MIT, `src/lib/multipart.ts`) with hard size limits (sized and chunked, 413 on overflow, cleanup on every error), plate selection from `plateindex`, AP-20 parsing, queueing **on hold** with initial `phase: 'release'` pre-flight (`passed`/`blocked`), never auto-starting even on `print=true` (invariant #5). **AP-21 done (2026-12-17, not yet confirmed at the printer):** FTPS upload adapter (`src/adapters/printer/ftps.ts` with `basic-ftp` 6.2, implicit TLS on 990, no SNI, stick root only, streamed with progress, free-space check from a fresh MQTT report instead of `AVBL`, `SIZE` verification, a partial file deleted after a failed upload, cleanup of old `bonzai-<job id>-*.gcode.3mf` files by job id that never deletes the file being printed nor deletes for room while printing, one call at a time; not wired yet, the queue runner calls it) plus mock (`ftps-mock.ts`, for tests and `MOCK_HARDWARE` once the runner exists), localised errors (`en`, `de`) and fake implicit-FTPS server tests (`test/printer/fake-ftps.ts`). **AP-24 done (2026-12-17, PR #39, not yet tried at the printer):** MQTT command builders (`src/services/printer/commands.ts`: `project_file` with the pre-flight's mapping for AMS and external spool, `pause`, `resume`, `stop`, `print_speed`, `ledctrl`), a publish transport on the MQTT adapter, and `PrinterControlService` (`src/services/printer/control.ts`): every command confirmed only by a later status report (invariant #8; 504 `timeout`, fast failure on a `FAIL` reply or a disconnect), no commands to a printer without a report since the connect within 10 s (half-open connection), and a start that runs the pre-flight of phase `start` itself, sends only from a passed result and only the mapping the person released (kept by the queue, migration `0003_job_print_mapping.sql`), with a numeric `task_id` the queue recognises and a hook that occupies the plate before the send; HTTP routes `POST /api/printer/{pause,resume,stop,light}` (admin, panel) and `POST /api/printer/speed` (admin), additive snapshot fields `speed_level` and `chamber_light`, the same rules in the simulation mock. No caller of the start yet. **Pre-flight result on jobs (2026-12-17, to-do `job-preflight-result`):** every job carries its last release pre-flight in full as `preflight_result` (texts per request in `en`/`de`, migration `0004_job_preflight_result.sql`), `POST /api/jobs/{id}/preflight` (admin, panel) runs it again, and a release runs it first and keeps its result, so a job blocked at the upload can be released and a stale `passed` is not trusted. **Automatic pre-flight re-check (2026-12-18, to-do `preflight-auto-recheck`):** `src/services/queue/preflight-recheck.ts` + `preflightInputFingerprint` + `queue.recheckQueued` automatically re-check all `QUEUED` jobs (debounced 500 ms) on the first fresh report after start, when the printer comes back in sight (reconnect or stale gap), or when plate type, AMS/external trays (`present`, `material`, `color_hex`, `filament_id`), nozzle or printer model change (and evaluate newly queued `pending` jobs while in sight); never runs while the printer is out of sight or its model is not known yet, so a switched-off printer or a missing model does not revoke releases. **A release applies to what the person saw (2026-12-18, to-do `release-seen-mapping`):** every job carries `preflight_fingerprint` (its mapping, what each mapped slot held – material, colour, the tag's `tray_uuid` – and its warnings), and a release that names it is refused with 409 – the job with its new result in the answer – when the fresh pre-flight maps the filaments differently, finds another spool in a mapped slot or has a new warning; without it the release behaves as before until the panel and the app send it. **Editing a job on hold (2026-12-18, to-do `bridge-job-edit-api`, not yet on a screen):** `PATCH /api/jobs/{id}` (admin, panel) sets the slots chosen by hand per filament – kept with the job and passed to every pre-flight of it (release, automatic re-check, start) until set back to automatic; another material or an empty slot still blocks, a strong colour deviation only warns – and the print options bed levelling, flow calibration and timelapse (migration `0014_job_edit.sql`), runs the release pre-flight and never releases; the options are part of `preflight_fingerprint`; `PUT /api/jobs/{id}/request` (admin) links a print request or removes the link; both only for a job on hold. **Queue runner done (2026-12-17):** release → FTPS upload → start with the start pre-flight and the released mapping, back on hold with a reason when the start fails before the send, the time limit after it, the stop after a cancel (`CANCELLED`), `QUEUE_AUTOSTART`, the whole path with `MOCK_HARDWARE=true`; not yet tried at the printer. **AP-45 touch panel built (2026-12-17, PR #44 + follow-ups #45, #46, #49, #52, `touch-panel-layout` done 2026-12-18, B12):** `GET /panel` (`src/routes/panel.ts`, `public/panel/`), plain ES modules + dark OrcaSlicer-styled CSS matching the PWA (`Inter` + `JetBrains Mono`, `#242428`/`#2D2D31` greys, `#00675B`/`#4DB6AC` teal, `4/6/8/12 px` radii) sized for `853 × 533` CSS px (`kiosk_scale: 1.5`), focused on AMS management (full-width slot rows, fill bars, slot details, external spool) and the print queue (compact active-print bar, deliberate 2-step plate clearance with outcome, full queued-job list with thumbnails, filament chips, blockers and per-job pre-flight re-check), always-visible build plate picker (`PUT /api/plate/type`) and chamber light, bilingual EN/DE, offline without camera or text input; `bruno-kiosk-idle.service` (`display-idle.mjs` + `i2c` udev rule) dims to ~30 % after 30 s idle, shows a 10 % standby lockscreen while the printer is reachable and turns the screen off (`wlr-randr` + DDC) when the printer is offline, with touch wake-up and SSE low-power Chromium sleep (PR #45, #46, confirmed on the Waveshare 8DP-CAPLCD). **Kiosk fixes (2026-12-18):** after 1 h of standby the display turns off as well, a touch wakes it; the idle daemon restores the output scale that cage loses after an HDMI hotplug; the standby image belongs to the role (PR #49); sharp text: the output stays at scale 1 and `kiosk_scale` 1.5 is Chromium's page zoom, because cage 0.2 has no fractional-scale protocol (PR #52, tried on the display; after `v0.3.0`). **Kiosk wakes on events (2026-12-18, `kiosk-wake-on-events`, built, not yet tried at the display):** a print that finishes, fails or pauses, an NFC tag and a new job in the queue wake the display like a touch, transitions only, each switchable (role `kiosk`); `/panel` hears of a wake out of standby or off only once the display has been switched on, so a touch on a display that is still dark only wakes it (out of `off` after an HDMI settle time of 1.5 s, and the page swallows taps for 1.5 s after such a wake); one wake per kind in 10 minutes, only a tag a person placed, and an event never clears the standby limit (after the review by agent Soenke); no quiet hours at night (an open question for the owner). Open for AP-45: NFC spool loading (with AP-33) and power switch (with AP-44). **The queue from the touch panel (2026-12-18, to-do `panel-queue-control`, owner's priority; not yet tried on the display):** the panel token may release, hold, move, queue again and delete jobs (never upload, G-code or settings; `test/access.test.ts`), by the same `queue.release` with its release pre-flight, which never confirms the plate; on the panel a passed job on hold starts from its card (**Start** when nothing keeps the queue from starting it right away, otherwise **Release** with the reason it waits), the job details hold, move, re-check and delete (confirm step), a refused release shows the blockers or the changed mapping, `hold_reason` is shown, a **Queue | History** switch lists the latest 20 ended jobs with **Queue again**, and the plate gate names the job its confirmation starts or says that none is released; tried with `MOCK_HARDWARE=true` through the kiosk proxy at 853 × 533. After the review: taps are swallowed for 0.4 s after the layout changes (a closed sheet, the delete confirm, the history switch, the plate gate gone), the delete confirm moved its danger button away from Delete, job actions time out after 15 s with Close still usable, no Start without a USB stick, and the queue is read again when the trays change; the double taps of the review repeated in the mock. **Reload after a deploy (2026-12-18, to-do `panel-reload-after-deploy`, not yet tried on the display):** the bridge names the build of the panel it serves (`panel_build` in `GET /api/health`, a hash over the panel's files, also in the page's `<meta>`), and the open page reloads itself once, at a safe moment (no sheet, nothing under way, 30 s without a touch, the bridge back), never in a loop; tried with a restarted mock bridge. **Plate confirmation on a hold at the panel (2026-12-18, to-do `panel-plate-hold-confirm`, not yet tried on the display):** the gate's **Plate is clear** and **Print failed** confirm on a hold of 2 s instead of a confirmation sheet (the panel stands at the printer; the app keeps its sheet), the warm bed and the job that starts next stand in the gate, a touch that wakes the display starts no hold; tried with `MOCK_HARDWARE=true` through the kiosk proxy, also with the display dimmed. **Build plate detection & warning control (2026-12-18, `plate-detection-spike`):** `PrinterSnapshot` surfaces additive `print_error`, `detected_plate_id` and `detected_plate_type` (`P0101` → `textured_plate`, `P0501` → `eng_plate`); `wiring.ts` auto-updates `plate.type` from fresh camera detections without overwriting manual selections on unreadable plates (`00000`, Cool Plate SuperTack) or stale startup values and never altering `plate.state` (since to-do `plate-type-stale-detection`, 2026-12-18, a stale `cur_id` after a start or reconnect no longer sets an unset plate type either: only stage 11 or a `cur_id` that changed since the first one after the bridge start does; since to-do `plate-type-stage11-stale-cur-id`, 2026-12-18, only a changed `cur_id` does, as an unchanged one in stage 11 may still name the previous print's plate); `POST /api/printer/ignore` skips paused plate warnings (`0500-8051` mismatch, `0500-8062` unread marker); `POST /api/plate/detect` runs the fixed P2S idle scan macro (`G28 A` + `G1 Z50` + `M972 S19 P1 T50000`) strictly gated on `plate.state === 'clear'` and idle printer; `/panel` displays paused plate warnings with an Ignore button and offers "Detect plate" in the plate picker. Built and deployed with `v0.3.0`, but no print has gone through the queue yet: the first print from afar (release → FTPS upload → `project_file`) is still to try, and with it AP-21 and AP-24 at the printer. **Print records and the outbox built (2026-12-18, to-do `bridge-print-records-outbox`, AP-27), against the fake app:** one record per print in SQLite (migration `0008_print_records.sql`) – a queue job's through the queue's hook `onJobSaved` inside its transaction, from the sent start command to its end, for every way a job can end, with the outcome of the plate confirmation, the last progress and layer, the file's grams per filament with the slot and spool at the start, room for energy and price (AP-44); a print from the printer's screen without a job; `GET /api/history` (admin, panel). The outbox (migration `0009_outbox.sql`): entries with a UUID as `Idempotency-Key`, delivered one at a time in order through the app client (which now retries a request with a key like a GET), 2 s … 5 min after failures that may pass, parked after the entry's own 4xx (400, 413, 415), a gate that delivers only after the app's `GET /api/bridge/hello` lists contract 1 (asked only while entries wait; closed by 401/403/404, never parking, asked again hourly or after 15 min), time to live, going at once when the app is reached again, cut off cleanly at the stop and going on after a restart; its summary in `GET /api/app-access`, `GET /api/outbox` (admin); the fake app's generic receiver. Nothing is enqueued yet. **Sending a parked entry again (2026-12-18, to-do `outbox-retry-parked`):** `POST /api/outbox/{id}/retry` (admin) puts a parked entry back at its old place in the order with its same id as idempotency key (anything else 409, an unknown id 404, a parked one past its time to live expired); the app's own error code and message of the last failed try kept (migration `0010_outbox_app_error.sql`) and shown in `GET /api/outbox`; `parked` in the summary of `GET /api/app-access` counts the entries that can still be sent again (a parked one past its time to live becomes expired, at once in the counts); dropped entries are deleted 30 days after their last try, except a parked usage booking (kept until an admin sends it again or drops it with `DELETE /api/outbox/{id}`, admin only, 409 unless parked; to-do `outbox-parked-booking-prune`); a delivery clears the error of an earlier refusal (to-do `outbox-retry-review-notes`). **Job events and progress built (2026-12-18, to-do `bridge-events-progress-wiring`, contract 1 of the main repository's `docs/BRIDGE_APP_CHANNEL.md`), against the fake app:** the job events of a job with a request (`job_started`, `job_completed`, `job_failed`, `job_cancelled`, `job_outcome`, `job_removed`) written into the outbox in the queue's transaction, and the progress of its running job (AP-47) as direct calls at the contract's pace; off without app access. **The `limits` of the app's `hello` applied (2026-12-19, to-do `channel-use-hello-limits`):** each valid, in-range limit is used for the connection (the progress pace follows `progress_interval_seconds` and `progress_stale_seconds`), the contract's constant stands for a missing or out-of-range one (logged once) and again after the gate closes until the next `hello`. **Notices built (2026-12-18, to-do `push-event-detectors-bridge`, AP-40), against the fake app:** `print_finished` (6 h), `print_paused` with its cause and code (1 h) and `hms_error` with the catalogue's texts (1 h), each once per occurrence by pure detectors over the printer's reports, remembered across a restart (migration `0012_notice_memory.sql`), into the outbox for the admins' devices; off without app access and in the replay. After the review: no `hms_error` while the printer works on no print, none for the code that explains the pause told, a pause and a failure wait for their code (20 s, 30 s), a pause or stop a person made sends nothing, the new `print_failed` (6 h, the bridge's addition to the contract), the job events before the notices of the same print, and the waits on the monotonic clock. **Usage bookings built (2026-12-18, to-do `usage-bookings-ap34`, AP-34), against the fake app:** per print, when its record ends and in the same transaction, one booking per filament used for the spool in its slot at the start (the file's grams, × the printed share after a failed or cancelled print; a slot without a spool books without one), kept on the record (`usage`, migration `0013_print_record_usage.sql`) and sent only with `APP_SEND_BOOKINGS=true` (off by default, contract 5.1; usage kept while off is never sent later); the app's answer refreshes the spool copy. After the review: while the switch is off the outbox holds back bookings that wait from before (`held` in the summary), a refresh keeps what a booking's answer wrote while it ran, and every usage that cannot be written is logged with its record. **Files of ended jobs (2026-12-18, to-dos `server-job-file-retention`, `requeue-missing-file`, `upload-413-drain-body`):** the newest 100 ended jobs keep their files, within 20 GiB (`ENDED_JOB_FILES_KEEP`, `ENDED_JOB_FILES_MAX_GIB`; at the start and hourly, never a file of a queued or active job), `has_file` on every job, a requeue whose file is gone refused with 409, the job lists hold the newest 50 ended jobs (`?ended=`, `ended_total`), and an oversized `POST /api/jobs` gets its 413 also while the client is still sending (the slicer upload `POST /api/files/local` too, to-do `slicer-413-drain-body`) **A printer gone quiet (2026-12-18, to-do `printer-half-open-connection`):** after 10 s without a status report (`REPORT_STALE_MS`) the queue counts the printer as out of sight, as after a lost connection – no start, no plate confirmation, the gap counts towards `MAX_UNSEEN_MS` – so a half-open MQTT connection no longer passes for a connected printer until the keepalive drops it; `machine.ts` unchanged (at the server the last report was never more than 2 s old, over a print and 41 minutes of idle). **The queue on the live feed (2026-12-18, to-do `live-queue-message`):** a `queue` message with the queue's revision for the admin and the panel, right after the connect and at every change of what `GET /api/queue` answers (at most one a second, never for a rolled-back change), so that the panel and the kiosk helper need not poll the queue; neither uses it yet. **The spool in a slot follows the app (2026-12-19, to-do `spool-copy-stale-weight`, part 1):** every slot assignment – by hand, after a scan, an original Bambu spool by its spool ID – refreshes the spool copy at once (a refresh under way is followed by one more, `refresh({ after: true })`), and every change of the copy sends the `slots` list again (`event` `null`), so a spool weighed in the app shows its new weight on the panel within a second of its insertion, and the periodic refresh reaches the panel too; still open: a refresh button on the panel **A failed start that cannot go back on hold (2026-12-19, to-do `runner-retry-start-aborted`):** when `startAborted` fails too after a failed `startSent` (a database error, nothing sent), the runner tries the hold again (6 tries, the waits doubling from 0.5 s, then once a minute) instead of leaving the job `UPLOADING` and the queue blocked; a restart meanwhile ends the job `FAILED` `bridge_restarted` as before. A slicer upload whose pre-flight fails after the job was added answers 201 with the job (pre-flight `pending`) instead of a 500 that made the slicer upload a duplicate. **Part 2 (2026-12-19):** `POST /api/app-access/refresh` follows a refresh under way with one more (`after`), so the app – whose browser calls it after it changed a spool (app v1.16.0) – finds its change in the copy within a second; a booking's answer writes the copy through `SpoolService.setQuantity`, whose listeners send the `slots` list again; the periodic refresh stays the fallback **Fresh after a reconnect (2026-12-19, to-do `commands-stale-status-after-reconnect`):** the tracker notes per connection which report parts were carried (`REPORT_PARTS`: the slot parts, the stick, the plate marker); a start is refused (503 `printer.awaiting_reports`, nothing sent) until this connection's reports carried the slots, the feed, `gcode_state`, `ams_status`, the nozzle and the stick, and the queue runner waits on it as on a busy control (no hold, no second upload or send; after 2 minutes with the file on the stick back on hold as for a busy control); the plate scan also waits for the plate marker; pause, resume, ignore and the speed wait for `gcode_state` of this connection (503 in English and German); the stop is sent without it, since a stop to an idle printer does nothing and a refusal could leave a print running; a job's cancel (`runner.cancel`) follows the same rule (2026-12-19, to-do `runner-cancel-stale-state`): until this connection has named `gcode_state` (`control.awaitsPrintState()`) the stop goes out for a job that is starting, printing or paused, whatever the merged state says, and one stop under way is shared with a person's stop of the printer. **Files that no job references (2026-12-19, to-do `orphan-job-files`):** the hourly retention round also removes a `files/<uuid>.gcode.3mf` or `thumbnails/<uuid>.png` that no job names and that was last written more than a day ago (a crash between saving an upload and queueing it), never a younger one, logged by counts and file names. **Part 3 (2026-12-19):** the panel's AMS card has a refresh button in its head (icon only, as the chamber light; the owner's variant A): `POST /api/app-access/refresh`, then the slots read again, `[lädt]` with the cursor meanwhile; the panel's top bar loses the printer's state word (the queue column shows it), and the plug's reading moves to its very right as a grey button with a plug icon, the watts and a chevron (the owner's variant A) **The queue reads only what is open (2026-12-19, to-do `queue-decision-reads-all-rows`, migration `0019`):** the decision and the runner read the jobs that have not ended through a partial index (`queue.openJobs()`), the lists find the latest ended ones through another; with 1,000 ended jobs the decision takes 0.10 ms before and 0.01 ms after, the default list 0.5 ms and 0.2 ms, results and order unchanged; the pre-flight re-check reads `queue.openJobs()` too. **The kiosk proxy's log while the bridge is down (2026-12-19, to-do `kiosk-proxy-waiting-log-rate`):** one line at the first failure, then at most one summary a minute, one line when the bridge answers again (before: about 140 lines a minute). **One German word each (2026-12-19, to-do `panel-wording-sweep`):** "Auftrag" instead of "Job" in the German API messages, the plate names (English originals, as the panel) and a decimal comma in the pre-flight messages and the panel's nozzle, and the filled danger button of the panel in the design's red `#B42318` with white text (before `#FF7B72`). |
| 3 – Filament | NFC reader, OpenSpool tags, slot assignment, usage per spool | **AP-30 and AP-31 built (2026-12-18, PR #48):** the NFC service behind an adapter – PC/SC through `nfc-pcsc` (optional dependency, loaded lazily; B8) or the mock with emulated tags – choosing the contactless reader by its name, never the SAM slot, surviving replugging and pcscd restarts (new context after 1 s … 60 s); reading UID, chip (ATR), writability and OpenSpool data of a tag once per placing, foreign chips (MIFARE Classic) by their UID only; the write request (onto the tag on the reader or the next one within N s, optional expected UID, one at a time, cancellable while it waits, checked again, written page by page, read back; never locked); `GET /api/nfc`, `POST`/`DELETE /api/nfc/write` (admin, panel), mock routes; `nfc` messages on the live WebSocket for the admin and the panel; `NFC_ENABLED`, `NFC_READER_MATCH`; the `bridge` role installs the native build's packages and checks the library loads. **Tried on the server with the real reader (2026-12-18):** Bambu tags reported as foreign MIFARE Classic with their UID, OpenSpool and blank NTAG215 read, an OpenSpool record written and read back, unplugging and replugging and a restart of `pcscd` recovered (`docs/ARCHITECTURE.md`, "NFC reader"). **App access built (2026-12-18, to-do `bridge-app-access`):** the bridge's client of the app (`APP_URL`, `APP_API_TOKEN`, `APP_SYNC_MINUTES`; off without them, a fake app in memory with mock hardware) with time limits, retries for network errors, time-outs and 5xx (a POST only when never sent) and the app's errors mapped; the read-only spool copy (migration `0006_spool_copy.sql`), refreshed at the start, every 10 minutes and on demand, replaced in one transaction, kept when a refresh fails; lookups by tag UID and AMS spool ID and a search; creating a spool in the app and linking one to a tag UID or AMS spool ID (409 naming the spool that has it; since to-do `bridge-link-via-spool-fields`, 2026-12-18, the link changes only the spool fields through the app's key-only route `PATCH …/items/{id}/spool-fields` – app v1.8.1, an older app gets a clear 503 and nothing changes – so a weighing or a booking between the bridge's read and its write is kept, and the bridge sends no PATCH of a whole item); `GET /api/app-access`, `POST /api/app-access/refresh`, `GET /api/spools`, `GET /api/spools/by-nfc-uid/{uid}`, `GET /api/spools/by-tray-uuid/{uuid}`, `POST /api/spools`, `POST /api/spools/{id}/link` (admin, panel); the helper `deploy/ansible/set-app-access.sh` for the server. **Live (2026-12-18):** the owner set the token on the server, the first sync against the app (v1.7.1, AP-32) read the spools. Released in `v0.3.0`. **AP-33 step 1 built (2026-12-18, not yet tried at the printer):** slot details of every AMS slot and the external holder in the state model (raw tray state, filament values, Bambu spool ID, `cali_idx`); builders for `ams_filament_setting` (the seven fields of spike B for an AMS slot; the external holder as 255/0/0, as Bambu Studio wrote it in `print-external`), `extrusion_cali_get` (an answer "Not find" with no profiles counts as an empty list) and `extrusion_cali_sel` (as Bambu Studio sends it; for the external holder seen in `print-external`, for an AMS slot untested); the answer of `extrusion_cali_get` read from the reply body; `writeSlot` in the control service – never for an original Bambu spool, the slot that feeds the extruder, a slot not present or not ready, during a filament change or while another command waits – confirmed by a report, then the K profile chosen automatically (the one profile with the filament ID and the nozzle, otherwise the printer default; owner's decision 2026-12-18) and selected, a failed K step leaving the write in place; the spool's values for its slot (default temperatures per material); the assignment kept in SQLite (migration `0007_slot_assignment.sql`, a spool in one slot at most), assigning (a Bambu slot only to the spool with its spool ID, never written), releasing, and the watcher on fresh reports (an emptied AMS slot or another spool released, a known Bambu spool assigned by itself – not in a slot the AMS has not read since it was emptied, whose values may be the spool's before); read-only for the replay; `GET /api/slots`, `PUT`/`DELETE /api/slots/{ams_id}/{tray_id}` (admin, panel), `slots` messages on the live WebSocket; the whole path with `MOCK_HARDWARE=true` (`docs/ARCHITECTURE.md`, "AMS slots and spool assignment"); the queue runner waits for a busy control (a slot write, a plate scan) instead of putting the job on hold, up to 2 minutes, without a second upload (to-do `runner-retry-command-in-progress`). **Slot feed check and tag re-read built (2026-12-18, to-do `ams-slot-check-and-reread`), not yet tried through the bridge:** `ams_select_slot` and `ams_get_rfid` for an AMS slot, confirmed by reports, with `POST /api/slots/{ams_id}/{tray_id}/check` and `…/reread` (admin, panel), **Check feed** and **Re-read tag** in the panel's slot details (the re-read is the way out for an unverified slot), and no feed while the AMS reads a slot. **AP-33 step 2 built (2026-12-18, to-do `spool-load-ap33`), tried with mock hardware only:** the load window after an NFC scan (`src/services/spool-load/`, rules as pure functions tested against the recording `slot-insert`) – a tag a spool of the copy has opens a window of 60 s, an unknown tag of an original Bambu spool one that learns it; the slot is the one a fresh report of the window showed empty and then filled (several at once: a person chooses; the external holder and any slot also by hand); the bridge waits until the AMS has read the slot, then writes it and selects the K profile through the slot assignment (assignment source `scan`), never a slot with an original Bambu spool, which is assigned only by the spool ID the AMS read; a tag that lay on the reader when the reader came up (a start of the bridge, a reconnect) opens nothing by itself, nor does one the reader lost for a moment, that was lifted for less than 10 s or that lay under a scanned tag and shows again when that one is taken away – a tag counts as placed only if the reader has not held it since it was last empty for 10 s (every rule and limit on a monotonic clock); the bridge never writes values it is not sure of (owner, 2026-12-18): while a window waits, another tag that shows without a scan – a spool picked up again within seconds (X, Y, X), a tag resting on the reader, a card that cannot be read – ends the window (`cancelled`, `other_tag`, with a text in both languages) and nothing is written, so the load window cannot be used while something rests on the reader; with an original Bambu spool the window lasts until the AMS has measured it (45 s at most after the read); a window holds its slot, and with it the queue runner, for 75 s at most before the set-up is sent and 100 s with it, below the runner's 2 minutes; a scanned Bambu tag the copy did not know is linked to that spool in the app after the window has ended, so that a slow app holds nothing up (`teach` `pending`, then the event `taught`; one tag per spool; without the app the spool is assigned and the tag not stored) – and only when the AMS read that very tag (otherwise `not_verified`: assigned, not stored); expiry, cancel, another scan, a spool pulled out again, a read that does not end, a busy control and a restart each have their rule; `GET`/`POST`/`DELETE /api/spool-load`, `PUT /api/spool-load/slot` (admin, panel), `spool_load` messages on the live WebSocket with texts in English and German; while a window has its slot the queue runner sees a busy control and the pre-flight re-check waits; with mock hardware `POST /api/slots/mock/{ams_id}/{tray_id}/insert` and `…/remove` push spools into the simulated AMS and take them out (`docs/ARCHITECTURE.md`, "Load window after a scan", with the list of what is untested at the hardware). **A filament change meanwhile (2026-12-19, to-do `spool-load-during-filament-change`):** while the AMS loads, unloads or purges (`ams_status` high byte 1, new `filamentChanging` of the slot source) the window's own time stands still – the 60 s, the 75 s hold, the fill level – and nothing is written until the AMS has been at rest for 3 s; the changes of one window may take 10 min together, then it ends (`expired` while waiting, else the new failure `filament_change` with a text in both languages); untested at the printer. **K profile again before a print (AP-33 step 3, 2026-12-18, to-do `kprofile-reselect-before-print`), not yet tried at the printer:** before `project_file` the start checks the K profile of every used slot with a spool the bridge wrote; where the slot shows another one than the bridge chose, it chooses again by the one rule from the printer's list for the current nozzle (exactly one fitting profile wins; otherwise the default, but never back to "no profile" while the slot shows one that fits), selects only if that differs and keeps the choice (never a slot that may hold an original Bambu spool or no longer shows its spool's filament ID, only slot values of this connection, each confirmed by a report, at most 30 s, busy meanwhile, and `project_file` only once nothing else is in flight); a selection that fails does not stop the start but stays on the job as the warning `k_profile_not_selected` in its `preflight_result`, which the panel and the app show; nothing is sent when the slots show the bridge's choices for the nozzle the printer has now (the nozzle diameter is kept with the choice in `slot_assignment.cali_nozzle`, migration 0018, 2026-12-19, to-do `kprofile-nozzle-with-choice`, because the printer keeps a slot's `cali_idx` through a nozzle change; a choice kept without its nozzle, as every row from before, is chosen again once). **Next:** try both steps at the printer and the reader (`ams_filament_setting` from the bridge, `extrusion_cali_sel` for an AMS slot, a scan followed by an insertion), the panel's spool dialogs on this API (to-do `panel-spool-dialogs`), the K profile selected again before a print; then the outbox on the same client (AP-27, AP-34). **AP-37 plug-in built (2026-12-18, to-do `orca-plugin-product`), not yet tried in OrcaSlicer:** `orca-plugin/`, the product of spikes E and E2 under the name bruno (printer agent `bruno-bridge`), reading the slots with the preset's print host and API key, with its own Python tests and the install guide with the owner's live checks; the preset name per slot (`slicer_preset`) is still to come from the bridge (to-do `bridge-orca-preset-per-slot`). **The OrcaSlicer preset per slot built (2026-12-18, to-do `bridge-orca-preset-per-slot`, AP-37):** the spool copy keeps the app's derived `slicer_preset` (migration `0011_spool_copy_slicer_preset.sql`, absent from an app before the field: `null`), and `GET /api/printer` carries it per AMS tray and on `external_spool` for the spool assigned there – `null` for an empty or unassigned position, a type without a preset, a spool whose material is not the one the position reports (above all the external holder, whose assignment no report ends), and while the slot values are not fresh; a name that breaks the app's rule (one line, at most 120 characters) is dropped. **Plug-in 0.3.1 (2026-12-18, follow-ups of `bridge-orca-preset-per-slot`):** rule 1 refuses a named preset whose filament type is not the slot's material and falls through to the filament ID (a check on both sides), nothing is selected once the plug-in is unloaded, and `orca-plugin/fixtures/bridge-mock-snapshot.json` is the mock bridge's answer with `slicer_preset` **The spools' remaining weight in the pre-flight (2026-12-19, to-do `preflight-spool-remaining`):** the slot assignment gives per slot the copy's `quantity_g` of the assigned spool (`spoolRemaining`, by the rules of the preset per slot; 0 g counts as unknown), and every pre-flight passes it – the release, the automatic re-check (which a booking, a weighing or an assignment now triggers) and the start's own through the queue runner; a slot with less left than the job takes gets `low_filament`, a warning and never a blocker. Without a weight in the copy a Bambu spool's own estimate counts, its fill level times the spool weight its tag reports (`nominal_weight_g` per filament position in the snapshot, from `tray_weight`) instead of an assumed 1 kg; an unknown weight gives no warning. The release value counts the warning by its slot, not its grams **Pre-flight choice by weight (to-do `preflight-slot-choice-by-weight`):** where two `same` slots are about equally near in colour, the spools' remaining weight settles it – the one slot with enough for the filament's grams wins when every other is known short (`auto_color`, `decided_by_weight: true` on the entry); both or neither enough, an unknown weight or a nearer-or-equal `similar` slot leave the choice to a person, and a clear colour winner is never changed. **The run-out prompt at a release (2026-12-19, to-do `release-runout-prompt`, bridge and panel):** a release with `acknowledge_runout: false` whose job is expected to empty a spool – its grams plus those of the active job and the queued jobs ahead of it on the same slot, against the copy's weight or the Bambu estimate – is refused with 409 and the forecast (`runout`); with `true` it is released, without the field as before (the app until its prompt ships). Never a blocker, no state, not in `preflight_fingerprint`; the panel shows the prompt as a confirm sheet ("Trotzdem freigeben" / "Release anyway"). |
| 4 – Comfort | Push events, skip objects, extended control, HMS texts, smart plug and energy | **The printer's code on a failed job (2026-12-19, to-do `job-print-error-code`, not yet on the server):** a job that ends `FAILED` keeps the last non-zero `print_error` of its print and the HMS codes active then (migration `0017_job_print_error.sql`), served additively as `print_error` (`code`, `hex`, `message` in the reader's language, `hms`), so its details can say why it failed after the printer cleared the code; `machine.ts` unchanged; the panel's and the app's display of it is open. **AP-44, power off after the print (2026-12-19, the owner's decision):** no automatic off by idle time on the server (`PLUG_AUTO_OFF_MINUTES` stays unset; the Ansible role never writes it); a per-job switch `power_off_after` instead (migration 0016; set with the release or `PUT /api/jobs/{id}/power-off-after` until the job ends): after a COMPLETED job the plug goes off once the nozzle is below 50 °C, at most 15 min after the end, as a normal off – not after FAILED or CANCELLED, not while the queue continues. **AP-44, no off during a firmware update (2026-12-19, to-do `plug-off-during-firmware-update`, not yet on the server):** the bridge reads `upgrade_state` into the state (`update` `{ running, module }`, additive on the snapshot; running while `dis_state` is 2 or `status` is anything but `IDLE`, `*_SUCCESS` or a failure, unsure counts as running) and refuses every off while an update runs – a person's, the emergency stop, the automatic one and the one after a print – with 409 `plug.off_updating` (`switch.off_blocked`, `can_off` false, shown on the panel); out of sight an update last reported as running still blocks for 30 minutes (the printer restarts); an unknown update state leaves the rule as it was; no update is in the recordings yet, the running values are ha-bambulab's. **AP-44, a person's off (2026-12-19, the owner's rule):** a person may always switch the plug off – the locks of the first version became hints (`switch.off_warnings`); only while the printer may be printing is the off an emergency stop (`off_hold` `emergency`: a 10 s hold and `"emergency": true`, else 409 `plug.off_needs_emergency`); the automatic off stays strict. **AP-44 built (2026-12-18, to-do `smart-plug-sem6000`, deployed with v0.6.0 on 2026-12-19):** the smart plug through the MQTT bridge that owns it on the server (owner's decision 2026-12-18: Home Assistant shares the plug, which takes one Bluetooth connection; bruno never connects to it itself) – a client of the local broker (`PLUG_MQTT_URL`, the role sets `mqtt://127.0.0.1:1883`), `GET /api/plug` and `POST /api/plug/switch` (admin, panel; 200 followed, 202 published), the live `plug` message, the safety rule of the first version (an `off` refused under a job or a print, a hot nozzle or bed, and out of sight above 60 W or without a fresh power value; since PR 102 a person's off is never refused – those are hints, and while printing the off needs `"emergency": true`), an optional automatic off (`PLUG_AUTO_OFF_MINUTES`, never set on the server), the energy per print from the plug's counter with the summed power as a cross-check (migration 0015, a midnight reset carried over) on the record and in the job end events with the cost (`PLUG_EUR_PER_KWH`), and a simulated plug with mock hardware; `docs/ARCHITECTURE.md`, "Smart plug", with the owner's practical checks. The panel's and the app's buttons follow in their own pull requests. **AP-43 step 1 built (2026-12-18, to-do `hms-catalogue-ap43`, not yet on the server):** the HMS catalogue (`src/services/hms/`): Bambu Lab's texts may not be committed (it claims copyright, no licence; ha-bambulab's MIT covers only its code), so `npm run hms:fetch` fetches ha-bambulab's `hms_en`/`hms_de` lists from GitHub at a pinned commit and writes `<DATA_DIR>/hms-catalogue.json` (P2S text per code, else the shared one; 6267 HMS and 1663 `print_error` codes, 2.1 MB, about 4.7 MB of heap); the Ansible role fetches at every deploy (`bridge_hms_texts`); our own texts for `0300-400C`, `0500-8051`, `0500-8062`; additive snapshot fields `hms` (`code` `XXXX-XXXX-XXXX-XXXX`, `severity`, `message`) and `print_error_message`, in the language of `Accept-Language`, on the live WebSocket in that of the ticket request (tickets keep it); a code without text has `message` `null` and is shown as the code. Next for AP-43: the texts in the panel, the device page and the app; the HMS actions (resume, retry, ignore) and the history (addition 9). **AP-42 built without the printer (2026-12-18, to-do `extended-control-ap42`):** temperatures (heat only over a clear plate, set back to 0 by the bridge after 30 minutes – the limit survives a restart in a file in `DATA_DIR`, a graceful stop switches the held heaters off; off always passes outside a print), the part cooling fan, the air duct mode (names unconfirmed), one G-code line of an allowlist that neither moves nor heats, loading and unloading an AMS slot – admin only, refused during a print, a filament change and a queue job, nothing sent before this connection's reports carried what the rule reads, confirmed by reports where the printer reports the effect and answered `sent` where it does not, in the mock as well (`docs/ARCHITECTURE.md`, "Extended control"); the steps at the printer in `docs/PRINTER_TESTS.md`. Axis moves and homing came out after the review: they wait for a recording (to-do `extended-control-moves-after-recording`). **Detection tests written (2026-12-18, to-do `spaghetti-and-print-error-detection`):** `docs/DETECTION_TESTS.md` – what the recordings prove about the printer's camera checks in LAN-only mode (all reported on, nothing in `project_file` switches them), the tests for the owner's session at the printer and what each decides, and the self-hosted fallback if the built-in detection fails (Obico's `ml_api` as a separate container, asked by the bridge) **Kiosk display stays dark (v0.6.1, 2026-12-19, PR 105):** the off after the standby limit always worked (the display sleeps on the lost HDMI signal and ignores DDC/CI D6 = 4), but a kiosk restart or a hotplug switched the output back on behind the idle helper; it now re-checks every 15 s while off and switches it off again. **AP-46 next (to-do `ams-drying-ap46`):** a read-only recording of a whole 12 h drying run exists (2026-12-19); step 1 parses the AMS unit's drying fields (`dry_setting`, `dry_time`, `dry_sf_reason`, `humidity_raw`, `temp`) and shows the AMS states on the panel and in the app. **AP-46 step 1, bridge side built (2026-12-19, to-do `ams-drying-ap46`, not yet on the server):** every AMS unit of the snapshot carries `humidity_level` and `drying` (`active`, `filament`, `temperature_c`, `duration_hours`, `remaining_minutes`, `reason_codes`), additive; the simulation dries on request (`POST /api/ams/mock/{ams_id}/drying/start`, mock hardware only); `docs/ARCHITECTURE.md`, "AMS drying and humidity"; the panel's and the app's display and the drying commands (step 2, after a recording of a start and a stop) are open. |
| 5 – Slice | Slicing an STL on the server from the app's slicing view; starting from afar | Not started; decided on 2026-12-15 |

Update this table at the end of every step of section 6.

## 1. Target

Together with [bruno-workshop][app], the bridge reaches a feature level comparable to
[Bambuddy](https://github.com/maziggy/bambuddy) for one Bambu Lab P2S with AMS – cut to what the owner needs, not
a copy of it. Section 3 says what "comparable" means, feature by feature.

Three qualities rank above any single feature:

- **Small enough for one maintainer.** One printer, two at most. Every feature has to earn its upkeep.
- **Safe at the machine.** The plate clearance and the other invariants of section 4.6 hold in every state,
  including restarts and lost connections.
- **Ready to be published.** MIT, no secrets or identifiers in the history, documentation that matches the code,
  a setup a stranger can repeat.

## 2. What binds the backend

### 2.1 Decisions

| Topic | Decision | Source |
| --- | --- | --- |
| Core | Our own lightweight bridge. Bambuddy is neither the engine nor a fork, and none of its code is used (AGPL). It is a reference for behaviour only | Decisions E1 |
| Stack | Node.js LTS (24 or newer), TypeScript strict, Hono, zod, SQLite with migrations, Vitest – the conventions of the app | Decisions E2, scope 3 |
| Reaching the bridge | The admin's browser calls the bridge directly over the VPN (Tailscale Serve, HTTPS with a valid certificate). The bridge reports to the app outbound, with an API token of the app. OrcaSlicer uploads inside the home network. No open ports | Decisions E3 |
| Data ownership | The app owns requests, users, push subscriptions and spools. The bridge owns machine jobs, the plate state, the AMS assignment, the print history, a read-only copy of the spools and the outbox. Only the bridge deducts filament | Decisions E4, scope 6 |
| Licence | MIT. No code from AGPL/GPL projects or from projects without a licence. Private for now | Decisions E5, open source |
| NFC | ACR1552U over PC/SC and nothing else. NTAG215 stickers; the UID identifies the spool, the OpenSpool data is also on the tag; tags are never locked | Decisions E6, scope 4.8 |
| Host | One fanless x86-64 server at the printer, minimal Debian stable, amd64 only. One host, one process setup | Decisions, hardware |
| Operation | Bridge and go2rtc as plain systemd services, no containers. Provisioning with an Ansible playbook in this repository, run on the server itself | Decisions, hardware |
| Camera | go2rtc, unmodified. Passthrough as WebRTC with MSE as the fallback, no transcoding – except a 720p stream for the phone layout that go2rtc re-encodes on the graphics while someone watches it (owner, 2026-12-18) | Scope 4.6 |
| Slicing | Only for the app's slicing view (phase 5): one STL, one filament, one plate, the existing profiles, turning only. OrcaSlicer's command line, unmodified and at the desktop's version, as its own confined process (own user, no network, a temporary folder, limits). The owner's profiles come from the desktop by git. No fork: what the command line of 2.5.4 lacks is worked around in the bridge – `--ensure-on-bed`, the printer's model id – and proposed upstream; the plate type is passed with `--curr-bed-type` (corrected 2026-12-18) | Decisions, 2026-12-15; scope module 8 |
| Touch panel | `cage` with Chromium shows a page the bridge serves over loopback. A token of its own without file upload, G-code or settings. Touch only; `cage` has no on-screen keyboard, so the one text input, the spool form, brings a keyboard inside the page (decided 2026-12-18) | Decisions, scope modules 3 and 6 |
| Smart plug | Voltcraft SEM6000 with an energy meter, owned by an MQTT bridge on the server that Home Assistant shares; bruno reads and switches it through the local MQTT broker and never over Bluetooth (owner, 2026-12-18) | AP-44; `docs/ARCHITECTURE.md`, "Smart plug" |
| Plate clearance | A plate state per printer: `clear`, `occupied`, `unknown`. `unknown` after every start of the bridge. Only a person's deliberate confirmation sets `clear`. Nothing bypasses it | Scope 4.7 |
| Confirmation from afar | The admin may confirm the plate in the app wherever they are; the dialog shows the live camera image. The bridge still refuses a confirmation while it cannot see the printer | Decisions, 2026-12-15 |
| Scale | One printer, two at most. No print-farm features | Decisions |
| Languages | Working language English. Everything the bridge produces for people – API errors, HMS texts, push texts, the panel – in English and German | Decisions |
| Secrets | Printer address, serial number, access code and all tokens come from `.env` only | Scope 9 |
| Firmware | The printer is updated only after the new firmware has been tested with the bridge. The tested firmware is recorded in scope 4.1 | Scope 4.1 |
| Layers | `routes/` → `services/` → hardware adapters and SQLite. Services do not import from Hono. Hardware sits behind interfaces with mocks, switched by `MOCK_HARDWARE=true` | Scope 9 |
| CI | The workflow exists and is switched off while the repository is private. The checks run locally before every push | Decisions |

The protocol rules for MQTT, FTPS, the print start, the AMS and the camera are in [scope section 4][scope]. Read
them before touching anything that talks to the printer.

### 2.2 Hardware

| Device | What is recorded | Not known yet |
| --- | --- | --- |
| Printer | Bambu Lab P2S with an AMS 2 Pro, Wi-Fi only, a USB stick inserted. The AMS 2 Pro has its own power supply, so it can dry while a print runs. Installed on 2026-12-14: printer 01.03.00.00, AMS 05.00.22.22, filament buffer 01.01.16.19 | Recorded as tested in scope 4.1 (spike B, 2026-12-16); the bridge reads and controls the printer with it |
| Server | MINIX Z150-0dB, fanless: Intel N150, 16 GB RAM, 512 GB NVMe; shipped with Windows 11 Pro, now Debian 13. **Connected to the home network over Wi-Fi** (5 GHz, next to the router; the owner's choice, 2026-12-16), the Ethernet port unused. Read on the machine: Wi-Fi Intel CNVi (`iwlwifi`), Bluetooth Intel USB, Ethernet Realtek RTL8125. The firmware setup has a power-loss setting; set to "Power On", the server starts by itself after a power cut, also without screen and keyboard | Details in `docs/HARDWARE.md` of the main repository |
| Touch display | Waveshare 8DP-CAPLCD (confirmed by the owner): 8 inches, 1280 × 800, IPS, 10-point, toughened glass; HDMI for the picture, USB-C for touch and power | Answered 2026-12-17/18 (`docs/HARDWARE.md` of the main repository): landscape, touch 1:1 under `cage`, power from a USB port; dimming and off by the role `kiosk` |
| NFC reader | ACR1552U-M1, USB, PC/SC. The ACS driver treats the M1 as a reader with two slots: the contactless one and a SAM slot. Runs with the Debian packages as they are (spike C, 2026-12-16); after replugging, the two slots can swap their numbers, so the contactless one is picked by its name | Answered: `nfc-pcsc` (B8, AP-30, 2026-12-18) |
| Smart plug | Voltcraft SEM6000 with an energy meter, through the existing MQTT bridge on the server | Answered 2026-12-18: the existing MQTT bridge reaches it; bruno uses that bridge's topics |

### 2.3 Looked up for this plan

Read on 2026-12-14 from public pages, not tried on the hardware.

- **Debian 13 "trixie" is the current stable** (Debian package archive). It carries: kernel 6.12 (7.3 in
  backports), `pcscd` 2.3.3, `libacsccid1` 1.1.12, `pcsc-tools` 1.7.3, `python3-pyscard` 2.2.2, `bluez` 5.82,
  `cage` 0.2.0, `labwc` 0.8.3, `swayidle` 1.8.0, `wlopm` 0.1.0, `ddcutil` 2.2.0, `chromium` (kept current by
  security updates), `ansible-core` 2.19, `ansible-lint`, `gitleaks` 8.16.
- **Debian's `nodejs` is 20.19**, too old for the bridge. Node 24 and 26 are both LTS lines (nodejs.org). Node has
  to come from somewhere else (section 5).
- **go2rtc and Tailscale are not Debian packages.** go2rtc comes as an upstream release binary, Tailscale from
  its own package source.
- **ACR1552U:** the reader list of the ACS driver names the ACR1552U variants, and its release notes add them in
  1.1.11. Debian 13 has 1.1.12 ([acsccid](https://github.com/acshk/acsccid)).
- **`node:sqlite`** is still marked "release candidate" in the Node 26 documentation, not "stable".
- **Display (8DP-CAPLCD)** ([Waveshare wiki](https://www.waveshare.com/wiki/8DP-CAPLCD)): standard HDMI socket; 5 V over
  USB-C, 4 W, at least 750 mA. By the USB specification a USB 2.0 device may draw 500 mA, also on a USB 3 port,
  so a port of the server may not be enough; the wiki names flicker as the sign of too little power and a
  5 V / 1 A supply as the cure. Brightness can be set from Linux over DDC/CI (`ddcutil setvcp 10 <0–100>`). The
  wiki says nothing about touch on a Linux PC, about rotation, or about what the panel does when the signal is
  switched off.
- **Bambuddy's feature list:** its README on that day, the base of section 3.

## 3. Feature target: comparable to Bambuddy, tailored

Bambuddy is the yardstick for what a complete local control for a Bambu printer does. Only its described
behaviour is used; its code is not read for this (licence rule). The comparison has three parts: what the planned
work packages already cover, what was missing and what the owner decided about it, and what is left out on
purpose.

### 3.1 Covered by the planned work packages

| Bambuddy | Here | Package |
| --- | --- | --- |
| Real-time printer status over WebSocket | The same, plus whether the bridge reaches the printer and since when not | AP-11, AP-12, AP-14 |
| Camera: one connection to the printer, fanned out to all viewers | go2rtc, passed through without transcoding; a 720p stream for phones re-encoded on the graphics | AP-15 |
| Stop, pause, resume, light, print speed | The same | AP-24 |
| Temperatures, fans, jogging, homing | The same, and a free G-code line for the admin only | AP-42 |
| Skip objects in a running print | The same | AP-41 |
| HMS errors as readable text | A catalogue in English and German | AP-43 |
| Print queue with a clear-plate confirmation (can be switched off) | The confirmation is mandatory and survives restarts | AP-22 |
| Multi-plate files: plate selection, thumbnails | The same | AP-20 |
| Filament validation and AMS mapping before a start | Pre-flight: printer model, nozzle, plate type, material; a proposed mapping | AP-23 |
| Print options: bed levelling, flow calibration, timelapse | Per job, set while the job is on hold (`PATCH /api/jobs/{id}`) | AP-24 |
| Sending from the slicer (virtual printer) | An OctoPrint-compatible upload endpoint (AP-03: OrcaSlicer then shows no AMS data). Instead of a virtual printer, the filament list follows the AMS through our own OrcaSlicer plug-in that reads the slots from the bridge – spikes E and E2 (step 0.8, 2026-12-17): OrcaSlicer's own AMS sync through our printer agent | AP-03, AP-25 |
| Print log: date, status, duration, filament, cost | A print record per job: duration, result, grams per spool, energy | AP-27 |
| Spool inventory: remaining weight, cost, locations, labels, low stock | Exists in the app's inventory | done in the app |
| AMS slot assignment that is read back; K profile; a lost K profile is selected again | The same | AP-33 |
| Usage from the slicer's estimate, scaled after a cancelled print | The same; only the bridge deducts, exactly once | AP-34 |
| Smart plug: switching, energy per print | Voltcraft SEM6000 through the server's MQTT bridge and broker | AP-44 |
| Notifications: finished, paused, HMS errors | Web Push through the app, in the recipient's language | AP-40 |
| API keys and a browsable API description | Tokens by purpose and an OpenAPI document | AP-10 |
| Scheduled local backups | A backup of the bridge database; the app backs up its own data | AP-13 |
| A view for a kiosk | A touch panel that also acts: plate clearance, pause, running the queue, spool loading | AP-45 |

### 3.2 Additions decided by the owner

Compared with Bambuddy, these were in no work package. The owner decided on 2026-12-14 which to take; the
numbers are kept so that notes and issues can refer to them.

**Taken.** Each one is built with the package it attaches to.

| # | Addition | Attaches to |
| --- | --- | --- |
| 1 | **Electricity cost per print:** energy × a price per kWh, next to the filament cost | AP-44 |
| 2 | USB stick present and door open/closed in the state model; no stick blocks the start in the pre-flight | AP-11, AP-23 |
| 3 | Firmware guard: show the firmware of printer and AMS, warn when it differs from the tested one | AP-11 |
| 4 | Print outcome ("came out well" / "failed") asked together with the plate clearance | AP-22, AP-27 |
| 5 | Load and unload a slot from the app | AP-42 |
| 6 | Airduct mode of the P2S (cooling / heating) | AP-42 |
| 7 | Push events that can be switched on and off per event in the app (list below) | AP-40 |
| 9 | HMS actions (resume, retry, ignore) from the app, and a history of HMS messages | AP-43 |
| 10 | AMS drying: start, stop, state, humidity warning. The owner's AMS 2 Pro has its own power supply and can dry while a print runs | AP-46, phase 4 |
| 19 | **Live progress for the owner of a request.** Not the publishing to Home Assistant or Prometheus that Bambuddy means: a friend sees the live state of their own print in the app – progress, current layer, remaining time and expected end, state. Everything else stays in the admin's printer view | AP-47, with AP-27 |
| 20 | **The plate on the bed:** a field on the start screen of the touch panel, always visible, set by the owner when the plate changes. The pre-flight compares the plate type of a file with it. Not from the comparison with Bambuddy: decided on 2026-12-14 after a look at what the P2S can detect itself | AP-23, AP-45 |
| 21 | **Slicing on the server from the phone:** "Print now" on a request with an STL opens a slicing view – turn the model, pick a spool and one of the owner's process profiles, check the sliced model and its supports, start. Decided on 2026-12-15 | Phase 5: AP-60, AP-61, AP-62 |
| 22 | **Plate confirmation from afar:** the confirmation dialog of the app shows the live camera image. Decided on 2026-12-15 | AP-26, AP-62 |

On 20: the bridge cannot read which plate lies on the bed. The P2S checks the plate itself when a print starts –
its chamber camera reads a marker on the newer plates – and warns on a mismatch, but the protocol references name
no report field for the plate it saw, and owners report plates it does not recognise. So a person sets the plate
at the panel and the printer's check stays a second net. What a mismatch looks like in the reports is recorded in
the spike (`spikes/README.md`, step 10). Where the value lives is choice B16 in section 5. Setting another
plate leaves the plate state as it is: it never confirms a plate, and a plate that was `clear` stays `clear`,
because a plate that was just laid on the bed is empty (the owner, 2026-12-14).

Declined on the same day: a second order for the automatic slot detection of AP-33 (insert first, scan
afterwards). One order stays: scan the spool, then push it in.

On 19: friends never reach the bridge. So the bridge sends a small progress snapshot of the running job to the app
at a modest rate, the app keeps the latest one for the linked request, and the owner of that request reads it
there. The camera, the controls and the AMS stay behind the VPN (choice B15 in section 5).

On 10: Bambuddy's notes name firmware 01.02.00.00 as the first P2S version that can dry during a print. To be
checked in AP-01 together with the firmware of the owner's printer.

On 21 and 22 (the owner, 2026-12-15): until then the scope ruled out any slicing on the bridge. Now the bridge
slices for one case – the owner away with a phone and a model that is not sliced yet. The limits are one STL, one
filament, one plate, the existing profiles and turning only; anything more stays in OrcaSlicer on the desktop.
The result is an ordinary job, so the pre-flight and the plate clearance apply unchanged. "Print now" switches
the printer on at once, so that it boots while the server slices and the AMS state and the camera are there for
the check step; cancelling switches it off again. The desktop runs OrcaSlicer in stealth mode without any cloud,
and its user profiles are kept in a git repository on the server (B17). OrcaSlicer is AGPL-3.0 and is used as a
program only: unmodified, at the desktop's version, a separate process, confined because it reads other people's
files. Details: [DECISIONS.md][decisions], "Slicing on the server", and scope module 8.

**Push events (7).** One switch per event in the app. The owner confirmed this list on 2026-12-14; it is also in AP-40.

| Event | For | On by default |
| --- | --- | --- |
| Print finished – with the request to clear the plate | Admin | Yes |
| Print failed or was cancelled | Admin | Yes |
| Print paused by the printer: filament ran out, filament change, an error | Admin | Yes |
| HMS error | Admin | Yes |
| A queued job cannot start: the pre-flight blocks it, or the plate was not confirmed for a set time | Admin | Yes |
| Print started with a slot that has no spool assigned (its usage cannot be booked) | Admin | Yes |
| Print started | Admin | No |
| First layer finished | Admin | No |
| Bed cooled down – the part can be taken off | Admin | No |
| AMS: humidity above the limit; drying finished | Admin | No |
| The bridge has not reached the printer for a set time | Admin | No |
| Your print has started | Owner of the request | Yes |
| Your print is finished | Owner of the request | Yes |

**Later.** Noted, not planned into a phase yet.

| # | Todo | Attaches to | Size |
| --- | --- | --- | --- |
| 8 | Switching on before a queued print and off after the cool-down; stays inside the rule "never while printing or hot". Switching on when the slicing view opens went into AP-62 on 2026-12-15 | AP-44 | S–M |
| 11 | Statistics: success rate, filament and energy over time, CSV export | AP-27 | M |
| 12 | Printing again from the history; a small library of sliced files | AP-22, AP-27 | M |
| 13 | Files on the printer's stick, timelapse videos included: list, download, delete | AP-21 | M |
| 14 | Diagnostics: connection check, log download, a support bundle with identifiers removed | AP-13 | M |
| 15 | AMS filament backup (automatic refill): show and switch; re-read of the RFID tag | AP-42 | S |
| 16 | Heat soak before a queued print; start at a set time | AP-22 | M |
| 17 | Temperature and humidity history as charts | New | M |
| 18 | Maintenance reminders by print hours | AP-27 | S–M |

### 3.3 Left out on purpose

| Bambuddy | Why not here |
| --- | --- |
| Several printers: dispatch by model, bulk actions, camera wall, staggered starts, batch orders, shortest job first | One printer, two at most (scope 8) |
| Users, groups, permissions, SSO, LDAP, two-factor sign-in in the bridge | The app has the accounts; the bridge only knows tokens by purpose |
| Billing and cost centres | Print-farm feature |
| Bambu Cloud profiles, MakerWorld import, cloud accounts | No Bambu Cloud (scope 8) |
| Slicer pipelines; slicing beyond the slicing view of phase 5 | Scope 8: one STL, one filament, one plate, the existing profiles, turning only; anything more is done in the desktop slicer |
| Remote printing through a relay (proxy mode) | The VPN does this; the bridge is never exposed |
| Telegram, Discord, e-mail, ntfy and other channels | Web Push of the app is the one channel |
| Spoolman sync | The app's inventory owns the spools; no second owner |
| State published over MQTT for Home Assistant, Prometheus metrics | Not asked for: the owner wants the state in the app, not in a third system (2026-12-14) |
| Camera analysis: plate-empty detection, failure detection, external cameras, timelapse editing | Needs decoding or re-encoding, against low power draw; the plate gate is a person's confirmation by rule |
| G-code injection for automatic plate clearing | Contradicts the plate clearance |
| Projects, archive comparison, tags, streaming overlay | Not needed for a workshop with one printer |
| 16 languages | English and German |

### 3.4 What this project adds for the owner's setup

- Third-party spools are identified at a USB NFC reader on the server and carry their data as OpenSpool tags;
  pushing a scanned spool into a slot assigns it by itself.
- Friends' print requests in the app follow the machine jobs.
- A touch panel at the printer that works without internet.
- A Bluetooth plug without a home-automation system in between.

## 4. Structure of the bridge

### 4.1 One process

```text
 HTTP / WebSocket (Hono)                      routes/     validation with zod, tokens, languages
        │
        ▼
 services/   printer state · queue and plate · pre-flight · slots · usage · history · outbox · slicing
        │
        ├──► adapters/printer   MQTT (state, commands), FTPS (upload)      mock: replays recordings
        ├──► adapters/nfc       PC/SC reader                               mock
        ├──► adapters/power     Bluetooth plug                             mock
        ├──► adapters/slicer    OrcaSlicer command line (own process)      mock
        ├──► adapters/app       HTTPS client for bruno-workshop            mock
        └──► db/                SQLite: jobs, plate state, AMS assignment, print records, spool copy, outbox
```

- Routes know HTTP, services know the rules, adapters know one device or one outside system. Services do not
  import from Hono, so they stay usable in tests and outside HTTP.
- The printer state lives in memory only. Everything that must survive a restart is in SQLite.
- Services talk to each other through plain function calls and one in-process event emitter for state changes
  (the WebSocket, the outbox and the queue listen). No message broker.
- go2rtc is a second process; the bridge only knows its address and hands it to the app.

### 4.2 Planned layout

Folders are created when the first file needs them, not in advance.

```text
src/
  index.ts          start: configuration, database, adapters, services, server
  app.ts            builds the Hono app without listening; tests call it directly
  config.ts         .env → checked configuration
  routes/           one file per area: health, printer, jobs, plate, slots, nfc, power, slicer, slicing, panel
  services/         logic, no Hono imports
  adapters/         printer/ (mqtt, ftps, mock), nfc/, power/, slicer/, app/
  db/               connection, migration runner
  lib/              errors, tokens, language, logging, OpenAPI helpers
  shared/           zod schemas (single source for validation, types and OpenAPI), catalogs en + de
  panel/            the touch-panel page
migrations/         numbered .sql files; never changed once released
test/               follows src/; fixtures/ holds recordings and sample files
spikes/             phase 0 scripts; not built, not shipped
deploy/ansible/     playbook and roles for the server
docs/               this plan, later the API notes
```

### 4.3 Conventions taken from the app

So that both repositories read alike (details in the app's `docs/ARCHITECTURE.md`):

- `@hono/zod-openapi`: the zod schemas are the single source for validation, types and `GET /api/openapi.json`.
- Errors: services throw an `AppError` with a code and a function on the message catalog; `app.onError` answers
  `{ "error": { "code", "message", "details"? } }` in the language of `Accept-Language`, otherwise the default.
- Catalogs: `en.ts` is the source, `de.ts` has the same shape through `satisfies`, so a missing key is a type
  error. Texts for people never stand in the code.
- JSON in snake_case; timestamps ISO 8601 UTC as text; SQL only in one layer and always with bound parameters;
  schema changes only as a new migration file.
- Scripts run on Windows and Debian alike: Node scripts in `scripts/`, no shell syntax in `package.json`.
- Source runs directly in Node (type stripping): relative imports carry `.ts`, only erasable syntax.

### 4.4 Access

- Three tokens by purpose, all from `.env`: **admin** (the app in the admin's browser), **panel** (runs the
  queue at the printer – release, hold, move, queue again, delete – the plate and the slots; no file upload, no
  G-code, no settings; owner, 2026-12-18), **slicer** (the upload, and reading the printer and watching the camera for the
  device page in OrcaSlicer's Device tab, which sends the preset's one key; nothing that controls anything). A
  token comes in `Authorization: Bearer` or in `X-API-Key` (OctoPrint style, as OrcaSlicer sends it); with both,
  both must carry the same token.
- Every route needs a token; the scope makes no exception, so the health check needs one too. A test takes every
  route from the OpenAPI document and expects a refusal without a token and with the wrong kind of token – the
  way the app tests its admin routes.
- CORS admits the app's origins only. A WebSocket is not covered by CORS, so its handshake checks `Origin` itself.
- A browser cannot send an `Authorization` header with a WebSocket. It sends a short-lived single-use ticket
  fetched over REST instead (B5, decided in step 1.10).
- The bridge listens on loopback by default, and Tailscale Serve publishes it in the tailnet. The scope also
  lets the home network reach the bridge, over plain HTTP. Proposed: that listener serves the slicer upload
  only, so the admin token never travels unencrypted.

### 4.5 Configuration

Everything comes from `.env`, checked at the start; a missing or malformed value stops the bridge with a message
that names the variable. `.env.example` lists every variable without real values. Planned groups (names are fixed
in AP-10): the printer (address, serial number, access code), `MOCK_HARDWARE`, the listen address, the data
folder, the three tokens, the app's origins, the app's address and API token, the address of go2rtc.

### 4.6 Invariants that need a test each

1. The queue never starts a job unless the plate is `clear`, the printer is ready and the pre-flight passed.
2. After a start of the bridge the plate is `unknown` and the queue is locked.
3. A print the bridge did not start (touchscreen, slicer) occupies the plate as well.
4. A failed print is never repeated automatically.
5. A slicer upload becomes a job and never starts by itself, whatever the slicer asks for.
6. A slot with an original Bambu spool is never overwritten.
7. The plug is never switched off while a print runs or the nozzle is hot.
8. A command counts as done only when a report shows the new state; otherwise it ends in a timeout with a message.
9. The panel token cannot upload, send G-code or change settings; only the admin token sends a G-code line.
10. A usage booking and an event reach the app exactly once, also after an internet outage.

## 5. Open technical choices

This table is the decision log of the backend. When a choice is made, the row gets the result, the date and the
pull request; nothing is deleted.

| # | Choice | Options | Recommendation | Decided in |
| --- | --- | --- | --- | --- |
| B1 | SQLite driver | `node:sqlite` (built in, no native module, marked "release candidate") · `better-sqlite3` (native module) | `node:sqlite` behind one `db/` module, so a change touches one place | **Decided 2026-12-14, step 1.5:** `node:sqlite`, behind `src/db/database.ts` |
| B2 | Migrations | Numbered `.sql` files with a small runner of our own · a library | Our own runner, as close to the app's D1 migrations as possible | **Decided 2026-12-14, step 1.5:** our own runner (`src/db/migrate.ts`) with a checksum per applied file |
| B3 | Logging | A small logger of our own writing JSON lines to stdout · `pino` | Stdout into the systemd journal, which also rotates; start with our own | **Decided 2026-12-14, step 1.6:** our own logger (`src/lib/log.ts`), JSON lines on stdout for the journal |
| B4 | WebSocket on Node | What `@hono/node-server` offers · `@hono/node-ws` · `ws` directly | Check the current Hono first | **Decided 2026-12-17, step 1.10 (PR #30):** `upgradeWebSocket` of `@hono/node-server` 2.x, which now has WebSocket support of its own, with `ws` 8 (MIT, no dependencies, already in the tree through MQTT.js) as its `WebSocketServer`. The handshake runs through the Hono app, so the origin guard, `authenticate` and `allow(...)` apply unchanged and the route stands in the OpenAPI document. `@hono/node-ws` would be one more package for what the adapter now does itself; `ws` alone would bypass Hono's routing and the access middleware |
| B5 | Token on a WebSocket | In `Sec-WebSocket-Protocol` · a short-lived ticket fetched over REST | The ticket: the token stays out of logs and URLs | **Decided 2026-12-17, step 1.10 (PR #30):** the ticket, as recommended: `POST /api/printer/live/ticket` with the token (admin, panel), 256 random bits in the query of the handshake, valid 30 s, once, for its path only, with the kind of the token that fetched it; in memory. The token never leaves the `Authorization` header, and the request log never writes a query. A client that can send headers may use `Authorization: Bearer` on the handshake instead |
| B6 | Where the browser gets the bridge's address and admin token | Typed in once per device · stored in the app and handed to signed-in admins | To be discussed with AP-14; the second is comfortable but puts a bridge token into the app's database | AP-14 |
| B7 | ZIP reader for `.gcode.3mf` | `yauzl` · `@zip.js/zip.js` | Whichever reads single entries without loading the file; try on real files | **Decided 2026-12-17, AP-20 (PR #35):** `yauzl` 3.x (MIT; single dependency `pend`, MIT). Native random-access reads over a file descriptor (`openPromise`, `eachEntry()`, `openReadStreamPromise`) without loading the archive into memory, already tried on real OrcaSlicer uploads in spike A, smaller than browser-oriented `@zip.js/zip.js` |
| B8 | NFC from Node | `nfc-pcsc` (native module, no commit since 2024) · a small Python service with `pyscard` | Open until the spike; decide together with B9 – one Python helper could serve both | AP-30. Spike C on the server (2026-12-16): both work on Debian 13 – `nfc-pcsc` builds with Node 24 – so the spike rules neither out. **Decided 2026-12-18, AP-30 (PR #48):** `nfc-pcsc` 0.8.1 (MIT; `@pokusew/pcsclite` 0.6 ISC, `bindings`, `file-uri-to-path`, `nan` MIT) in the bridge's own process, as an optional dependency loaded only when the adapter starts, with its automatic processing off – no second process and no Python; B9 decides the plug on its own |
| B9 | Bluetooth LE to the plug | Our own client over BlueZ's D-Bus interface · `sem6000` (Python) as a helper service | Open until the spike | AP-44 |
| B10 | Node on the server | The NodeSource package source, pinned to an LTS line · the official archive with a pinned checksum | The package source: security updates arrive with `unattended-upgrades` | **Decided 2026-12-17, step 1.11 (PR #31):** NodeSource's package source for the line `node_24.x`, its signing key kept in the repository (fingerprint in `deploy/ansible/roles/node/defaults/main.yml`), `nodejs` pinned to it over Debian's Node 20, and an origin pattern so that `unattended-upgrades` installs new 24.x releases. Reason: patch and security releases arrive without anyone updating a checksum; the line never changes by itself. The role `node` removes the hand-installed archive in `/opt/node` |
| B11 | How the bridge gets onto the server and is updated | A checkout of a tag, built by the playbook · a release archive built by CI | The checkout while CI is off; the archive once the repository is public | **Decided 2026-12-17, step 1.11 (PR #31):** built by the playbook on the server, credential-free: the repository comes to the server as a git bundle (the server has no GitHub credentials and gets none), the role `bridge` exports the commit of `bridge_version` (default the checkout's `HEAD`) with `git archive` into `/opt/bruno-bridge/releases/<commit>/`, runs `npm ci`, the build and `npm prune --omit=dev` there as an unprivileged build account (TypeScript is a development dependency, so `npm ci --omit=dev` alone cannot build), hands the folder to root and links it as `current`. A commit already built is only linked again, which makes going back quick. Reason: no CI while the repository is private, and the playbook and the bridge come from the same commit. Revisit with the release archive by CI once the repository is public |
| B12 | The panel page | Plain TypeScript and CSS without a framework · a small framework | Without a framework as long as it stays one screen | **Decided 2026-12-17, AP-45 (`touch-panel-layout`):** plain ES modules (`public/panel/panel.js`, pure `logic.js` + `logic.d.ts`) and CSS without a framework or build step, matching `/device`, served from a fixed allowlist in `src/routes/panel.ts` and reusing the single vendored JetBrains Mono woff2 |
| B13 | Where the price per kWh lives, and whether a print record keeps the price it was computed with | `.env` · a setting in the app | Keep the price with every record, so a later change does not rewrite history | AP-44 |
| B14 | Contract of the bridge → app channel | The app's existing admin API with an admin token (the spool list and `adjust` exist) · new endpoints for events and usage | New endpoints with an idempotency key; today's `adjust` cannot refuse a repeated booking | AP-27, AP-34. **In part 2026-12-18 (to-do `bridge-app-access`):** the spools go over the app's existing inventory API with an admin API token (`GET …/items?type=filament`, `POST …/items`, `GET …/items/{id}`, and since app v1.8.1 `PATCH …/items/{id}/spool-fields` for a link instead of a PATCH of the whole item), through the bridge's client `src/adapters/app/client.ts`; events and usage stay open for AP-27 and AP-34, which add their calls to the same client |
| B15 | How the owner of a request gets live progress (addition 19) | The bridge posts a snapshot to the app every few seconds while a job runs and the app serves the latest one · a relay of the bridge's WebSocket through the app | The snapshot: it needs no open connection on Cloudflare and a lost one costs nothing. Rate and fields are fixed with the contract of B14 | AP-47 |
| B16 | Where the plate on the bed lives (addition 20), and its values | A column of the `plate` row, in a new migration · a general settings table | The column: it is a fact about the plate like its state, written by the panel's token, and it survives a start of the bridge. Empty until set. The values are the plate types the slicer writes into a file, so they are fixed with the parser | **Decided 2026-12-17, AP-20 (PR #35) & AP-22:** canonical `bed_type` identifiers in `src/shared/plate.ts`, stored in `plate.plate_type` (`migrations/0002_queue_metadata.sql` with CHECK constraint), writable via `PUT /api/plate/type` by both `admin` and `panel` tokens (`plate-type-in-app`), surviving restarts and never touching `plate.state`; exposed in `GET /api/plate` and `GET /api/printer` |
| B17 | How the owner's OrcaSlicer profiles reach the server (addition 21) | A git repository on the server that the desktop pushes to · copying by hand | Git: a version history without a cloud, and the server's backup covers it | **Decided 2026-12-15 by the owner:** a git repository on the server |
| B18 | User profiles that inherit from system presets (`inherits`) | OrcaSlicer's command line resolves them itself · the bridge flattens the chain from the system profiles of the same OrcaSlicer version | – | **Answered by spike D in WSL, 2026-12-15:** the command line resolves them itself, so the bridge flattens nothing. The system profiles have to be in the data folder (`system/`), and a user preset must lie in `user/default/{machine,process,filament}` with a `version` field (and a filament preset with `filament_id`). To confirm with the owner's real presets on the server |
| B19 | The preview for the check step | The thumbnails in the file · the outer walls and the supports taken from the G-code, thinned out and drawn in the app · an image rendered on the server | From the G-code | **Answered by spike D in WSL, 2026-12-15:** the G-code marks every section (`; FEATURE: Outer wall`, `Support`, `Support interface`), so walls and supports can be taken from it. The thumbnails need a virtual display (Xvfb and Mesa, 16 MB) and show the model without its supports – fit for the printer's screen and the job list, not for the check step. Whether to make them: AP-60 |
| B20 | How OrcaSlicer is confined | A transient systemd unit per slicing (own user, `PrivateNetwork`, `ProtectSystem`, limits on memory, CPU and time) · a long-running service of its own | The unit per slicing: nothing of OrcaSlicer runs between two slicings | AP-60 |

## 6. Order of work

The phases and their acceptance criteria are those of [scope section 7][scope]. Inside a phase the work is cut
into steps; **one step is one branch and one pull request**. A step is done when its checks pass, the
documentation says what is true now, and the status table above is current.

### Step 0 – housekeeping

Small corrections of statements that are no longer true: `CLAUDE.md` still says that `inventory-app` "is being
merged"; the description in `package.json` and a comment in `scripts/clean.mjs` still name the Raspberry Pi.

### Phase 0 – Clarify (no production code)

Spike scripts live in `spikes/` and are never imported by `src/`.

| Step | Package | What | Runs on | Needs |
| --- | --- | --- | --- | --- |
| 0.1 | AP-13, pulled forward | Debian 13 on the server: installer, SSH, firmware; what is in the machine written down (section 8) | Server | The owner at the server |
| 0.2 | AP-03 | A test endpoint that answers `GET /api/version` and stores what `POST /api/files/local` receives; a copy of the P2S profile in OrcaSlicer with `bbl_use_printhost` and `use_3mf` | Development machine | OrcaSlicer |
| 0.3 | AP-01 | Printer spike: record `report` messages (one JSON line per message with its time), `pushall`, FTPS upload, `project_file` with the AMS and with the external spool, `ams_filament_setting`, `extrusion_cali_sel`; the camera through go2rtc | Development machine or server | Printer in LAN-only and developer mode, a stick, the owner at the printer |
| 0.4 | AP-02 | NFC spike: `pcscd`, `libacsccid1`, `pcsc_scan`; read a UID; write OpenSpool data and read it back with a phone; does `nfc-pcsc` build with the server's Node; unplug and replug | Server | 0.1, reader, tags, a phone |
| 0.5 | AP-45, its open points only | Display: power from a USB port, orientation, touch under `cage`, brightness over DDC/CI, blanking | Server | 0.1, the display |
| 0.6 | AP-01 to AP-03 | Findings written back into scope section 4 (tested firmware, deviations); B8 decided; recordings cleaned and stored as fixtures | – | – |
| 0.7 | AP-05 | OrcaSlicer's command line without a display: an STL with the owner's profiles and tree supports; turning compared with the GUI; whether profiles with `inherits` work (B18); what the output offers for a preview (B19); the time on the N150; the output uploaded and started with the scripts of 0.3 | WSL with Debian 13 (WSLg off) first, then the server | The owner's profiles; 0.1 and 0.3 for the second half |
| 0.8 | AP-03, addition | Spike E: an OrcaSlicer Python plug-in sets the filament list of the bridge printer preset from the AMS slots that `GET /api/printer` reports, live; a slots server stands in for the bridge until phase 1 | Development machine (OrcaSlicer), server (slots server) | OrcaSlicer 2.5.4; the printer, or a fixture |

Notes:

- **0.1 is pulled forward** from phase 1 because AP-02 needs Debian on the server. Only the base moves; the rest
  of AP-13 stays in phase 1.
- **0.3 uses the libraries planned for the bridge** (`mqtt`, `basic-ftp`) in throw-away Node scripts, with
  `mosquitto_sub` as the cross-check. The spike then also answers whether these libraries cope with the P2S (TLS
  session reuse, no SNI, JSON without whitespace).
- **Recordings are cleaned before they enter the repository.** Reports and topics carry the serial number and
  can carry addresses and names of the network. A script replaces them with fixed placeholders; the raw files
  stay outside the repository. The same check applies to sample `.gcode.3mf` files, which carry profile names.
- **0.5 is cheap once Debian runs** and settles the unknowns about the display before the panel is designed.
- **0.7 holds up nothing before phase 5** (the owner, 2026-12-15). Its first half needs no hardware: WSL with
  Debian 13 shows whether the command line runs without a display – WSLg has to be off, or its display would hide
  the problem. The time is measured on the server, because the development machine is much faster than the N150.
- **0.7, first half: done in WSL on 2026-12-15** (`spikes/slicer/`, findings in `spikes/README.md`, spike D). The
  command line of OrcaSlicer 2.5.4 slices without a display and without network; it needs about 730 MB of desktop
  libraries plus 640 MB for itself. B18 and B19 are answered. Three things AP-60 has to do: hand OrcaSlicer a
  3MF that carries the plate type (no option or preset sets it), pass `--ensure-on-bed` with every turn (without
  it a turn silently cuts off what goes below the bed), and supply the printer's model id, which 2.5.4 leaves
  empty. *Corrected:* the plate type is an option after all, `--curr-bed-type "Textured PEI Plate"`, so no 3MF is
  needed for it (spike D, `spikes/README.md`); two things remain. Open: the time on the N150, the owner's real presets, a start on the printer.
- **0.7, second half, in part on 2026-12-16:** `setup.sh` on the server (packages 565 MB, OrcaSlicer 642 MB); the
  test models on the N150 in 0.6 to 13 s with at most 0.76 GB (`spikes/README.md`). Open: the owner's presets
  and real models, and a start on the printer after 0.3.
- **0.8 prepared on 2026-12-17** (`spikes/orca-plugin/`, spike E in `spikes/README.md`): the owner's wish that
  the filament list in OrcaSlicer follows the AMS without Bambu's network plug-in. OrcaSlicer 2.5.4's plug-in API
  selects a filament preset per slot (`orca.host.preset.filament.begin_update`) but cannot add or remove slots or
  set a slot's colour; the plug-in maps by the spool's filament id and reports what it cannot do. It needs two
  optional fields per tray in the snapshot (`filament_id`, later `slicer_preset`) and a token kind the slicer
  may use for `GET /api/printer`. Same day, spike E2 in the same plug-in: a printer agent
  (`orca.printer_agent.PrinterAgentBase`) feeds OrcaSlicer's own device model, so its native AMS sync sets the
  number of slots and their colours on click; the script capability then upgrades OrcaSlicer's picks to the
  user's presets. Open: the live test with the owner.
- **0.1, 0.2 and 0.4 done on 2026-12-16.** The server runs Debian 13 with kernel 6.12 and the roles `base` and
  `nfc`, on Wi-Fi; what is in it is in `docs/HARDWARE.md` of the main repository. OrcaSlicer 2.5.4 uploads to the
  test endpoint (spike A): one upload carries one plate, named in the form field `plateindex`. The NFC reader
  works with both libraries (spike C); after replugging, its two slots can swap their numbers, so the bridge
  picks the contactless slot by its name.

**The scripts exist** (2026-12-14, `spikes/`, with `spikes/README.md` as the lab notebook). They were tried
against a fake MQTT broker and a fake FTPS server, never against the printer or the reader. A print start needs
`--plate-clear` as well as `--yes`.

Writing them turned up points where what other people captured on a P2S differs from scope section 4. None is
settled before AP-01; they are listed under "To verify" in `spikes/README.md` with their sources:

- A P2S on firmware 01.03 was seen sending full reports about once a second, not partial ones.
- `project_file` carries more than the scope lists: `ams_mapping2`, bed levelling and flow calibration as three
  states (off, on, auto), and the `md5` of the plate. The `ams_mapping` that worked has one entry per filament,
  not the five-element form of the protocol reference.
- `extrusion_cali_sel` addresses the external spool as `tray_id` 255, where `ams_filament_setting` uses 254. The
  list of K profiles (`extrusion_cali_get`) is not in the protocol reference at all.
- In P2S reports the external spool appears as `vir_slot`, not `vt_tray`.
- The ACR1552U-M1 appears as two PC/SC readers; both variants of the NFC script pick the contactless one.
- `mosquitto_sub` checks the certificate chain, so the cross-check needs the printer's CA file.

### Phase 1 – Read

| Step | Package | What | Hardware |
| --- | --- | --- | --- |
| 1.1 | AP-10 | Configuration from `.env`, `.env.example`, `MOCK_HARDWARE`, a start that fails with a clear message | – |
| 1.2 | AP-10 | Errors and the two message catalogs; the language of a request | – |
| 1.3 | AP-10 | `GET /api/openapi.json` from the zod schemas | – |
| 1.4 | AP-10 | Tokens by purpose, CORS, the refusal test over all routes of the OpenAPI document | – |
| 1.5 | AP-10 | SQLite, the migration runner, the data folder (B1, B2) | – |
| 1.6 | AP-10 | Logging, a clean shutdown, one command that runs all checks | – |
| 1.7 | AP-11 | The typed state model and the merge of partial reports, as pure functions tested against the recordings; with the USB stick, the door and the firmware versions (additions 2 and 3) | Recordings of 0.3 |
| 1.8 | AP-11 | The MQTT adapter: connect, `pushall`, reconnect with a growing delay, "reachable since / unreachable since" | Printer, to confirm |
| 1.9 | AP-11 | The mock printer that replays recordings | – |
| 1.10 | AP-12 | Snapshot over REST, changes over WebSocket, throttled (B4, B5) | – |
| 1.11 | AP-13 | Ansible roles for Node, the bridge service, Tailscale Serve, backup and logs; `docs/SETUP.md` in the main repository | Server |
| 1.12 | AP-15 | go2rtc: role, configuration, the stream address for the app | Server, printer |

AP-14, the printer view, is work in the app and follows the API of 1.10.

Steps 1.1 to 1.6 depend on no spike result. The owner agreed on 2026-12-14 that they are built while the spikes
wait for time at the printer, although the scope puts phase 1 after phase 0. From 1.7 on the recordings are
needed.

### Phase 2 – Print

In this order: **AP-20** parser (on the files of 0.2) → **AP-22** queue and plate state as a pure state machine
with a test for every transition → **AP-23** pre-flight and mapping → **AP-21** FTPS upload → **AP-24** print
start and basic control → **AP-25** slicer upload → **AP-27** print records, the outbox to the app (B14) and the progress snapshots for
the owner of a request (AP-47, B15) → **AP-45** touch panel. The status parts of the panel can come as soon as 1.10 exists. AP-20, AP-22 and AP-23 need
no hardware; AP-21 and AP-24 are confirmed at the printer. The plate confirmation of AP-22 also asks how the
print came out (addition 4), and the pre-flight of AP-23 refuses a start without a stick (addition 2) and
compares the plate type of the file with the plate set on the panel (addition 20).

### Phase 3 – Filament

**AP-30** NFC adapter and mock (B8) → **AP-31** OpenSpool read and write → **AP-33** slot assignment, K profile,
automatic slot detection → **AP-34** usage per spool. AP-32, AP-35 and AP-36 are work in the app; AP-33 needs
the spool fields of AP-32. The phase can run alongside phase 2; only AP-34 needs its jobs.

### Phase 4 – Comfort

**AP-43** HMS catalogue (data only, can come any time after 1.7), then the HMS actions and the history
(addition 9) → **AP-41** skip objects → **AP-42** extended control, with loading and unloading a slot and the
airduct mode (additions 5 and 6) → **AP-46** AMS drying → **AP-44** smart plug →
**AP-40** push events with a switch per event (addition 7).

AP-44 in steps: a spike (does the server's Bluetooth reach the plug, sign-in, one reading; B9) → switching with
the refusal while printing or hot → live power → energy per print in the print record → electricity cost per
print (addition 1, B13). The spike needs only the server and the plug, so it can be done early if that helps a
decision.

### Phase 5 – Slice

Decided by the owner on 2026-12-15 (section 3.2, additions 21 and 22). **AP-60** slicing in the bridge: the
Ansible role for OrcaSlicer, the profiles by git (B17, B18), the confined run (B20), the API for profiles,
slicing, progress and result, the preview data (B19) → **AP-61** the slicing view in the app → **AP-62** starting
from afar: the printer switched on at "Print now" and off on cancel, the plate confirmed with the camera image.

It builds on the printer state and the live API (AP-11, AP-12), the camera (AP-15), the parser, upload, queue,
pre-flight and start (AP-20 to AP-24), the spools in the slots (AP-33) and the plug (AP-44). Step 0.7 decides
whether it is built this way; its first half, in WSL, says yes, with the workarounds above. Laying the
model on a tapped face needs no geometry of our own: `--ground-face-point` does it with the point the app sends. The camera image in the confirmation dialog also belongs to AP-26 (addition 22),
so it comes with phase 2.

### After phase 4

The todos under "Later" in section 3.2, in an order the owner sets then – before, alongside or after phase 5.

## 7. Working in this repository

### Branches, commits, pull requests

Until 2026-12-14 this repository was committed to directly on `main`. Since then, agreed with the owner:

- One branch per step: `feat/…`, `fix/…`, `docs/…`, `chore/…`, `spike/…`. `main` always passes the checks.
- [Conventional Commits](https://www.conventionalcommits.org), as the history already does (`docs:`, `chore:`,
  `chore(deps):`). The body says why; a footer names the work package:
  `Refs CaptainUnbrauchbar/bruno#7`.
- One pull request per step, small enough to read in one sitting. Its description lists the checks that were run,
  because CI does not run while the repository is private.
- The agents push, open the pull requests and, once reviewed and the checks pass, merge them with the owner's
  go-ahead for that block of work. GitHub offers no branch protection for a private repository on this account, so
  this is a convention until the repository is public; then `main` gets the same protection as the app.
- Releases are tags `v0.x.y` with GitHub release notes (section "Versions and releases"); there is no
  `CHANGELOG.md`.
- Before finishing a change: `npm run format:check`, `npm run typecheck`, `npm run test`, `npm run build`.
- After a merge the main repository moves its submodule pointer and runs its two check scripts.

### Versions and releases

- Semantic versioning below 1.0: the minor number follows the phase (`v0.3.0`, the first tag on 2026-12-18:
  phase 3 has begun); fixes and documentation are patches. Small steps; `1.0.0` only on the owner's word.
- Annotated tags `vX.Y.Z`, each with a GitHub release whose notes list the changes. The main repository is tagged
  the same way and pins this repository at a released tag.

### Documentation that stays true

- `README.md`: what the bridge does today and how to run it. `docs/ARCHITECTURE.md`: architecture and conventions; `CLAUDE.md`: the rules for agents.
  This plan: order and status. The OpenAPI document is the contract with the app; a change of the API updates
  the notes for the app in the same pull request.
- A decision about the inside of the backend goes into section 5. A decision that concerns the app or the
  hardware goes into `docs/DECISIONS.md` of the main repository.
- A finding at the hardware that contradicts the scope is written back into scope section 4.

### Never in the repository

`.env`, the `data/` folder, raw recordings, serial numbers, access codes, addresses and names of the home network
or the tailnet, personal names, local paths.

### Before the repository becomes public

- [ ] The history scanned for secrets and identifiers (`gitleaks`); fixtures and recordings read once more
- [ ] `CONTRIBUTING.md`, `SECURITY.md`, templates for issues and pull requests
- [ ] `THIRD_PARTY_NOTICES.md` complete for code and data taken from MIT or Apache-2.0 projects (begun on
      2026-12-18 with ha-bambulab's printer commands for AP-42; anything from BambuLab-P2S-Automation or OpenSpoolMan;
      the HMS texts are not in the repository, the fetch script names their source, see `docs/ARCHITECTURE.md`, "HMS
      texts")
- [ ] A note that the project is not affiliated with Bambu Lab
- [ ] CI switched on again (`gh workflow enable ci.yml`), secret scanning with push protection, code scanning,
      protection for `main`
- [ ] `README.md` checked by setting up from it on a clean machine with `MOCK_HARDWARE=true`

## 8. The server: operating system and drivers

### Where it lives

| Layer | Content | Home | Why there |
| --- | --- | --- | --- |
| Guide | `docs/SETUP.md`: firmware setup of the server, installing Debian, printer settings, router, VPN | Main repository | AP-13 asks for it there; it concerns every part |
| Hardware record | `docs/HARDWARE.md`: what is in the server (`lspci -nnk`, `lsusb`), which package each device needs, the findings on display, reader and plug | Main repository (new file, agreed on 2026-12-14) | Hardware facts are shared; today they are spread over the decisions and scope 4.10 |
| Installer answers | `server/preseed.cfg` with a README: answers the impersonal questions of the Debian installer – language, mirror, firmware, package set. Disks, accounts and passwords stay with the person at the keyboard | Main repository (new folder, agreed on 2026-12-14) | It is needed before anything can be cloned onto the server; it is configuration, not runtime code |
| Drivers and services | `deploy/ansible/`: one role each for the base system, NFC, Bluetooth, Node, the bridge, go2rtc, Tailscale, the kiosk, backup | This repository | Decided; the packages follow what the code needs, and whoever takes the bridge gets its installation with it |

The hand-over between the two: the installer leaves a Debian that is reachable over SSH and has `git` and
`ansible-core`. Everything after that is `ansible-playbook` on the server itself, from a checkout of this repository.

### Devices and what Debian 13 brings for them

| Device | Debian 13 | State |
| --- | --- | --- |
| Intel N150: processor, graphics | Kernel 6.12; `intel-microcode`, `firmware-intel-graphics`. The installer picks firmware by itself since Debian 12 | Works with kernel 6.12 (2026-12-16); no backports kernel needed |
| Ethernet 2.5 GbE | In the kernel (`r8169`); `firmware-realtek` | Seen on 2026-12-16: Realtek RTL8125 (`10ec:8125`), driver `r8169`; not used, the server runs on Wi-Fi |
| Wi-Fi 6 and Bluetooth 5.2 | `firmware-iwlwifi`, which also has the Bluetooth firmware of Intel chips | Seen on 2026-12-16: Wi-Fi Intel CNVi (`8086:54f0`, `iwlwifi`), the server's network connection; Bluetooth Intel USB (`8087:0026`), controller `hci0` present – needed for the plug |
| ACR1552U-M1 | `pcscd`, `libacsccid1` 1.1.12, `pcsc-tools`; a polkit rule, because Debian admits local sessions only | Works (spike C, 2026-12-16): `ifd-acsccid.bundle`, two readers (PICC and SAM), no kernel NFC module in the way; the bridge's NFC service on it since 2026-12-18 |
| Touch display | HDMI as a normal monitor; touch as a USB input device (`hid-multitouch`); `ddcutil` with the `i2c-dev` module for brightness | Works (step 0.5, 2026-12-17): touch 1:1 under `cage`, powered from a USB port of the server |
| Smart plug | `bluez` 5.82 | The spike of AP-44 |
| Kiosk | `cage` 0.2.0, `chromium`, `wlr-randr`, `ddcutil` | Role `kiosk` (AP-45); dimming and switching off by its own idle daemon, so `labwc`, `swayidle` and `wlopm` are not needed |
| Node | Not from Debian (20.19 is too old) | B10: NodeSource's package source for Node 24, role `node` (step 1.11), which also removes the archive installed by hand for the spikes in `/opt/node` |
| go2rtc, Tailscale | Not from Debian: release binary with a pinned checksum; Tailscale's package source | go2rtc 1.10.0 by the role `go2rtc` (step 1.12); Tailscale installed by hand (main repository, `docs/SETUP.md`, section 8), Serve by the role `tailscale_serve` (step 1.11) |

### Prepared before the hardware was touched (2026-12-14)

1. In the main repository: drafts of `docs/SETUP.md` and `docs/HARDWARE.md`, and the installer answers in
   `server/`. Every step in them was marked as not tried; the steps done on 2026-12-16 are marked as tried.
2. Here: the roles `base` and `nfc` in `deploy/ansible/` – enough for step 0.4. They pass
   `ansible-playbook --syntax-check`, `yamllint` and `ansible-lint`. On 2026-12-16 they ran on the server: check
   mode and the real run without failures, a second run with `changed=0`.
3. The commands that record the hardware on first boot are in `docs/HARDWARE.md`, with what to remove before
   anything is pasted into a repository.

Found while writing them, to be checked on the machine: the server's USB-C port is for data only, and by the USB
specification the display is owed 500 mA on a USB port, less than the 750 mA it needs – plan for its own
5 V / 1 A supply.

## 9. Open questions for the owner

1. **Server base in phase 0** (step 0.1), and the display check in step 0.5: agreed?

Answered on 2026-12-14: the display is the 8DP-CAPLCD, the reader an ACR1552U-M1, the plug stands within a metre
of the server, the server is on a network cable (changed on 2026-12-16: the server runs on Wi-Fi, the owner's
choice), and the firmware versions are in section 2.2; the AMS is an
AMS 2 Pro with its own power supply; which additions are taken and which come later, and the list of push events
(section 3.2); steps 1.1 to 1.6 may start before the spikes; `server/` and `docs/HARDWARE.md` belong in the main
repository; one pull request per step, opened without merging; the plate on the bed is set on the touch panel
(addition 20), and the slot detection keeps its one order; after another plate was set, a plate that was
`clear` does not have to be confirmed again.

[main]: https://github.com/CaptainUnbrauchbar/bruno
[scope]: https://github.com/CaptainUnbrauchbar/bruno/blob/main/docs/PROJECT_SCOPE.md
[decisions]: https://github.com/CaptainUnbrauchbar/bruno/blob/main/docs/DECISIONS.md
[architecture]: https://github.com/CaptainUnbrauchbar/bruno/blob/main/docs/ARCHITECTURE.md
[opensource]: https://github.com/CaptainUnbrauchbar/bruno/blob/main/docs/OPEN_SOURCE.md
[issues]: https://github.com/CaptainUnbrauchbar/bruno/issues
[app]: https://github.com/CaptainUnbrauchbar/bruno-workshop

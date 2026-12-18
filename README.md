# bruno-bridge (printer bridge)

Local bridge between the web app and a Bambu Lab P2S with AMS. It runs in the home network on a small fanless
x86-64 server that stands at the printer, with the NFC reader, Bluetooth and a touch display attached. It talks
MQTT and FTPS to the printer, reads the NFC tags on the filament spools and offers the apps a REST and WebSocket
API – without Bambu Cloud and without the Bambu phone app.

> **Status (2026-12-18):** `v0.3.0` runs on the server – printer state and control, the machine queue with plate
> clearance, the queue runner, the upload from OrcaSlicer, the touch panel and its kiosk, the NFC service and the
> access to the app's spools; no print has gone through the queue yet. Versions: tags `v0.x.y` with GitHub releases,
> the minor number following the phase. The CI workflow is switched off while the repo is private. The features are planned as work packages in
> the main project [bruno](https://github.com/CaptainUnbrauchbar/bruno). The
> [project scope](https://github.com/CaptainUnbrauchbar/bruno/blob/main/docs/PROJECT_SCOPE.md), the
> decisions and the target architecture are in its `docs/` folder. The order of work for this repository is in
> [docs/DEVELOPMENT_PLAN.md](docs/DEVELOPMENT_PLAN.md).

## Where it fits

This repository is the backend of **bruno** and is included there as a Git submodule. The user interface
is a separate app: [bruno-workshop](https://github.com/CaptainUnbrauchbar/bruno-workshop) – print requests,
the inventory with the filament spools (which was a separate app, `inventory-app`, until it was merged in) and
the printer view with the bridge's queue.

## What belongs here

- Connection to the printer (MQTT, FTPS), state model, control commands
- Machine queue with plate clearance, parsing of `.gcode.3mf`, AMS mapping
- NFC reader, tag → spool mapping, writing filament data to the AMS
- Bluetooth smart plug (Voltcraft SEM6000): switching the printer, energy per print
- Upload endpoint for OrcaSlicer, configuration of the camera proxy (go2rtc)
- A small touch-panel page for the display at the printer
- Installation and operation on the server (Ansible playbook)

Not here: user interfaces, spool master data and print requests from friends.

## Run locally

Requires Node.js 24 or newer.

```bash
npm install
npm run env:init   # creates .env: mock hardware, three random tokens
npm run dev        # http://127.0.0.1:8787
```

Every request needs one of the tokens from `.env`:

```bash
curl -H "Authorization: Bearer <ADMIN_TOKEN>" http://127.0.0.1:8787/api/health
curl -H "X-API-Key: <SLICER_TOKEN>" http://127.0.0.1:8787/api/printer
```

`GET /api/openapi.json` describes the API.

| Command | |
| --- | --- |
| `npm run env:init` | Create `.env` from `.env.example` with random tokens (never overwrites one) |
| `npm run hms:fetch` | Fetch the texts of the printer's HMS and error codes into `data/hms-catalogue.json` (`--out` elsewhere); without them the bridge shows the codes alone |
| `npm run dev` | Run from source with reload on change |
| `npm run typecheck` | TypeScript for source and tests |
| `npm run test` | Unit tests (Vitest) |
| `npm run format` / `format:check` | Apply or check Prettier |
| `npm run build` / `npm start` | Compile to `dist/` and run the compiled server |
| `npm run check` | Format check, types, tests and build in one go |

All settings come from `.env`; `.env.example` explains each one. The bridge checks them at the start and names
what is missing or malformed. It listens on loopback only by default.

There are three kinds of token: `admin` (the app, everything), `panel` (the touch panel: runs the queue, the plate and
the slots at the printer; no file upload, no G-code, no settings) and `slicer` (OrcaSlicer: the upload, and reading the printer and watching the camera for the status
page in its Device tab). A token goes in `Authorization: Bearer <token>` or in `X-API-Key: <token>`. A browser is
only served when the page comes from one of the origins in `APP_ORIGINS`.

`GET /device` is a read-only page with the camera and the print status for OrcaSlicer's Device tab: enter its
address as "Device UI" of the bridge's printer preset, whose API key is the slicer token; `?theme=dark` or
`?theme=light` after the address sets the page's colours to match OrcaSlicer's theme (otherwise it follows Windows).
It needs no token itself; OrcaSlicer adds the key to its requests.

The NFC reader for spool tags: `GET /api/nfc` shows the reader and the tag on it, `POST /api/nfc/write` writes
OpenSpool data onto a tag, and the live WebSocket sends `nfc` events (admin and panel). With mock hardware a mock
reader stands in; `POST /api/nfc/mock/tag` (admin) puts a tag on it, for example
`{"openspool":{"type":"PLA","color_hex":"FFAA00","brand":"Generic","min_temp":190,"max_temp":220}}` or
`{"chip":"mifare_classic_1k"}`. Details in `docs/ARCHITECTURE.md`, "NFC reader".

A scanned spool goes into the slot it is pushed into: the scan of a tag a spool has opens a window of 60 s
(`GET /api/spool-load`, `spool_load` events on the live WebSocket); once the AMS reports the insertion and has read
the slot, the bridge writes the slot and selects its K profile, or assigns an original Bambu spool by its spool ID.
Only a tag a person places is a scan: one that lies on the reader when the bridge starts or the reader is plugged in
again opens nothing by itself, nor does one the reader lost for a moment, that was lifted for less than 10 s or that
lay under the scanned one (`POST /api/spool-load` opens its window on purpose). The bridge never writes values it is
not sure of: when another tag shows on the reader while a window waits – a spool picked up again within seconds, a
tag that rests there, a card that cannot be read – the window ends (`cancelled`, `other_tag`) and nothing is written;
take everything off the reader for 10 s and scan again. Leave nothing lying on the reader.
With mock hardware `POST /api/slots/mock/0/3/insert` (admin, body `{}`) pushes a spool into the simulated AMS after
`POST /api/nfc/mock/tag` with `{"uid":"04A1B2C3D4E5F6"}` (later than 5 s after the start: before that the tag counts
as one that lay on the reader; and the same tag again only 10 s after `DELETE /api/nfc/mock/tag` took it off).
Details in `docs/ARCHITECTURE.md`, "Load window after a scan".

The printer's smart plug (a Voltcraft SEM6000): an MQTT bridge on the server owns it (Home Assistant shares it, and
the plug takes one Bluetooth connection at a time), so the bridge never connects to the plug itself. It reads the
plug's state, power and energy counter through the server's MQTT broker and switches it by publishing `ON` or `OFF`.
`PLUG_MQTT_URL` names the broker (the server's role sets `mqtt://127.0.0.1:1883`; not set: no plug);
`PLUG_TOPIC_PREFIX` (default `sem6000/printer`) and `PLUG_BRIDGE_STATUS_TOPIC` (default `sem6000/bridge/status`)
its topics, `PLUG_MQTT_USERNAME` and `PLUG_MQTT_PASSWORD` an optional login, `PLUG_AUTO_OFF_MINUTES` an automatic
off after that many minutes of a cold idle printer without work, and `PLUG_EUR_PER_KWH` the price for the cost of a
print's energy. `GET /api/plug` and `POST /api/plug/switch` with `{"state":"on"}` or `{"state":"off"}` (admin and
panel; `plug` messages on the live WebSocket). An `off` is refused while a job or a print runs or the printer is hot.
With mock hardware a simulated plug stands in. Details in `docs/ARCHITECTURE.md`, "Smart plug".

## Stack

Node.js · TypeScript (strict) · [Hono](https://hono.dev) · Vitest – the same conventions as the two apps.

## License

[MIT](LICENSE) © 2026 Florian Frankreiter

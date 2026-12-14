# Bonzai Backend (printer bridge)

Local bridge between the web app and a Bambu Lab P2S with AMS. It runs in the home network on a small fanless
x86-64 server that stands at the printer, with the NFC reader, Bluetooth and a touch display attached. It talks
MQTT and FTPS to the printer, reads the NFC tags on the filament spools and offers the apps a REST and WebSocket
API – without Bambu Cloud and without the Bambu phone app.

> **Status:** toolchain skeleton only (a health endpoint and tests; the CI workflow is switched off while the repo
> is private). The features are planned as work packages in
> the main project [bye-bye-bambu](https://github.com/CaptainUnbrauchbar/bye-bye-bambu). The
> [project scope](https://github.com/CaptainUnbrauchbar/bye-bye-bambu/blob/main/docs/PROJECT_SCOPE.md), the
> decisions and the target architecture are in its `docs/` folder. The order of work for this repository is in
> [docs/DEVELOPMENT_PLAN.md](docs/DEVELOPMENT_PLAN.md).

## Where it fits

This repository is the backend of **bye-bye-bambu** and is included there as a Git submodule. The user interface
is a separate app: [printing-queue-app](https://github.com/CaptainUnbrauchbar/printing-queue-app) – print requests,
the inventory with the filament spools (which was a separate app, `inventory-app`, until it was merged in) and,
planned, the printer view.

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

Copy `.env.example` to `.env` first. As it comes, it switches on `MOCK_HARDWARE`, so no printer is needed.

```bash
npm install
npm run dev        # http://127.0.0.1:8787/api/health
```

| Command | |
| --- | --- |
| `npm run dev` | Run from source with reload on change |
| `npm run typecheck` | TypeScript for source and tests |
| `npm run test` | Unit tests (Vitest) |
| `npm run format` / `format:check` | Apply or check Prettier |
| `npm run build` / `npm start` | Compile to `dist/` and run the compiled server |

All settings come from `.env`; `.env.example` explains each one. The bridge checks them at the start and names
what is missing or malformed. It listens on loopback only by default, because the API has no authentication yet.

## Stack

Node.js · TypeScript (strict) · [Hono](https://hono.dev) · Vitest – the same conventions as the two apps.

## License

[MIT](LICENSE) © 2026 Florian Frankreiter

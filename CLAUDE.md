# bruno-bridge (printer bridge)

Bridge between the web app (`../workshop`) and a Bambu Lab P2S with AMS 2 Pro, on one fanless x86-64 home
server at the printer (NFC reader, Bluetooth, touch display). Submodule of `bruno` (`../`): its `CLAUDE.md`
has the agent workflow (to-do list, worktrees in `../.work/`).

> **Status (2026-12-19):** v0.6.1 – printer state and control, the machine queue with plate clearance and the
> automatic pre-flight re-check (colour by family, a material mismatch blocks), the queue runner, the slicer upload,
> the touch panel and kiosk (the queue is run from the panel, the plate is confirmed by a 1 s hold, a release applies
> to what was seen, the display wakes on events and stays dark once off), the NFC service with the load window for a
> scanned spool, the access to the app with job events, notices, progress and usage bookings, the spools in the AMS
> slots, the print records with their energy, the K profile before a start, a queued job's edit, the extended printer
> control (AP-42) and the smart plug through the server's MQTT bridge (AP-44: switching with hints and a 10 s
> emergency stop while printing, a per-job power off after the print). Versions: tags `v0.x.y` with GitHub releases,
> in sensible minor steps (owner, 2026-12-18). Order and state: `docs/DEVELOPMENT_PLAN.md` (update its status table
> at the end of every step).

**Details live in `docs/ARCHITECTURE.md`** (layers, config, routes and access, origins, database, logging, start and
stop, queue and plate, errors, languages, hardware, deployment): read the section of the area you change and update
it with the change. Queue and plate: `docs/QUEUE.md`. Project docs in `../docs/` (scope section 4 = binding hardware
and protocol constraints, decisions, architecture, open-source building blocks); work packages: the issues of
`bruno`.

## Rules

- English for code, comments, docs and commits; answer the maintainer in their language (usually German).
- Windows 11 for development, minimal Debian amd64 as target: scripts must run on both (Node scripts in `scripts/`,
  no shell syntax in `package.json`).
- **Plate safety, never bypassed:** the plate becomes `clear` only through `confirmPlate`; `decide` is the only way
  to a start and starts nothing unless the plate is `clear`; an ended job never starts again. Change
  `src/services/queue/machine.ts`, its tests and `docs/QUEUE.md` together.
- Every route spreads `...allow('admin', …)` with the fewest token kinds it needs (the panel never gets upload,
  G-code or settings); `test/access.test.ts` enforces it.
- `src/config.ts` is the only reader of the environment; a new variable goes into it, `.env.example` and
  `test/config.test.ts` together. Never log the config, a token, the access code, headers or query strings.
- Migrations: a new numbered file, never edit a released one. SQL only in services, with bound parameters.
- Printer credentials only via `.env`. Open-source building blocks before own code; licence rule in
  `../docs/OPEN_SOURCE.md` (no AGPL/GPL or unlicensed code).
- **Before finishing:** `npm run check` (format, types, tests, build; the CI is off while the repo is private). Run
  it from PowerShell: from Git Bash Vitest sometimes fails every file at once ("failed to find the runner"); such
  a run reports no tests and never passes wrongly.

## Commands

```
npm run env:init     Create .env from .env.example with random tokens (never overwrites one)
npm run dev          Run from source with reload (http://127.0.0.1:8787)
npm run typecheck    tsc for src, test and vitest.config.ts
npm run test         Vitest
npm run build        Clean dist/ and compile src/ into it
npm start            Run the compiled server
npm run format       Prettier (Markdown is excluded); format:check only checks (CI)
npm run check        format:check, typecheck, test and build in one go
```

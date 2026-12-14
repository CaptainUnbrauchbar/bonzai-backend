# Bonzai Backend (printer bridge)

Bridge between the web app (`../printing-queue-app`; `../inventory-app` is being merged into it) and a Bambu Lab
P2S with AMS. Target setup: the core on a fanless x86-64 home server, and a Raspberry Pi 3 at the printer as a
satellite (NFC reader, Bluetooth, touch display); until the server exists, everything on the Pi. Part of the main
project in the parent folder (`../`, repo `bye-bye-bambu`), included there as a submodule.

> **Status (2026-12-13):** toolchain skeleton only: `GET /api/health`, one test file, Dependabot. The CI workflow
> exists but is switched off on GitHub while the repo is private, so run the checks locally. No printer or NFC
> code yet. Next step is phase 0 (hardware spikes), see the issues of the main repo.

## Where things are

- `../docs/PROJECT_SCOPE.md` – the project scope (version 2): vision, hardware and protocol constraints, modules,
  phases with acceptance criteria. Online:
  https://github.com/CaptainUnbrauchbar/bye-bye-bambu/blob/main/docs/PROJECT_SCOPE.md
- `../docs/SCOPE_REVIEW.md` – review of the original scope (history; its corrections are applied in the scope).
- `../docs/DECISIONS.md` – decisions taken (stack, connectivity, licence, NFC reader, home server, smart plug).
- `../docs/ARCHITECTURE.md` – what belongs in which repo, data ownership, connections.
- `../docs/OPEN_SOURCE.md` – work packages and the existing open-source building blocks for each.
- Work packages as issues: https://github.com/CaptainUnbrauchbar/bye-bye-bambu/issues

## How to work here

- Working language is English: code, comments, docs, commit messages. The maintainer usually writes in German;
  answer in the language they use.
- Development machine: Windows 11. Target: Debian-family Linux on arm64 (Pi) and amd64 (home server); nothing
  Pi-specific such as GPIO. Scripts must run everywhere – Node scripts in `scripts/`, no shell syntax in
  `package.json`.
- Before finishing a change: `npm run format:check`, `npm run typecheck`, `npm run test`, `npm run build`.
- Existing open-source building blocks come before writing our own; the licence rule is in
  `../docs/OPEN_SOURCE.md` (no code from AGPL/GPL projects or from projects without a licence while this repo is
  MIT).
- Printer credentials (IP, serial number, access code) only via `.env`, never in the repo.
- Binding hardware and protocol constraints: `../docs/PROJECT_SCOPE.md` section 4. The plate clearance between two
  prints must never be bypassed.

## Architecture

- Node.js ≥ 24, TypeScript strict, Hono, Vitest. Same layering as the apps once features arrive:
  `routes/` (HTTP, validation with zod) → `services/` (logic) → hardware adapters and SQLite. Services must not
  import from Hono.
- Source runs directly in Node during development (type stripping): relative imports carry the `.ts` extension and
  only erasable TypeScript syntax is allowed (no enums, no parameter properties). `npm run build` rewrites the
  extensions and emits JavaScript to `dist/`.
- `src/app.ts` builds the Hono app without starting a server, so tests call it with `app.request()`.
  `src/index.ts` starts the server; it listens on loopback by default because there is no authentication yet.
- Hardware access (printer, NFC reader, Bluetooth smart plug) goes behind interfaces with a mock implementation,
  switched by `MOCK_HARDWARE=true` (not built yet).
- One codebase, three roles chosen by configuration: `core` (server: printer connection, queue, database, API),
  `satellite` (the Pi at the printer: NFC reader, Bluetooth plug, served to the core over the LAN with a token)
  and `all` (everything on one machine). Keep the hardware interfaces transport-neutral for that.
- The bridge also serves a small touch-panel page for the display on the Pi (kiosk mode): local, bilingual, with
  a token of its own that cannot upload files, send G-code or change settings.

## Commands

```
npm run dev          Run from source with reload (http://127.0.0.1:8787)
npm run typecheck    tsc for src, test and vitest.config.ts
npm run test         Vitest
npm run build        Clean dist/ and compile src/ into it
npm start            Run the compiled server
npm run format       Prettier (Markdown is excluded); format:check only checks (CI)
```

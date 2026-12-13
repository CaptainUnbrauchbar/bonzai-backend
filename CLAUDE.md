# Bonzai Backend (printer bridge)

Bridge on a Raspberry Pi 3 between the web apps (`../printing-queue-app`, `../inventory-app`) and a Bambu Lab P2S
with AMS. Part of the main project in the parent folder (`../`, repo `bye-bye-bambu`), included there as a
submodule.

> **Status (2026-12-13):** toolchain skeleton only: `GET /api/health`, one test file, CI and Dependabot. No printer
> or NFC code yet. Next step is phase 0 (hardware spikes), see the issues of the main repo.

## Where things are

- `docs/PROJECT_SCOPE.md` – original scope (German): vision, hardware and protocol constraints, modules, phases.
- `../docs/SCOPE_REVIEW.md` – review of the scope: corrections and gaps. Read it together with the scope.
- `../docs/DECISIONS.md` – decisions taken (stack, connectivity, licence, NFC reader) and what is still open.
- `../docs/ARCHITECTURE.md` – what belongs in which repo, data ownership, connections.
- `../docs/OPEN_SOURCE.md` – work packages and the existing open-source building blocks for each.
- Work packages as issues: https://github.com/CaptainUnbrauchbar/bye-bye-bambu/issues

## How to work here

- Working language is English: code, comments, docs, commit messages. The maintainer usually writes in German;
  answer in the language they use.
- Development machine: Windows 11. Target: Raspberry Pi OS (64-bit). Scripts must run on both – Node scripts in
  `scripts/`, no shell syntax in `package.json`.
- Before finishing a change: `npm run format:check`, `npm run typecheck`, `npm run test`, `npm run build`.
- Existing open-source building blocks come before writing our own; the licence rule is in
  `../docs/OPEN_SOURCE.md` (no code from AGPL/GPL projects or from projects without a licence while this repo is
  MIT).
- Printer credentials (IP, serial number, access code) only via `.env`, never in the repo.
- Binding hardware and protocol constraints: `docs/PROJECT_SCOPE.md` section 4, with the corrections from
  `../docs/SCOPE_REVIEW.md`. The plate clearance between two prints must never be bypassed.

## Architecture

- Node.js ≥ 24, TypeScript strict, Hono, Vitest. Same layering as the apps once features arrive:
  `routes/` (HTTP, validation with zod) → `services/` (logic) → hardware adapters and SQLite. Services must not
  import from Hono.
- Source runs directly in Node during development (type stripping): relative imports carry the `.ts` extension and
  only erasable TypeScript syntax is allowed (no enums, no parameter properties). `npm run build` rewrites the
  extensions and emits JavaScript to `dist/`.
- `src/app.ts` builds the Hono app without starting a server, so tests call it with `app.request()`.
  `src/index.ts` starts the server; it listens on loopback by default because there is no authentication yet.
- Hardware access (printer, NFC reader) goes behind interfaces with a mock implementation, switched by
  `MOCK_HARDWARE=true` (not built yet).

## Commands

```
npm run dev          Run from source with reload (http://127.0.0.1:8787)
npm run typecheck    tsc for src, test and vitest.config.ts
npm run test         Vitest
npm run build        Clean dist/ and compile src/ into it
npm start            Run the compiled server
npm run format       Prettier (Markdown is excluded); format:check only checks (CI)
```

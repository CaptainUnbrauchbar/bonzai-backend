# Bonzai Backend (printer bridge)

Bridge between the web app (`../printing-queue-app`) and a Bambu Lab P2S with an AMS 2 Pro. Target setup:
everything on one fanless x86-64 home server that stands at the printer, with the NFC reader, Bluetooth and a
touch display attached. Part of the main project in the parent folder (`../`, repo `bye-bye-bambu`), included
there as a submodule.

> **Status (2026-12-14):** the skeleton is complete (work package AP-10): configuration from `.env`, uniform
> errors in English and German, the OpenAPI document, tokens by purpose with an origin check, SQLite with
> migrations, logging and an orderly stop. No printer or NFC code yet. The CI workflow exists but is switched off
> on GitHub while the repo is private, so run `npm run check` locally. Next: phase 0 at the hardware (the spike
> scripts are in `spikes/`), then the printer connection. Order and state: `docs/DEVELOPMENT_PLAN.md`.

## Where things are

- `docs/QUEUE.md` – the machine queue and the plate: statuses, every transition, when the plate counts as clear,
  when the next job may start, and the decisions taken on the way.
- `docs/DEVELOPMENT_PLAN.md` – the development plan of this repo: the feature target, the decisions that bind the
  backend, the planned structure, open technical choices, the order of work, the Git workflow, the server setup.
  Update its status table at the end of every step.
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
- Development machine: Windows 11. Target: minimal Debian (current stable) on amd64, on the home server. Scripts
  must run on both – Node scripts in `scripts/`, no shell syntax in `package.json`.
- Before finishing a change: `npm run check` (format check, types, tests, build – what the CI runs).
- If `npm run test` fails for every file at once with "Vitest failed to find the runner" or "Cannot read
  properties of undefined (reading 'config')", it is not the tests: seen on Windows with Vitest 5.1.2, only when
  started from Git Bash, never from PowerShell, and it goes away by itself; the cause was not found. Run the
  checks from PowerShell. It never passes wrongly: such a run reports no tests at all.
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
  `src/index.ts` starts the server; it listens on loopback by default.
- Configuration: `src/config.ts` is the only module that reads the environment. `loadConfig(env)` checks it with
  zod and returns a plain `Config`, or throws a `ConfigError` that names every variable that is missing or
  malformed; `src/index.ts` loads `.env` first, prints the error and exits. A new variable goes into
  `src/config.ts`, `.env.example` and `test/config.test.ts` together. `Config` holds secrets: never log it whole.
- Routes: one file per area in `src/routes/`, each a function that takes what it needs and returns a router from
  `createRouter()` (`src/lib/openapi.ts`); `src/app.ts` mounts them. Every route is declared with `createRoute`
  from `@hono/zod-openapi`, with a tag and a summary, so that `GET /api/openapi.json` – the contract with the
  app – is complete. Invalid input becomes a `validation_error` with the fields concerned. JSON is snake_case.
- Access: every request under `/api/` needs `Authorization: Bearer <token>`. There are three kinds of token
  (`src/shared/roles.ts`: `admin`, `panel`, `slicer`), all from `.env`. `authenticate` (`src/lib/auth.ts`) answers
  401 without a valid one. **Every route spreads `...allow('admin', …)` into its `createRoute`**: that refuses the
  other kinds with 403 and writes `x-roles` into the OpenAPI document. `test/access.test.ts` walks the document:
  a route without `x-roles`, or one that lets a kind in that it does not name, fails the test; so does a route
  that is missing from the document. Give a new route the fewest kinds it needs – the panel never gets file
  upload, G-code or settings.
- Origins: `src/lib/origin.ts` answers CORS preflights and refuses any request with an `Origin` header that is
  neither in `APP_ORIGINS` nor the bridge's own loopback address (the touch panel). Requests without the header
  (scripts, the slicer) pass and need a token like all others. A WebSocket is not covered by CORS: its handshake
  must check `Origin` itself.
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
  long-lived resource (the printer connection, the reader) gets a step there. An uncaught fault is logged and
  ends the process; systemd starts a fresh one.
- Queue and plate: `src/services/queue/machine.ts` is the safety-critical core, as pure functions without I/O,
  clock or database: the transitions of a job as one table, the rules of the plate, and `decide`, which says
  whether the next job may start. `docs/QUEUE.md` explains them with the same tables – **change code, tests and
  that page together.** Three things must hold whatever is added: the plate becomes `clear` only through
  `confirmPlate`; `decide` is the only way to a start and starts nothing unless the plate is `clear`; a job that
  has ended never starts again. Never build a path around these two functions, not for a slicer upload, not for
  a test, not for convenience. Names that come from the printer are looked up in a `Map`, never in an object.
  `service.ts` next to it applies these rules to the database (`store.ts` has the SQL; tables `jobs` and `plate`
  from migration 0001) – one transaction per change. Creating the service *is* a start of the bridge: the plate
  becomes `unknown` and a cut-off upload has failed. A refusal towards a person is an `AppError` (409) with a
  text from the catalog; an event of the bridge that does not fit is a programming error and throws. The schema
  repeats the rules that must never break (one active job, one plate); keep it that way in later migrations.
- Errors: services throw an `AppError` (`src/lib/errors.ts`, no Hono import) with a code and a function on the
  message catalog; `app.onError` in `src/app.ts` answers `{ "error": { "code", "message", "details"? } }`. An
  unexpected error is logged and leaves as `internal` without its cause. The schema is in
  `src/shared/schemas.ts`, the single source for validation, types and the OpenAPI document.
- Languages: English and German, as in the app and without a library. `src/shared/i18n/api/en.ts` is the source
  catalog, `de.ts` has the same shape through `satisfies` (a missing key is a type error; German in the informal
  "du"). Texts for people never stand in the code. A request is answered in the language of `Accept-Language`,
  otherwise in `DEFAULT_LANGUAGE` (`src/lib/language.ts`).
- Hardware access (printer, NFC reader, Bluetooth smart plug) goes behind interfaces with a mock implementation,
  switched by `MOCK_HARDWARE=true`. The switch exists in the configuration; the adapters and their mocks arrive
  with their work packages.
- One host, one process setup: printer connection, queue, database, API and the local hardware all run on the
  home server.
- The bridge also serves a small touch-panel page for the display on the server, shown by Chromium in `cage`
  (kiosk) over loopback: bilingual, without text input (`cage` has no on-screen keyboard), with a token of its own
  that cannot upload files, send G-code or change settings.
- Deployment: the server is provisioned with an Ansible playbook in this repo (not written yet), run on the server
  itself – Windows cannot be an Ansible control node. The bridge and go2rtc run as plain systemd services, without
  containers (`../docs/DECISIONS.md`).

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

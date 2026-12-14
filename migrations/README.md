# Migrations

The schema of the bridge's SQLite database, as numbered SQL files: `0001_short_name.sql`, `0002_…`. The bridge
applies the ones a database has not seen yet at every start, in order, each in one transaction
(`src/db/migrate.ts`).

- A schema change is always a **new** file with the next number. The numbers count up from 0001 without gaps.
- A migration that has been released is **never changed**. The runner keeps a checksum of every applied file and
  refuses to start when one differs.
- Tables are `STRICT`. Timestamps are ISO 8601 in UTC as text (`2026-12-14T19:03:00Z`), columns in snake_case.
- A migration that deletes data is cleared with the maintainer before it is released.

There is no migration yet: the first tables come with the machine queue (work package AP-22).

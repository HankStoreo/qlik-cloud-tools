# Changelog

Each release is an annotated git tag (`vX.Y.Z`). Until v1.0.0, a minor version can change a tool's options or its `--json` fields; each such change is listed here. From v1.0.0, breaking changes bump the major version.

## v0.3.1 · health demo status file on the real clock

- **Health** `--out` with `QCT_NOW` set (as `make demo` sets it) stamps `status.json` and `detail.json` on the real clock: `last_run` and `written_at` are the time of the read, and `stale_after` keeps the interval the check promised on the fixed clock. Before, the files took the fixed clock, so a menu bar read every demo report as months old and showed it red, `demo-ok` included. The check still judges tasks at `QCT_NOW`, and the terminal report and `--json` are unchanged. Without `QCT_NOW`, nothing changes.
- README: `written_at` added to the status file's field table; the health demo says how its clock works.

## v0.3.0 · model check

- **Model check** (`tools/model.mjs`): how an app's tables join. Lists every shared field and flags synthetic keys (tables sharing more than one field), circular references (tables joined two ways, with any table Qlik made loosely coupled) and tables that join nothing. Read-only. One app by ID or name (`--app`, repeatable) or every app in the tenant (`--all`); an app that can't be read is reported and the rest still run.
- **Model check** `--key-pattern <regex>` flags any shared field not named like a key; `--design <file>` checks proposed tables, and fields added to existing ones, against the model before anyone builds them, so a new field that meets an existing name is caught. `--save-model` and `--model` check a model offline.
- The model comes from the app's data model metadata (`/api/v1/apps/{id}/data/metadata`) through qlik-cli, not an Engine session, so API keys still never pass through the tools ([decision 0005](docs/decisions/0005-model-from-metadata.md)).
- `make demo` also runs the model check against the invented demo tenant, and a design against one of its apps; `make media` records its video.

## v0.2.0 · health

- **Health** (`tools/health.mjs`): did every scheduled task run when it was due, and succeed? One finding per task (red, amber, info, ok), one line for the tenant, and `ok`, `warn` or `error`. Read-only. Calendar tasks are checked against their last slot in their own time zone; chained tasks after their parent, including a parent put right by a reload; a run started by hand doesn't keep a missed slot; a failed run reads recovered once a later reload of its app succeeds.
- **Health** `--out <dir>` writes `status.json` (status file contract v1: `schema`, `status`, `summary`, `last_run`, `written_at`, `stale_after`, `detail`) and `detail.json`, each renamed into place. `stale_after` comes from the task schedules plus a grace period. A read that fails is `error`, never `ok`.
- **Core:** `qlik.all(path, query, { pages })` can stop after a number of pages, for look-ups that need only the newest records.
- `make demo` also runs health against three invented tenants (ok, warn, error); `make media` records its video.
- `AGENTS.md`: install and verify instructions for a coding agent ([decision 0004](docs/decisions/0004-agents-md.md), replacing 0003).

## v0.1.1 · schedules fix

- **Schedules** reads tasks from Qlik's Scheduling Tasks API (`/api/scheduling/tasks`), which superseded `/api/v1/tasks`. Same records, same `--json` rows.
- **Schedules** reads every page of spaces, apps, tasks and reloads. v0.1.0 read only the first page (100 spaces, 200 apps, 100 tasks, 100 reloads), so on a larger tenant an app whose task was past the first page showed as unscheduled.
- **Core:** `qlik.all(path, query)` follows a list's next links to the end, whichever cursor the API uses.
- Tests: the fake qlik-cli pages every list two records at a time, and a test checks that an app whose task is on page two of tasks is scheduled.

## v0.1.0 · schedules

- **Schedules** (`tools/schedules.mjs`): every app in a tenant with its reload schedule in words, next run, last reload, result and what started it. Table or `--json`. Read-only.
- **Core:** one config file (`qlik-cloud-tools.config.json`) naming each tenant's qlik-cli context and time zone, and one qlik-cli wrapper every tool shares. API keys stay in qlik-cli's own config.
- `make demo` runs the tool against an invented tenant, with no Qlik account.
- Repo gate: `make check` (Biome lint and format, strict JSDoc type check, offline tests with a coverage floor, version and link checks), git hooks, and CI with a secret scan, dependency review and an AI-attribution check.

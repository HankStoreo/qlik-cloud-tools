# qlik-cloud-tools

See what your Qlik Cloud tenant is actually doing, from the command line. One command shows every app's reload schedule, when it runs next, and whether its last reload worked, so failures and unscheduled apps stand out.

![Typing node tools/schedules.mjs prints a table of apps by space with schedule, next run, last reload, result and what started it. One failed reload is red; two apps with no schedule are grey.](docs/media/schedules.gif)

Small tools built on [qlik-cli](https://qlik.dev/toolkits/qlik-cli/). Read-only tools come first, so you can point them at your own tenant safely. Node 22 or later, no runtime dependencies. The data above is invented: `make demo` reproduces it with no Qlik account.

[Changelog](CHANGELOG.md) · [Architecture](docs/Architecture.md) · [Testing](docs/Testing.md) · [Security](SECURITY.md) · [MIT licence](LICENSE)

| Tool | What it answers | Writes to Qlik? |
| --- | --- | --- |
| [Schedules](#schedules) | What is my tenant going to reload tonight, and what isn't scheduled at all? | No |
| [Health](#health) | Did every scheduled task run when it was due, and succeed? One line, and a status file a menu bar can show | No |
| [Model check](#model-check) | Do an app's tables join only where they should? Synthetic keys, circular references and joins nobody meant | No |

More tools follow, one release at a time. See the [changelog](CHANGELOG.md).

## Quick start

Try it with no Qlik account first. This runs each tool against invented tenants from the tests:

```sh
git clone https://github.com/HankStoreo/qlik-cloud-tools.git
cd qlik-cloud-tools
make setup      # dev dependencies and git hooks; the tools themselves need none
make check      # lint, types, tests: offline, no credentials
make demo
```

Then point it at your own tenant:

1. Install qlik-cli and create a context for your tenant. The context holds the tenant URL and API key; these tools never read or store the key.

   ```sh
   qlik context create my-tenant --server https://your-tenant.eu.qlikcloud.com --api-key <key>
   ```

2. Copy the example config and name your context in it:

   ```sh
   cp qlik-cloud-tools.config.example.json qlik-cloud-tools.config.json
   ```

   ```json
   {
     "timeZone": "Europe/Paris",
     "defaultTenant": "prod",
     "tenants": {
       "prod": { "context": "my-tenant" },
       "test": { "context": "my-test-tenant", "timeZone": "America/New_York" }
     }
   }
   ```

   | Field | Meaning | Default |
   | --- | --- | --- |
   | `tenants.<name>.context` | The qlik-cli context to run against | required |
   | `tenants.<name>.timeZone` | IANA zone to print this tenant's times in | `timeZone` |
   | `timeZone` | IANA zone for printed times | your system's zone |
   | `defaultTenant` | The tenant used when you don't pass `--tenant` | the first one listed |
   | `qlikBin` | Path to qlik-cli | `qlik` on your `PATH` |

   `qlik-cloud-tools.config.json` is git-ignored. Environment variables are in [.env.example](.env.example).

### Install with an agent

To have a coding agent (Claude Code, Codex) install it, clone the repo, start the agent in the folder and paste:

> Install and verify this project by following its AGENTS.md. Don't run anything it doesn't tell you to. Tell me if any step fails or needs something from me.

[AGENTS.md](AGENTS.md) lists the steps, the expected result and everything the install touches.

## Schedules

Every app in the tenant with its reload schedule, next run and last reload, in one table. Read-only: it reads four lists (spaces, apps, tasks, reloads), every page of each, and changes nothing.

```sh
node tools/schedules.mjs                  # default tenant, as a table
node tools/schedules.mjs --tenant test    # another tenant from the config
node tools/schedules.mjs --json           # rows as JSON, each with its app's tasks
```

Output, from the demo tenant (the video at the top shows it in colour):

```text
Space       App      Schedule                             Next run         Last reload       Result     By
Finance     Margin   after Revenue                                         Mon 2 Mar 05:09   succeeded  task
            Revenue  Weekdays 05:00                       Tue 3 Mar 05:00  Mon 2 Mar 05:01   succeeded  task
Operations  Rota     Sat 09:30 (disabled)                                  Fri 27 Feb 14:30             unrecorded
            Stock    Hourly every 2 :15 America/New_York  Mon 2 Mar 00:15  Sun 1 Mar 22:00   failed     API
Personal    Sandbox  none                                                                    never
sp-gone     Orphan   none                                                                    never

demo: 6 apps, 4 scheduled, 2 not. Times UTC.
```

On a terminal, failed reloads print red and unscheduled apps grey.

How to read it:

- **Schedule** is the app's task in words. A task starts on a calendar (`Weekdays 05:00`) or when another task finishes (`after Revenue`, with the status it waits for if that isn't success). A task's own zone is shown when it differs from the zone the table prints in. `none` means no task.
- **Next run** is blank for a chained task: Qlik only knows it once the parent runs.
- **By** says what started the last reload: `task`, `browser` (the reload button) or `API` (including qlik-cli). `unrecorded` means the app has a reload time but no entry in the reload history: a reload from the data load editor, or one older than the history.
- A **space shown as an ID** is one your API key can't see.

Schedules come from Qlik's Scheduling Tasks API (`/api/scheduling/tasks`), which superseded the tasks API (`/api/v1/tasks`). The older reload-tasks endpoint is deprecated and returns nothing on current tenants.

`--json` gives one object per app (`space`, `spaceType`, `app`, `id`, `schedule`, `nextRun`, `lastReload`, `lastStatus`, `lastBy`, and `tasks` with each task's recurrence, parent and last run), for other tools to read.

**Limits.** Each list is read to its last page, 100 records a call, so a large tenant takes more calls but no app is missed. An app whose last reload is older than the tenant's reload history shows as `unrecorded`. An app with more than one task shows its first task's schedule; `--json` lists them all.

## Health

Did every scheduled task in the tenant run when it was due, and succeed? One finding per task, one line for the tenant, and optionally a status file that a menu bar or monitor can read. Read-only.

<img src="docs/media/health.gif" width="1240" alt="Three runs of node tools/health.mjs against the demo tenants. demo-ok: four tasks ran on time and one is disabled, status ok. demo-warn: Costs missed its slot and was caught up by hand, amber, status warn. demo-error: Margin did not run after Revenue was recovered and Stock has not run since it was due, both red, status error.">

```sh
node tools/health.mjs                         # default tenant: findings, then one line
node tools/health.mjs --out ~/.qlik-health    # also write status.json and detail.json there
node tools/health.mjs --json                  # the detail as JSON
```

Output, from the demo tenant with a failure in it (`make demo` runs all three demo tenants):

```text
red    Margin   did not run after Revenue was recovered (Mon 06:00)
red    Stock    no run since due Mon 06:15
amber  Costs    missed, caught up by hand Mon 08:40
info   Rota     task disabled
ok     Revenue  last run failed (Mon 05:00), recovered by a reload Mon 06:00

demo-error: error · 2 of 5 tasks not current · 1 to check · 1 disabled
Stale after Mon 2 Mar 13:00 unless checked again. Times UTC.
```

The demo tenants' runs are dated Monday 2 March 2026, so the demo judges them at a fixed time, 09:00 UTC that day (`QCT_NOW=2026-03-02T09:00:00Z`, which `make demo` sets), and prints its report in that time. With `--out`, the files are still stamped on the real clock (see [the status file](#the-status-file)), so a menu bar pointed at them shows `demo-ok` green and `demo-error` red for its failed tasks, not a report months old:

```sh
QCT_QLIK_BIN=tests/fixtures/fake-qlik.mjs QCT_NOW=2026-03-02T09:00:00Z \
  node tools/health.mjs --config examples/demo.config.json --tenant demo-ok --out /tmp/qlik-health-demo
```

How each task is judged:

- **On a calendar** (hourly, daily or weekly rules, in the task's own time zone, or the tenant's if it has none): the last slot at or before now must have a run that started no more than a minute early. Until 30 minutes after the slot it is `waiting`; after that it is red, `no run since due`. A run still going after 3 hours is red, `still running`. A task created after its last slot has nothing to miss yet.
- **After another task:** it is due once the parent's run ends, with the same 30 minutes' grace. If the parent failed, the parent carries the red. If the parent's app was then put right by a reload, the chain never fired, so the child is due from that reload: red if neither it nor its app has run since.
- **A failed run** is red until a later reload of the same app succeeds; then it reads `recovered`, and later slots still count.
- **A run started by hand** doesn't keep a missed slot. If the task's newest scheduled run answered the slot, all is well; otherwise it is amber, `missed, caught up by hand`.
- **Amber** is anything the check can't vouch for: a rule it doesn't read (an interval, a month day), a task started by an event, a parent it can't see or that is disabled, or a task whose app isn't in the apps list. A disabled task is `info`, never red.

The status is `error` for any red, `warn` for amber with no red, and `ok` otherwise. The line counts tasks and never names an app, because an app's name can carry a client's; names are in the detail. Exit status: 0 for ok and warn, 1 for error, 2 for bad options.

### The status file

`--out <dir>` writes two files, each to a temporary file in the same folder renamed over the old one, so a reader never sees half a file. A failed write warns on stderr and doesn't change the exit status.

`status.json` follows the status file contract v1:

```json
{
  "schema": 1,
  "status": "ok",
  "summary": "4 tasks current · 1 disabled",
  "last_run": "2026-03-02T09:00:00.000Z",
  "written_at": "2026-03-02T09:00:00.000Z",
  "stale_after": "2026-03-02T13:00:00.000Z",
  "detail": "detail.json"
}
```

| Field | Meaning |
| --- | --- |
| `status` | `ok`, `warn` or `error` |
| `summary` | The one line, with counts only |
| `last_run` | When Qlik was read (or the read failed) |
| `written_at` | When the file was written |
| `stale_after` | The check's own promise. It is the first moment after `last_run` that a finding could change (a slot's grace runs out, a run turns stuck, a chained task falls due), plus 15 minutes for the check to run again, and never more than a day ahead. Past it, a reader should stop trusting the file. |
| `detail` | `detail.json` beside it: the same fields plus `tasks` and every finding as `{ kind, level, subject, text }`, names included |

The times are always the real clock. With `QCT_NOW` set (the demo and the tests), the check judges the tasks as if it were that time, then stamps both files at the real time of the read: `last_run` and `written_at` are now, and `stale_after` is now plus the same interval the check promised on its fixed clock. The report printed to the terminal, and `--json`, stay in the fixed clock's time.

**Never a false green.** If qlik-cli fails, the config can't be read, a list's next-page link repeats, or the tenant returns no tasks at all, the check retries once (after `--retry` seconds, default 30) and then writes `error`, "cannot read Qlik", with the reason in the detail. It promises only 30 minutes for a failed read.

Run it on a schedule to keep the file fresh, for example every 20 minutes from cron or launchd, and point your menu bar at `status.json`.

**Limits.** Calendars are read for hourly, daily and weekly rules; any other rule is amber, never guessed. Runs are read only for a task last run by hand (its newest 20). Reloads come from the newest page of the reload history, then one call for each app with a task that isn't on it.

## Model check

How do an app's tables join? In Qlik, every field name two tables share is a join, so a field that happens to have the same name in two tables joins them whether you meant it or not. The model check lists every shared name and flags what goes wrong with them, for one app or every app in a tenant. Read-only.

<img src="docs/media/model.gif" width="1240" alt="node tools/model.mjs --all against the demo tenant: Margin has a synthetic key, Stock a circular reference, Sandbox can't be read, Orphan has a table that joins nothing, Rota has no data model and Revenue is clean. Then a design that adds a Returns table to Revenue: its Amount field joins Sales by accident and makes a synthetic key.">

```sh
node tools/model.mjs --app Sales                          # one app, by ID or exact name
node tools/model.mjs --all                                # every app in the tenant
node tools/model.mjs --all --key-pattern 'ID$'            # also flag shared fields not named like a key
node tools/model.mjs --app Sales --design returns.json    # check new tables before anyone builds them
node tools/model.mjs --app Sales --save-model sales.json  # keep the model, then check it offline with --model
```

Output, from the demo tenant (`make demo` runs it):

```text
error  Margin   Synthetic key: Sales and Budget share Month and Region. Keep one join and rename or drop the rest.
error  Sandbox  cannot read its data model: 404 - Not Found (empty response)
error  Stock    Circular reference: Region joins Warehouses and Suppliers, already joined another way. Qlik made Suppliers loosely coupled.
info   Orphan   Notes joins nothing.
info   Rota     no data model: the app has not been reloaded, or Qlik keeps no model for it
ok     Revenue  4 tables · 3 joins, no problems

demo: error · 6 apps · 2 with problems · 1 not read · 1 with no model
```

What it finds:

- **Synthetic keys:** two or more tables sharing more than one field. Qlik builds a hidden key table out of the combination, which is rarely what anyone meant. Each set of shared fields is one finding, naming every table that holds them all.
- **Circular references:** tables joined two ways, so Qlik has to cut one join (it makes a table "loosely coupled") and selections stop behaving. The check treats each synthetic key as one join, as Qlik does, and names the field that closes the loop.
- **Joins nobody meant:** with `--key-pattern`, any shared field whose name doesn't match it, e.g. `Region` shared by two tables when your keys end in `ID`. With a design, any new field that meets an existing name the design doesn't declare.
- **Tables that join nothing** are `info`: often a settings or notes table loaded on purpose.

**Check a design before you build it.** A design file lists the tables a change would add, and fields it would add to existing tables, each with the shared fields it means to join on:

```json
{
  "new": [{ "table": "Returns", "fields": ["OrderID", "ReturnDate", "Reason", "Amount"], "joins": ["OrderID"] }],
  "extend": [{ "table": "Customers", "fields": ["Segment"] }]
}
```

```text
$ node tools/model.mjs --app Revenue --design examples/revenue-design.json
error  Revenue  Returns.Amount joins Sales, and the design does not declare that join. Rename the field, or add it to "joins".
error  Revenue  Synthetic key: Sales and Returns share Amount and OrderID. Keep one join and rename or drop the rest.

Revenue: error · 5 tables · 5 joins · 1 synthetic key · 1 unintended join
```

With a design, a problem that runs through a field the design adds is `error`; one already in the model is `warn`, so the design isn't blamed for it. Without one, every synthetic key, circular reference and unintended join is `error`. A new table can also name its own `key` field, which counts as declared, and a design can carry `keyPattern` in place of `--key-pattern`.

The model comes from the app's data model metadata (`/api/v1/apps/{id}/data/metadata`), read through qlik-cli, so it is the model as of the app's last reload. With several apps, the last line counts and never names one. `--json` prints each app's status, joins and findings (`{ kind, level, tables, fields, text }`). Exit status: 0 when no app has an error, 1 when one does (including an app that can't be read), 2 for bad options.

## Repo map

| Path | What's there |
| --- | --- |
| `src/` | The core (config loader, the one qlik-cli wrapper) and each tool's logic, as plain functions |
| `tools/` | One command-line entry point per tool |
| `tests/` | Offline tests: `unit/` for the functions, `cli/` for the commands against a fake qlik-cli, `fixtures/` with invented data |
| `tooling/` | Scripts the gate runs (version, links, AI attribution), with tests |
| `docs/` | [Architecture](docs/Architecture.md), [Testing](docs/Testing.md) and [decisions](docs/decisions/) |

`make help` lists every command. Contributions: [CONTRIBUTING.md](CONTRIBUTING.md).

## Limitations

- Needs qlik-cli 3 and an API key with read access to the spaces you want to see. Health reads tasks and their runs too, so the key needs to see the tasks. The model check needs to read each app's data model metadata.
- Qlik Cloud only; not tested against Qlik Sense client-managed.
- The model check reads the model saved at the last reload; it doesn't open the app, so a reload that is still running isn't seen. It reads no field values, so it can't say whether a join's values actually match.
- Times print in English (`Mon 2 Mar 05:00`) whatever your locale.

# Testing

`make check` runs everything below except tier (c). It is offline and needs no credentials.

| Tier | What | Where | Command |
| --- | --- | --- | --- |
| (a) Pure unit | Functions on invented data: RRULE wording, row building, table format, config validation, model checks | `tests/unit/` | `make test` |
| (b) External calls faked | Commands run end to end against `tests/fixtures/fake-qlik.mjs`, a stand-in for qlik-cli that answers from `tenant.json` (or `tenants/<context>.json`), two records a page, so every list pages. Contexts `broken` and `truncated` fail on purpose | `tests/cli/` | `make test` |
| (c) Live tenant | Not in this repo. Run a tool against your own tenant by hand | | |

- **Fixtures are invented.** `tests/fixtures/tenant.json` and the health demo tenants in `tests/fixtures/tenants/` (`demo-ok`, `demo-warn`, `demo-error`, set on Monday 2 March 2026) are made up; never replace them with an export from a real tenant. `tenant.json` also holds an invented data model for each demo app under `metadata` (one with a synthetic key stored the way Qlik stores it, one with a loop, one empty; `Sandbox` has none, so it answers 404).
- **Determinism.** Every qlik-cli call goes through the `exec` seam in `src/qlik.mjs`; tests replace it or point `QCT_QLIK_BIN` at the fake. Times are fixed ISO strings formatted in an explicit zone, never "now". Health takes its clock as an argument; its command reads `QCT_NOW` so the CLI tests and the demo run at a fixed time. `QCT_NOW` sets only the time the tasks are judged at: the files `--out` writes are stamped on the real clock with the same promised interval, so a reader on the real clock (a menu bar) sees the demo's status, not its age. The CLI tests check both.
- **Coverage floor.** `make test` fails below 90% of lines or 80% of branches across `src/` and `tooling/`. Raise the floor when coverage rises; don't lower it.
- **One test:** `make test-some T=rrule`.
- Tests that exist for a repo rule name its ID, e.g. `check-trailers (Q7)`.

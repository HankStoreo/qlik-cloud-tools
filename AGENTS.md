# qlik-cloud-tools: instructions for coding agents

Install and verify qlik-cloud-tools for the user. Run only the commands below. If a step fails or needs something not listed here, stop and ask the user.

## Prerequisites

| Need | Version | Check |
| --- | --- | --- |
| Node | 22.12 or later | `node --version` |
| make | any | `make --version` |
| git | any | `git --version` |

The user supplies: nothing to install and verify. The demo runs on invented data with no Qlik account. To use a real tenant afterwards, the user installs qlik-cli and creates a context with their own API key (README, Quick start). Don't do that step for them.

## Install

Nothing to install: the tools run on Node alone and have no runtime dependencies. Don't run `make setup`: it installs contributor tools (Biome, TypeScript) and sets this clone's git hooks, which an install doesn't need.

## Verify

```bash
make demo
```

Expected: a table of six apps ending `demo: 6 apps, 4 scheduled, 2 not. Times UTC.`, then three health reports ending with these lines:

```text
demo-ok: ok · 4 tasks current · 1 disabled
demo-warn: warn · 3 tasks current · 1 to check · 1 disabled
demo-error: error · 2 of 5 tasks not current · 1 to check · 1 disabled
```

then two model checks ending with these lines:

```text
demo: error · 6 apps · 2 with problems · 1 not read · 1 with no model
Revenue: error · 5 tables · 5 joins · 1 synthetic key · 1 unintended join
```

The `error` results are the demo working: those tenants and models have problems in them on purpose.

## Scope

Install and verify change nothing, inside or outside this folder, and make no network calls: the demo reads invented tenants from `tests/fixtures/`.
Credentials: none are used. A real tenant's API key stays in qlik-cli's own config; these tools never read, print or store it.

## Uninstall

Delete the folder.

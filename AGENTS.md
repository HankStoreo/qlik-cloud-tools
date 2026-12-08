# qlik-cloud-tools: instructions for coding agents

Install and verify qlik-cloud-tools for the user. Run only the commands below. If a step fails or needs something not listed here, stop and ask the user.

## Prerequisites

| Need | Version | Check |
| --- | --- | --- |
| Node | 22.12 or later | `node --version` |
| npm | 10 or later (comes with Node) | `npm --version` |
| make | any | `make --version` |
| git | any | `git --version` |

The user supplies: nothing to install and verify. The demo runs on invented data with no Qlik account. To use a real tenant afterwards, the user installs qlik-cli and creates a context with their own API key (README, Quick start). Don't do that step for them.

## Install

```bash
make setup
```

This runs `npm ci --no-audit --no-fund` (dev tools only: the tools themselves have no runtime dependencies) and sets this clone's git hooks folder (`git config core.hooksPath .githooks`).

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

The `error` result is the demo working: that tenant has failures in it on purpose.

## Scope

This install changes: `node_modules/` and `.git/config` (the hooks path) inside this folder, and npm's download cache (`~/.npm`). Nothing else outside this folder.
Credentials: none are used. A real tenant's API key stays in qlik-cli's own config; these tools never read, print or store it.

## Uninstall

```bash
rm -rf node_modules && git config --unset core.hooksPath
```

Or delete the folder. npm's cache is shared with other projects; clear it only if the user asks (`npm cache clean --force`).

# 0005 · The model check reads data model metadata, not an Engine session

**Status:** accepted · **Date:** 2026-12-09

The model check needs each app's tables and the fields each table holds. Two places have them:

- **An Engine session** (`GetTablesAndKeys` over a WebSocket to the app). The tools would have to open the WebSocket themselves, with the tenant URL and API key. qlik-cli's own Engine commands (`qlik app meta`, `qlik app tables`, `qlik app keys`) open a session for you, but print text tables only; `--json` doesn't change them, so parsing them would break on any change of layout.
- **The data model metadata** (`GET /api/v1/apps/{id}/data/metadata`), saved by Qlik at each reload: every table with its row count and whether it is loosely coupled, and every field with the tables it comes from. qlik-cli reads it with `qlik raw get`, as the other tools read their lists.

The check uses the metadata. API keys stay in qlik-cli as [0002](0002-config.md) promises, the tool goes through the one wrapper like the others, and the JSON is stable. Qlik stores a synthetic key as a `$Syn n Table` holding the shared fields; the reader puts those fields back in the tables that share them, so the check finds the key whichever way it is stored.

What it costs: the model is the one saved at the last reload, an app that has never been reloaded has none, and nothing here reads field values. A later tool that needs a live app (evaluating expressions, building sheets) will need an Engine session, and with it a decision on where its key comes from.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="resources/readme-header-dark.svg">
    <img src="resources/readme-header-light.svg" alt="ledger — event-sourced work ledger for multi-agent workflows" width="240">
  </picture>
</p>

<p align="center">Multi-agent work drifts in chat and markdown. Ledger makes shared state deterministic.</p>

<p align="center">
  <a href="#quickstart"><strong>QUICKSTART</strong></a>
  ·
  <a href=".vanguard/docs/design/ledger.md">DESIGN</a>
  ·
  <a href=".vanguard/docs/modules/engine.md">ENGINE</a>
  ·
  <a href="skills/ledger/SKILL.md"><strong>SKILL</strong></a>
</p>

<br>

Ledger is an event-sourced SQLite work ledger for multi-agent workflows. Each workflow run opens a scoped ledger where agents and humans track work items, declare typed custom columns, attach evidence references, and record status transitions through five structured operations.

Use it when multiple agents coordinate on shared tasks and need retry-safe writes, conflict protection, node-level permissions, and an immutable audit trail. For single-turn scratch notes, use plain files.

## Principles

- **Event-sourced truth** — `ledger_event` and `ledger_request` are append-only and immutable; `ledger_item` is a materialized view that replays identically from events.
- **Typed extension without DDL** — core columns stay fixed while agents declare up to 20 typed custom columns in `ledger_column` and store values in `ext`.
- **Retry-safe writes** — every write request is keyed by `(ledger_id, actor, idempotency_key, attempt)` with its response computed before insert.
- **Optimistic concurrency** — field mutations require `expected_version` and reject stale writes with `version_conflict`; note-only updates append freely.
- **Node-level grants** — `ledger_grant` separates who can add or archive items, who can update assigned or all rows, and which columns allow owner-only writes.
- **Five operations** — agents interact solely through `ledger_read`, `ledger_add_items`, `ledger_update_item`, `ledger_add_column`, and `ledger_update_column`.

## Install

### npm (recommended)

```sh
npm install -g @vanguard-lint/ledger
```

Requires Node.js `>= 22.5` (uses built-in `node:sqlite`, zero external dependencies).

### From source

```sh
npm install -g ./npm/ledger
```

### Skill for coding agents

The repository includes an agent skill at [skills/ledger/SKILL.md](skills/ledger/SKILL.md) and repository rules in [AGENTS.md](AGENTS.md).

## Quickstart

Every command accepts `--db <path>` (default `.ledger/ledger.db`) and outputs JSON.

**1. Initialize the database and open a ledger**

```sh
ledger init --db .ledger/ledger.db
ledger create --db .ledger/ledger.db --workflow wf_release --run run_01 --name main
```

`create` prints the new `ledger_id` (prefix `lg_`) with `status: "open"`.

**2. Seed node permissions**

```sh
ledger grant --db .ledger/ledger.db --ledger <ledger_id> --node planner --can-add-item --update-scope all --can-add-column
ledger grant --db .ledger/ledger.db --ledger <ledger_id> --node worker-1 --update-scope assigned
```

**3. Declare a typed custom column**

```sh
ledger add-column --db .ledger/ledger.db \
  --ledger <ledger_id> --actor node:planner --key col-1 \
  --json '{"key":"pr_url","label":"Pull Request","type":"url","description":"Link to the pull request","required_for_done":true}'
```

**4. Add work items in one atomic batch**

```sh
ledger add-items --db .ledger/ledger.db \
  --ledger <ledger_id> --actor node:planner --key batch-1 \
  --json '[{"title":"Verify SQLite triggers","assignee_node_id":"worker-1"}]'
```

**5. Transition status with optimistic locking and evidence**

```sh
ledger update-item --db .ledger/ledger.db \
  --ledger <ledger_id> --actor node:worker-1 --key step-1 \
  --item <item_id> \
  --json '{"expected_version":1,"set":{"status":"doing"}}'

ledger update-item --db .ledger/ledger.db \
  --ledger <ledger_id> --actor node:worker-1 --key step-2 \
  --item <item_id> \
  --json '{"expected_version":2,"set":{"status":"done","ext":{"pr_url":"https://example.com/pr/12"}},"note":"All 14 trigger tests pass"}'
```

**6. Read state, verify replay, and export for humans**

```sh
ledger read --db .ledger/ledger.db --ledger <ledger_id>
ledger replay --db .ledger/ledger.db --ledger <ledger_id>
ledger export --db .ledger/ledger.db --ledger <ledger_id> --format markdown --out ledger.md
ledger export --db .ledger/ledger.db --ledger <ledger_id> --format csv --out ledger.csv
```

`replay` reconstructs every item from `ledger_event` and exits `0` only when the replayed state matches `ledger_item` field for field. `export` renders a read-only Markdown table or RFC 4180 CSV to stdout or `--out <path>`.

## Command reference

| Command | Role |
| --- | --- |
| `ledger init` | Create the SQLite database and apply the 6-table schema and triggers |
| `ledger create` | Open a new ledger scoped to a workflow run |
| `ledger grant` | Seed per-node write permissions in `ledger_grant` |
| `ledger read` | Read ledger metadata, columns, active or archived items, and events |
| `ledger add-items` | Atomically add 1..N work items under one idempotent request |
| `ledger update-item` | Update fields, `ext`, `refs`, archive state, or append a note |
| `ledger add-column` | Declare a typed custom column (max 20 active per ledger) |
| `ledger update-column` | Update label, description, append enum options, or deprecate |
| `ledger close` | Close an open ledger (blocks new writes; replays existing retries) |
| `ledger replay` | Verify that replaying `ledger_event` matches `ledger_item` |
| `ledger export` | Export ledger state as human-readable `markdown` or RFC 4180 `csv` |

## Programmatic API

Embed the engine directly in Node.js (`>= 22.5`) orchestrators:

```js
const { LedgerStore } = require('@vanguard-lint/ledger');

const store = new LedgerStore('.ledger/ledger.db');
const { ledger_id } = store.createLedger({ workflow_id: 'wf_1', run_id: 'run_1' });
```

See [.vanguard/docs/design/ledger.md](.vanguard/docs/design/ledger.md) for the full schema, state machine, validation rules, and error codes.

## License

Apache-2.0. See [LICENSE](LICENSE).

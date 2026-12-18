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
  <a href=".vanguard/docs/principles/adversarial-evolution.md">PRINCIPLES</a>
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
- **Three room topologies** — `orchestrator` (1 leader + N TTL workers), `team` (N equal peers), and `council` (separation of powers: `planner`, `auditor`, `steward`, `worker` with `close_quorum` approval/veto).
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

Commands default to `--db .ledger/ledger.db` and print JSON (except `export` without `--out`).

**1. Open a ledger and grant nodes**

```sh
ledger init
ledger create --workflow wf_release --run run_01
ledger grant --ledger <id> --node planner --can-add-item --update-scope all --can-add-column
ledger grant --ledger <id> --node worker-1 --update-scope assigned
```

**2. Add items and update with optimistic locking**

```sh
ledger add-items --ledger <id> --actor node:planner --key b1 \
  --json '[{"title":"Verify SQLite triggers","assignee_node_id":"worker-1"}]'

ledger update-item --ledger <id> --actor node:worker-1 --key s1 --item <item_id> \
  --json '{"expected_version":1,"set":{"status":"doing"}}'
```

**3. Verify replay and export for humans**

```sh
ledger replay --ledger <id>
ledger export --ledger <id> --format markdown --out ledger.md
ledger export --ledger <id> --format csv --out ledger.csv
```

`replay` exits `0` only when replaying `ledger_event` matches `ledger_item` field for field.

### Separation of powers (`council` mode)

Use `--room-mode council` when no single agent should both plan and self-approve. It defaults to `planner`, `auditor`, `steward`, and `worker` with `close_quorum: ["planner","auditor"]`, or accepts custom capability-based roles via `--roles` (see [skills/ledger/SKILL.md](skills/ledger/SKILL.md)):

```sh
ledger create --workflow wf_release --run r1 --room-mode council \
  --roles '{"architect":{"max":1,"ttl":"infinite","caps":["add_item","add_column","broadcast","close_vote"]},"security":{"max":1,"ttl":"infinite","caps":["owner_column","reopen","note_any","broadcast","close_vote"]},"coder":{"max":4,"ttl":"bounded","caps":["self_claim","update_assigned"]}}' \
  --close-quorum '["architect","security"]'
```

## Command reference

| Command | Role |
| --- | --- |
| `ledger init` | Create the SQLite database and apply schema triggers |
| `ledger create` | Open a new ledger (`--room-mode orchestrator|team|council`, `--roles`, `--close-quorum`, `--columns-json`) |
| `ledger grant` | Seed per-node permissions in `ledger_grant` |
| `ledger join` | Claim a seat (`leader`, `planner`, `auditor`, `steward`, `worker`) and get `seat_secret` |
| `ledger renew` | Extend an active worker seat's TTL lease |
| `ledger release` | Release own seat, release a worker as leader/steward, or force-release as host |
| `ledger seats` | List active room seats (secrets are never shown) |
| `ledger close-vote` | Cast an append-only `approve` or `veto` vote for `council` close quorum |
| `ledger send` | Post an append-only message (`info`, `question`, `conflict`, `decision`) |
| `ledger inbox` | Pull unread messages after `--since-seq` |
| `ledger ack` | Mark message IDs as acknowledged for the calling node |
| `ledger watch` | Background listener: exits `0` with JSON as soon as a message arrives |
| `ledger read` | Read metadata, columns, items, and optional events |
| `ledger add-items` | Batch-add items in one idempotent request |
| `ledger update-item` | Update fields, `ext`, `refs`, archive state, or note |
| `ledger add-column` | Declare a typed custom column (max 20 active) |
| `ledger update-column` | Edit label/description, append options, or deprecate |
| `ledger close` | Close a ledger (blocks new writes; replays retries) |
| `ledger replay` | Verify `ledger_event` replay equals `ledger_item` |
| `ledger export` | Export ledger as `markdown` or RFC 4180 `csv` |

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

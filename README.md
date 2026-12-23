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
  <a href="#agent-templates">AGENT TEMPLATES</a>
  ·
  <a href="ROADMAP.md">ROADMAP</a>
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

Install the agent skill once so coding agents auto-discover `ledger` without manual prompting:

```sh
ledger skill install           # project (.agents/skills/ledger + .claude/skills/ledger if present)
ledger skill install --global  # user scope (~/.agents/skills/ledger)
ledger skill update            # sync latest skill & principles from GitHub (SHA-256 verified)
```

In a fresh sandbox, agents running `ledger --help` are directed to `ledger skill` (prints `SKILL.md` offline) and `ledger skill --principles`. Source files live at [skills/ledger/SKILL.md](skills/ledger/SKILL.md) and [.well-known/agent-skills/index.json](.well-known/agent-skills/index.json).

## Agent templates

- [Coordinator AGENTS.md](templates/coordinator/AGENTS.md) goes in the coordinator's own workspace. It covers planning, dependency checks, parallel dispatch, recovery and closure.
- [Project AGENTS.md](templates/project/AGENTS.md) goes at the target repository root. It gives every participant the same rules for claiming work, recording evidence and reviewing changes.
- [Supervisor AGENTS.md](templates/supervisor/AGENTS.md) defines the independent oversight role watching an orchestrator on the human's behalf (intent alignment, irreversible risk, evidence over narration, and escalation).

Copy either file from this checkout. If the destination already has instructions, merge the relevant sections and keep its project-specific rules. Keep private coordinator instructions outside the shared project directory.

```sh
# Set COORDINATOR_DIR and PROJECT_DIR to existing directories first.
cp -n templates/coordinator/AGENTS.md "${COORDINATOR_DIR:?}/AGENTS.md"
cp -n templates/project/AGENTS.md "${PROJECT_DIR:?}/AGENTS.md"
```

Use the same room and absolute database path across worktrees. Supply credentials separately for each seat. The templates describe operating rules for agents. Use your launcher and CI for automated enforcement.

## Quickstart

Commands default to `--db .ledger/ledger.db` and print JSON (except `--version` and `room export` without `--out`).

**1. Open a ledger and grant nodes**

```sh
ledger room init
ledger room create --workflow wf_release --run run_01
ledger seat grant --ledger <id> --node planner --can-add-item --update-scope all --can-add-column
ledger seat grant --ledger <id> --node worker-1 --update-scope assigned
```

**2. Add items and update with optimistic locking**

```sh
ledger item add --ledger <id> --actor node:planner --key b1 \
  --json '[{"title":"Verify SQLite triggers","assignee_node_id":"worker-1"}]'

ledger item update --ledger <id> --actor node:worker-1 --key s1 --item <item_id> \
  --json '{"expected_version":1,"set":{"status":"doing"}}'
```

**3. Verify replay and export for humans**

```sh
ledger room replay --ledger <id>
ledger room export --ledger <id> --format markdown --out ledger.md
ledger room export --ledger <id> --format csv --out ledger.csv
```

`room replay` exits `0` only when replaying `ledger_event` matches `ledger_item` field for field.

### Separation of powers (`council` mode)

Use `--room-mode council` when no single agent should both plan and self-approve. It defaults to `planner`, `auditor`, `steward`, and `worker` with `close_quorum: ["planner","auditor"]`, or accepts custom capability-based roles via `--roles` (see [skills/ledger/SKILL.md](skills/ledger/SKILL.md)):

```sh
ledger room create --workflow wf_release --run r1 --room-mode council \
  --roles '{"architect":{"max":1,"ttl":"infinite","caps":["add_item","add_column","broadcast","close_vote"]},"security":{"max":1,"ttl":"infinite","caps":["owner_column","reopen","note_any","broadcast","close_vote"]},"coder":{"max":4,"ttl":"bounded","caps":["self_claim","update_assigned"]}}' \
  --close-quorum '["architect","security"]'
```

## Command reference

Six core work groups plus `skill` (`ledger <group> --help` for flags; `--version` prints the version):

| Group | Subcommands | Role |
| --- | --- | --- |
| `ledger room` | `init`, `create`, `read`, `vote`, `close`, `replay`, `export` | Ledger lifecycle (`--max-wip-per-node`, `--max-reopens`), snapshots, close-quorum voting, replay, and Markdown/CSV export |
| `ledger seat` | `join`, `renew`, `release`, `list`, `sweep`, `grant` | Seat leases, TTL renewal, release, roster listing, append-only expired sweep, and per-node grants |
| `ledger item` | `get`, `add`, `update` | Single-item lookup, batch-add with `owned_paths` overlap check, and field/`ext`/`refs`/note updates |
| `ledger col` | `add`, `update` | Declare typed custom columns (max 20 active) and edit or deprecate them |
| `ledger msg` | `send`, `inbox`, `ack` | Append-only messaging (`info`, `question`, `conflict`, `decision`) and acks |
| `ledger watch` | *(top-level)* | Wake on new messages, `--until-items-done <codes|*>`, or ledger close |
| `ledger skill` | `show`, `check`, `install`, `update` | Print bundled `SKILL.md`/principles offline, check `ETag`/24h TTL freshness, install to `.agents/skills/`, or sync from GitHub |
| `ledger squad` | `spawn`, `status`, `logs`, `report`, `log`, `stop`, `resume` | Detached worker runner (`--runner opencode` by default, or `claude`) bound to `ledger.db` governance, report/re-arm loop, session resume with a handoff after a time limit, and zero-dep `log-search` raw event memory (`.vanguard/docs/design/squad.md`) |

Legacy flat commands remain supported as hidden backward-compatible aliases.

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

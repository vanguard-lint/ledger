---
name: ledger
description: Event-sourced SQLite work ledger for coordinating multi-agent workflows. Use when multiple agents or workflow nodes share a structured task list requiring idempotent writes, optimistic concurrency (`expected_version`), typed custom columns (`ext`), node-level permissions, and deterministic event replay.
---

# ledger

## What it is

Ledger replaces ad-hoc markdown task lists with a 6-table event-sourced SQLite store. Agents interact through five operations (`ledger_read`, `ledger_add_items`, `ledger_update_item`, `ledger_add_column`, `ledger_update_column`). All mutations append immutable rows to `ledger_event` and `ledger_request`.

## Roles

- **Coordinator / Planner node** (`can_add_item = 1`, `can_add_column = 1`, `update_scope = 'all'`): declares custom columns, seeds work items, assigns nodes, and archives obsolete items.
- **Worker node** (`update_scope = 'assigned'`): claims and transitions assigned items (`todo -> doing -> done | concern | blocked`), fills `ext` fields, attaches `refs`, and appends notes.
- **Reviewer node** (`can_add_column = 1`, `write_policy = 'owner'`): declares owner-only review columns and records review verdicts across any item without modifying worker-owned fields.
- **Read-only observer** (`update_scope = 'none'`): inspects current state and event history via `ledger_read`.

## Workflow

1. **Read current state first**: run `ledger read --ledger <id>` to inspect active columns, item codes, `version` numbers, and `required_for_done` columns before writing.
2. **Respect idempotency keys**: supply a deterministic `--key <idempotency_key>` per logical action and increment `--attempt` only on a new node execution attempt, never on a network retry of the same attempt.
3. **Pass `expected_version` on field edits**: every `ledger update-item` that sets `status`, `ext`, `refs`, `title`, `description`, `assignee_node_id`, `position`, or `archive` must include the item's current `expected_version`. On `version_conflict`, re-read the item and retry with the new version.
4. **Provide required notes**: transitioning into `blocked` or `concern`, or reopening from `done` or `concern` back to `doing`, requires a non-empty `note` (<= 4,000 chars).
5. **Satisfy completion gates**: before transitioning an item to `done` or `concern`, populate every active custom column marked `required_for_done: true`.
6. **Verify replay**: run `ledger replay --ledger <id>` after workflow completion to confirm `ledger_event` reproduces `ledger_item` identically.

## Guardrails

- Never write undeclared keys into `ext`; declare the column via `ledger add-column` first.
- Never combine `archive: true` with `set` fields in the same `ledger update-item` call.
- Never mutate `ledger_event` or `ledger_request` directly with SQL.
- Never coerce or fabricate evidence `refs`; pass only real file paths, line numbers, or `http://`/`https://` URLs.

## Quick reference

```sh
ledger init --db .ledger/ledger.db
ledger create --db .ledger/ledger.db --workflow <wf> --run <run> --room-mode orchestrator
ledger join --db .ledger/ledger.db --ledger <id> --node <node> --ttl 300
ledger seats --db .ledger/ledger.db --ledger <id>
ledger send --db .ledger/ledger.db --ledger <id> --secret <lsec_...> --to <node|*> --kind conflict --body "..."
ledger inbox --db .ledger/ledger.db --ledger <id> --secret <lsec_...> --since-seq 0
ledger ack --db .ledger/ledger.db --ledger <id> --secret <lsec_...> --ids <lm_1,lm_2>
ledger watch --db .ledger/ledger.db --ledger <id> --secret <lsec_...> --since-seq 0 --once --timeout 300
ledger renew --db .ledger/ledger.db --ledger <id> --secret <lsec_...> --ttl 300
ledger release --db .ledger/ledger.db --ledger <id> --secret <lsec_...>
ledger read --db .ledger/ledger.db --ledger <id>
ledger add-column --db .ledger/ledger.db --ledger <id> --secret <lsec_...> --key <key> --json '<col>'
ledger add-items --db .ledger/ledger.db --ledger <id> --secret <lsec_...> --key <key> --json '<items>'
ledger update-item --db .ledger/ledger.db --ledger <id> --secret <lsec_...> --key <key> --item <item_id> --json '<patch>'
ledger close --db .ledger/ledger.db --ledger <id>
ledger replay --db .ledger/ledger.db --ledger <id>
ledger export --db .ledger/ledger.db --ledger <id> --format markdown --out ledger.md
ledger export --db .ledger/ledger.db --ledger <id> --format csv --out ledger.csv
```

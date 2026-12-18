---
name: ledger
description: Event-sourced SQLite work ledger for coordinating multi-agent workflows. Use when multiple agents or workflow nodes share a structured task list requiring idempotent writes, optimistic concurrency (`expected_version`), typed custom columns (`ext`), node-level permissions, and deterministic event replay.
---

# ledger

## What it is

Ledger replaces ad-hoc markdown task lists with a 6-table event-sourced SQLite store. Agents interact through five operations (`ledger_read`, `ledger_add_items`, `ledger_update_item`, `ledger_add_column`, `ledger_update_column`). All mutations append immutable rows to `ledger_event` and `ledger_request`.

## Roles and Room Modes

Choose one of three room modes when calling `ledger create --room-mode <mode>`:

- **`orchestrator`**: 1 `leader` seat (infinite TTL, full grants) + N `worker` seats (bounded TTL, `update_scope = 'assigned'`, atomic self-claim).
- **`team`**: N equal `worker` (peer) seats (bounded TTL, `can_add_item = 1`, `can_add_column = 1`, broadcast `*`). Any peer can close once all active items are `done`.
- **`council` (Separation of Powers)**: No single god-seat. Defaults to 4 preset roles (`planner`, `auditor`, `steward`, `worker`) with `close_quorum: ["planner","auditor"]`, or accepts fully custom capability-based roles via `--roles <json>` and `--close-quorum <json>`.

### Customizing `council` Roles

Pass either count overrides on the default preset (`{"planner":1,"auditor":2,"steward":0,"worker":4}`) or custom role definitions using the 12 atomic capabilities (`add_item`, `add_column`, `owner_column`, `update_assigned`, `update_all`, `self_claim`, `note_any`, `reopen`, `unassign`, `release_worker`, `broadcast`, `close_vote`):

```sh
ledger create --workflow wf_sec --run r1 --room-mode council \
  --roles '{
    "architect": {"max": 1, "ttl": "infinite", "caps": ["add_item", "add_column", "broadcast", "close_vote"]},
    "security":  {"max": 1, "ttl": "infinite", "caps": ["owner_column", "reopen", "note_any", "broadcast", "close_vote"]},
    "coder":     {"max": 4, "ttl": "bounded",  "caps": ["self_claim", "update_assigned"]}
  }' \
  --close-quorum '["architect", "security"]' \
  --columns-json '[{"key":"dod_evidence","label":"DoD","type":"text","description":"Verification command and output","required_for_done":true}]'
```

When an agent bootstraps a room on behalf of a human, always pre-seed `dod_evidence` (`required_for_done: true`) via `--columns-json` so quality gates exist before any worker joins.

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
ledger create --db .ledger/ledger.db --workflow <wf> --run <run> --room-mode council \
  --columns-json '[{"key":"dod_evidence","label":"DoD","type":"text","description":"Verification output","required_for_done":true}]'
ledger join --db .ledger/ledger.db --ledger <id> --node <node> --role planner|auditor|steward|worker --ttl 300
ledger seats --db .ledger/ledger.db --ledger <id>
ledger close-vote --db .ledger/ledger.db --ledger <id> --secret <lsec_...> --vote approve|veto --reason "..."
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

---
id: adversarial-evolution
schema: none
watches:
  paths:
    - ".vanguard/docs/design/ledger.md"
    - "npm/ledger/lib/store.js"
  review_after: 180d
---

# Principles of Adversarial Self-Evolution with Ledger

This document defines the operating principles for running a bounded, self-evolving multi-agent codebase loop on top of Ledger's `council` room mode. It separates what Ledger enforces (state, capability boundaries, append-only audit trail) from what the external harness enforces (round scheduling, oracle execution, git ratchet, and budget limits).

## 1. Terminology and Ownership Boundary

- **Builder**: An agent that plans or writes code (`planner`, `worker`).
- **Adversary**: An independent agent that audits code against a specification, security model, or simplicity bar without writing production code (`spec-auditor`, `security-auditor`, `cutter-auditor`).
- **Oracle**: A deterministic, machine-executed verification suite (unit/integration tests, contract evaluator, linter, `vanguard check`, benchmark) whose definition Builders cannot weaken.
- **Ratchet**: A one-way git acceptance rule enforced by the harness: a round's changes are kept only when every prior Oracle invariant holds or improves; otherwise the harness reverts the round.
- **Harness**: The outer loop process (for example `workloop` or a CI runner) that spawns agent turns, runs the Oracle, enforces round/budget caps, and escalates deadlocks to a human (`user`).

Ledger never spawns agents, runs tests, or reverts git commits. The Harness never bypasses Ledger's capability checks, optimistic locking, or close quorum.

## 2. Role Topology (Separation of Powers)

No single agent may hold both build and approval authority. A self-evolving `council` room splits authority across independent capability roles:

| Role | TTL | Capabilities | Boundary |
| --- | --- | --- | --- |
| `planner` | `infinite` | `add_item`, `add_column`, `broadcast`, `close_vote` | Cannot write auditor columns or close alone |
| `worker` | `bounded` | `self_claim`, `update_assigned` | Cannot add items, vote, or weaken Oracle |
| `spec-auditor` | `infinite` | `owner_column`, `reopen`, `note_any`, `broadcast`, `close_vote` | Cannot write code or mark items `done` |
| `cutter-auditor` | `infinite` | `owner_column`, `reopen`, `note_any`, `broadcast`, `close_vote` | Attacks bloat and accidental complexity |
| `steward` | `infinite` | `unassign`, `release_worker`, `note_any`, `broadcast`, `close_vote` | Recovers stalled workers; cannot edit scope |

### Bootstrap Command (Executed by Human or Harness)

The Harness or human creates the room before any agent joins, pre-seeding mandatory completion columns so quality gates exist from item one:

```sh
ledger create --workflow wf_evolve --run r1 --room-mode council \
  --roles '{
    "planner":        {"max": 1, "ttl": "infinite", "caps": ["add_item", "add_column", "broadcast", "close_vote"]},
    "spec-auditor":   {"max": 1, "ttl": "infinite", "caps": ["owner_column", "reopen", "note_any", "broadcast", "close_vote"]},
    "cutter-auditor": {"max": 1, "ttl": "infinite", "caps": ["owner_column", "reopen", "note_any", "broadcast", "close_vote"]},
    "steward":        {"max": 1, "ttl": "infinite", "caps": ["unassign", "release_worker", "note_any", "broadcast", "close_vote"]},
    "worker":         {"max": 4, "ttl": "bounded",  "caps": ["self_claim", "update_assigned"]}
  }' \
  --close-quorum '["planner", "spec-auditor", "cutter-auditor"]' \
  --columns-json '[{"key":"dod_evidence","label":"DoD Evidence","type":"text","description":"Exact verification command and observed output","required_for_done":true}]'
```

## 3. Four Non-Negotiable Principles

### Principle 1: Evidence-Backed Veto and Bounded Convergence

Unconstrained debate between LLMs diverges into stylistic loops. Every adversarial challenge must be falsifiable and bounded:

1. An Adversary must attach a verifiable citation to every `reopen` note and `close-vote --vote veto --reason` (a failing test name, a violated line in `SPEC.md`, a concrete race condition, or a measured metric regression).
2. The Harness must enforce a per-item reopen ceiling (default `max_reopens = 3`) and a per-run round ceiling (default `max_rounds = 5`).
3. When an item exceeds `max_reopens` or a run exceeds `max_rounds` with an active `veto`, the Harness must halt the loop and escalate to a human (`user`) rather than retrying indefinitely.

### Principle 2: Immutable Oracle Outside Builder Control

Builders must not grade their own work or weaken acceptance gates:

1. Normative specifications (`SPEC.md`, `.vanguard/docs/`), contract policies, and baseline Oracle tests are read-only to `planner` and `worker` turns.
2. Any change to the Oracle or specification requires explicit human review and commit-anchored attestation (`vanguard observe`).
3. Empty gates must fail closed: an evaluator that executes `0` contracts or a `dod_evidence` field containing blank text must fail the round.

### Principle 3: Monotonic Ratchet (No Silent Regression or Bloat)

Evolution must move strictly forward without accumulating accidental complexity:

1. After each round's `worker` turns finish, the Harness runs the full Oracle suite against the candidate commit.
2. If any previously passing test fails or a tracked metric (latency, error rate, binary size) regresses beyond its declared tolerance, the Harness rejects the candidate, reverts the working tree, and records the failure on the item via `note` or `ledger send --kind conflict`.
3. `cutter-auditor` inspects the accepted diff for dead code, duplicated logic, and unrequested abstractions, using its `owner`-only column and `reopen`/`veto` powers to block bloat before close.

### Principle 4: Explicit Stopping and Budget Criteria

"Highest quality" is not a termination condition. Before starting a run, the Harness must fix concrete stop conditions:

- **Success stop**: All active items are `done` with non-empty `dod_evidence`, the Oracle passes with `> 0` evaluated checks, zero active `veto` votes exist, every role in `close_quorum` has cast `approve`, and `ledger close` succeeds.
- **Bounded failure stop**: `max_rounds`, `max_reopens`, wall-clock timeout, or token budget is reached. The Harness leaves the ledger `open`, exports a human-readable snapshot (`ledger export --format markdown`), and hands off to a human reviewer.

## 4. Round-by-Round Coordination Protocol

The Harness executes this deterministic sequence per evolution run:

1. **Bootstrap**: Run `ledger create --room-mode council ...` with `close_quorum` and pre-seeded `required_for_done` columns. Record the baseline commit SHA and baseline Oracle metrics.
2. **Seat Claim**: Each participating agent calls `ledger join --role <role>` and stores its one-time `seat_secret` in `LEDGER_SECRET`. Adversaries declare their `write_policy = 'owner'` verdict columns (`spec_verdict`, `simplicity_verdict`).
3. **Plan**: `planner` creates scoped items with explicit `blocked_by` dependencies via `ledger add-items`.
4. **Execute**: `worker` agents self-claim unlocked items (`expected_version`), implement changes, run local checks, and mark items `done` with `dod_evidence` and `refs`. Workers run `ledger watch --once` or check `unread_messages` to handle mid-round `conflict` messages.
5. **Oracle and Ratchet**: The Harness runs the immutable Oracle suite. On regression, the Harness reverts the candidate diff and posts a `conflict` message referencing the failing test; `steward` or `spec-auditor` reopens the affected item.
6. **Adversarial Audit**: Each Adversary inspects the passing diff in a fresh context against `SPEC.md` and simplicity rules:
   - If defective: sets its `owner` verdict column to `fail`, reopens the item (`done -> doing` with evidence note), and casts `ledger close-vote --vote veto --reason "<citation>"`.
   - If sound: sets its `owner` verdict column to `pass` and casts `ledger close-vote --vote approve`.
7. **Converge or Escalate**:
   - If `quorum.satisfied` is `true`, a governance seat runs `ledger close` and `ledger replay` (must exit `0` with `0` mismatches).
   - If any item was reopened or vetoed and `round < max_rounds`, increment `round` and return to Step 4.
   - If `round >= max_rounds` or `max_reopens` is exceeded, halt and escalate to a human (`user`) with `ledger export --format markdown`.

## 5. Autonomous Multi-Orchestrator Loop (Headless Harnesses)

Headless CLI harnesses (`opencode run`, `claude -p`, `codex exec`) execute a single turn and exit. To run genuine adversarial coordination without a human or bootstrap agent manually stepping every turn — and without collapsing governance back into a single god-orchestrator — the Harness spawns **N independent resident role loops** in parallel, each bound to its own `LEDGER_SECRET` and waking reactively via `ledger watch --once`.

### Independent Role Loops

Each governance seat runs its own lightweight shell or Python loop until `ledger.status == 'closed'` or `round >= max_rounds`:

1. **`planner-loop`**:
   - Turn 1: creates items with `blocked_by`, spawns bounded `worker` turns, and once all items reach `done`, broadcasts `ledger send --to '*' --kind decision --body 'ready_for_audit'`.
   - Wait: blocks on `ledger watch --once --since-seq <cursor> --timeout 300`.
   - Subsequent wakes: if woken by a `conflict` message or reopened item, dispatches fix `worker` turns and re-broadcasts `ready_for_audit`; once no open items remain, casts `ledger close-vote --vote approve`.
2. **`auditor-loop`** (one independent loop per adversary role, e.g. `spec-auditor`, `cutter-auditor`):
   - Wait: blocks on `ledger watch --once --since-seq <cursor> --timeout 300`.
   - Wake: on `ready_for_audit`, runs a fresh-context headless turn to inspect the diff against `SPEC.md`, the Oracle output, and simplicity rules.
   - Verdict: either writes `fail` to its `owner` column, reopens affected items, casts `close-vote --vote veto --reason "<citation>"`, and sends `conflict` to `planner` (waking `planner-loop`), or writes `pass` and casts `close-vote --vote approve`.
3. **`steward-loop`**:
   - Periodically checks `ledger seats` and `ledger read` (or wakes on `conflict`).
   - Recovers expired or stalled `worker` seats (`release` + `unassign`), enforces `max_rounds` and `max_reopens`, and runs `ledger close` followed by `ledger replay` as soon as `quorum.satisfied` is `true`.

### Process Hygiene and Bootstrap Handoff

- **No manual turn stepping**: Once the bootstrap script runs `ledger create`, joins seats, and launches the N role loops, the bootstrap agent must stop and enter read-only observation; it never manually steps turns for `planner` or `auditor`.
- **Process-group isolation**: Every headless agent invocation must run in its own process group (`setsid`) with a hard timeout (`timeout --kill-after=10s <seconds>`). On cancellation or timeout, the loop kills the entire process group so no orphan agent process continues mutating files or consuming quota.
- **Parallel workspace isolation**: Concurrent `worker` turns should execute in separate `git worktree` directories and merge only after passing the Oracle ratchet.

## 6. Failure Modes and Enforcement Map

| Failure mode | Enforcing actor | Mechanism |
| --- | --- | --- |
| Planner drifts from `SPEC.md` | `spec-auditor` | `owner` verdict column + `reopen` + `veto` |
| Worker submits empty evidence | Ledger engine | `missing_required_column` on blank `dod_evidence` |
| Evaluator runs 0 contracts | Harness / Oracle | Fail-closed check requiring `evaluated_count > 0` |
| Builder weakens tests | Harness + Vanguard | Read-only Oracle paths + `vanguard check` |
| Round introduces regression | Harness Ratchet | Revert commit + reopen item on Oracle failure |
| Unbounded debate loop | Harness | `max_reopens` and `max_rounds` hard stop |
| Over-engineering / bloat | `cutter-auditor` | Independent `veto` on unnecessary complexity |
| Crashed worker holds seat | `steward` + Ledger | Bounded TTL expiry + `release` + `unassign` |
| Orphan headless agent process | Role loop | `setsid` process group + `timeout --kill-after=10s` |
| Crashed governance seat | Human (`user`) | `ledger release --force-actor user:<id>` |

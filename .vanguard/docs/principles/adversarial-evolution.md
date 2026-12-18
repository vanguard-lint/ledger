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

This protocol governs **unattended, autonomous multi-orchestrator runs** on top of Ledger's `council` room mode. Operator or bootstrap intervention is restricted exclusively to initial configuration and launching the N orchestrator processes (plus crash cleanup/restart or post-escalation human review after a hard stop). Once the N orchestrator processes start, no external actor steps turns, relays messages, or executes branch work manually.

## 1. Terminology and Ownership Boundary

- **Orchestrator process**: A standalone, long-lived branch process (for example `planner`, `spec-auditor`, `cutter-auditor`, `steward`) holding its own `LEDGER_SECRET`, waking via `ledger watch --once`, and autonomously spawning and managing its own subagent/worker pool strictly within its branch's `caps` and budget.
- **Builder**: A planning or implementation participant (`planner` and its spawned `worker` subagents).
- **Adversary**: An independent auditing participant (`spec-auditor`, `cutter-auditor`, and any read-only checker/scanner subagents they spawn) that challenges Builder output without modifying production code.
- **Oracle**: A deterministic, machine-executed verification suite (tests, contract evaluator, linter, `vanguard check`, benchmark) whose definition Builders cannot weaken.
- **Ratchet**: A one-way git acceptance rule: a round's diff is kept only when every prior Oracle invariant holds or improves; otherwise the candidate diff is reverted.
- **Bootstrap**: The one-time setup script or operator action that configures the room, creates the ledger, launches the N orchestrator processes, and then exits or switches to read-only observation.

Ledger enforces state, capability boundaries, optimistic locking, and close quorum. Each orchestrator process owns its own subagent lifecycle and turn execution within its `caps`.

## 2. Role Topology (Separation of Powers)

No single orchestrator process may hold both build and approval authority. A `council` room splits authority across independent capability roles:

| Role | TTL | Capabilities | Subagent scope |
| --- | --- | --- | --- |
| `planner` | `infinite` | `add_item`, `add_column`, `broadcast`, `close_vote` | Spawns and manages bounded `worker` builders |
| `worker` | `bounded` | `self_claim`, `update_assigned` | Leaf executor; spawns no governance roles |
| `spec-auditor` | `infinite` | `owner_column`, `reopen`, `note_any`, `broadcast`, `close_vote` | May spawn read-only spec/test checkers |
| `cutter-auditor` | `infinite` | `owner_column`, `reopen`, `note_any`, `broadcast`, `close_vote` | May spawn read-only complexity scanners |
| `steward` | `infinite` | `unassign`, `release_worker`, `note_any`, `broadcast`, `close_vote` | Recovers stalled workers; closes on quorum |

### Bootstrap Command (Sole Pre-Run Intervention)

The operator or bootstrap script runs `ledger room create` once before launching the N orchestrator processes, pre-seeding mandatory completion columns so quality gates exist from item one:

```sh
ledger room create --workflow wf_evolve --run r1 --room-mode council \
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

1. An Adversary must attach a verifiable citation to every `reopen` note and `ledger room vote --vote veto --reason` (a failing test name, a violated line in `SPEC.md`, a concrete race condition, or a measured metric regression).
2. `steward` enforces a per-item reopen ceiling (default `max_reopens = 3`) and a per-run round ceiling (default `max_rounds = 5`).
3. When an item exceeds `max_reopens` or a run exceeds `max_rounds` with an active `veto`, `steward` halts the room, exports a snapshot (`ledger room export --format markdown`), and escalates to a human (`user`).

### Principle 2: Immutable, Blind-Spot-Free Oracle Outside Builder Control

Builders must not grade their own work or weaken acceptance gates:

1. Normative specifications (`SPEC.md`, `.vanguard/docs/`), contract policies, and baseline Oracle tests are read-only to `planner` and `worker` processes.
2. Any change to the Oracle or specification requires explicit human review and commit-anchored attestation (`vanguard observe`).
3. Empty gates must fail closed: an evaluator executing `0` contracts or a `dod_evidence` field containing blank text fails the round.
4. Human-obvious invariants must be encoded as deterministic Oracle checks before launch (for example: UTF-8 encoding and language diacritic ratio for natural-language deliverables, anti-filler thresholds, and clean build output). Anything omitted from the Oracle is a shared blind spot that all branches will pass.

### Principle 3: Monotonic Ratchet (No Silent Regression or Bloat)

Evolution must move strictly forward without accumulating accidental complexity:

1. Before broadcasting `ready_for_audit`, `planner` runs the immutable Oracle suite against the candidate commit.
2. If any previously passing test fails or a tracked metric regresses beyond its declared tolerance, `planner` reverts the candidate diff and re-dispatches its `worker` pool rather than submitting a regression to audit.
3. `cutter-auditor` inspects the passing diff for dead code, duplicated logic, and unrequested abstractions, using its `owner`-only column and `reopen`/`veto` powers to block bloat before close.

### Principle 4: Explicit Stopping and Budget Criteria

Before launch, the Bootstrap configuration must fix concrete stop conditions:

- **Success stop**: All active deliverable items are `done` with non-empty `dod_evidence`, the Oracle passes with `> 0` evaluated checks, zero active `veto` votes exist, every role in `close_quorum` has cast `approve`, and `steward` completes `ledger room close` and `ledger room replay` (exit `0`, `0` mismatches).
- **Bounded failure stop**: `max_rounds`, `max_reopens`, wall-clock timeout, or token budget is reached. `steward` leaves the ledger `open`, exports `ledger room export --format markdown`, and hands off to a human reviewer.

## 4. Bootstrap and Launch Contract

The operator or bootstrap script executes exactly three steps, then withdraws:

1. **Configure**: Run `ledger room create --room-mode council ...` with `role_limits`, `close_quorum`, pre-seeded `required_for_done` columns, and baseline commit/Oracle metrics.
2. **Launch N Orchestrator Processes**: Start all governance orchestrators concurrently (`planner`, `spec-auditor`, `cutter-auditor`, `steward`) as independent OS processes. Each process calls `ledger seat join --role <role>` to claim its seat and isolate its `LEDGER_SECRET`.
3. **Withdraw**: After launching the N processes, the bootstrap agent exits or enters read-only observation (`ledger room read`, `ledger seat list`, `ledger room export`). It must never manually trigger individual turns or relay messages between branches. Operator intervention resumes only to kill/restart a crashed orchestrator process or resolve a human escalation after a hard stop.

## 5. Autonomous Multi-Orchestrator Execution

Headless CLI harnesses (`opencode run`, `claude -p`, `codex exec`) execute a single turn and exit. Each launched orchestrator process therefore runs its own resident loop until `ledger.status == 'closed'` or a hard stop triggers, and **independently spawns and manages its own subagent pool strictly within its branch's `caps` and budget**:

1. **Round 0 (Scope & Assumption Challenge — mandatory on underspecified briefs)**:
   - Before dispatching bulk `worker` production, `planner` publishes its plan, scope targets, and assumptions via `ledger msg send --to '*' --kind decision`.
   - `spec-auditor` challenges weak assumptions or artificially low ceilings immediately via `conflict` before workers burn budget optimizing a low bar.
2. **`planner` process**:
   - Creates deliverable items with `blocked_by`, spawns and manages its own bounded `worker` subagents (each joining a `worker` seat with TTL and renewing via `ledger seat renew` on tasks exceeding 20 minutes).
   - Enforces **mid-round checkpoints**: on large deliverables, workers must run the Oracle build/metric check per milestone (each chapter or 25–30% increment) rather than waiting until final turn.
   - Runs the Oracle ratchet and, once all items reach `done`, broadcasts `ledger msg send --to '*' --kind decision --body 'ready_for_audit'`.
   - Wait: blocks on `ledger watch --once --since-seq <cursor> --until-items-done '*' --timeout 300` (never by querying SQLite directly).
   - Wake: on a `conflict` message or reopened item, dispatches fix `worker` subagents, re-runs the Oracle ratchet, and re-broadcasts `ready_for_audit`. When all items are `done` and verified, casts `ledger room vote --vote approve`.
3. **`auditor` processes** (one independent process per adversary role, such as `spec-auditor` and `cutter-auditor`):
   - Startup: declares its `write_policy = 'owner'` verdict column (`spec_verdict`, `simplicity_verdict`). Auditors must not create `todo` meta-items for their own audit work; governance state belongs in `owner` verdict columns, `ledger room vote`, and `msg` records so `ledger_item` tracks deliverables only.
   - Wait: blocks on `ledger watch --once --since-seq <cursor> --until-items-done '*' --timeout 300`.
   - Wake: on `ready_for_audit` or `items_done`, runs a fresh-context audit and may spawn read-only checker/scanner subagents within its own budget (never mutating production code or `worker` seats).
   - Verdict: either stamps `fail` in its `owner` column, reopens defective items (`done -> doing` with citation note), casts `ledger room vote --vote veto --reason "<citation>"`, and sends `conflict` to `planner`, or stamps `pass` and casts `ledger room vote --vote approve`.
4. **`steward` process**:
   - Monitors `ledger seat list` and `ledger room read` (and wakes via `ledger watch --once`).
   - Recovers expired or stalled `worker` seats (`ledger seat release` + unassign), enforces `max_rounds` and `max_reopens`, and runs `ledger room close` followed by `ledger room replay` as soon as `quorum.satisfied` is `true`.

### Process Hygiene

- **Process-group isolation**: Every spawned subagent or headless turn must run in its own process group (`setsid`) under a hard timeout (`timeout --kill-after=10s <seconds>`). On timeout or cancellation, the owning orchestrator process kills the entire process group so no orphan process mutates files or burns quota.
- **Parallel workspace isolation**: Concurrent `worker` subagents spawned by `planner` execute in separate `git worktree` directories and merge only after passing the Oracle ratchet.

## 6. Failure Modes and Enforcement Map

| Failure mode | Enforcing actor | Mechanism |
| --- | --- | --- |
| Weak scope or easy ceiling on vague brief | `spec-auditor` | Round 0 assumption challenge via `conflict` before production |
| Planner drifts from `SPEC.md` | `spec-auditor` | `owner` verdict column + `reopen` + `veto` |
| Worker submits empty evidence | Ledger engine | `missing_required_column` on blank `dod_evidence` |
| Rubric blind spot (e.g. missing diacritics) | Bootstrap / Oracle | Deterministic format/language check encoded in Oracle |
| Evaluator runs 0 contracts | Oracle / `planner` | Fail-closed check requiring `evaluated_count > 0` |
| Builder weakens tests | Read-only Oracle + Vanguard | Immutable Oracle paths + `vanguard check` |
| Round introduces regression | `planner` Ratchet | Revert candidate diff before `ready_for_audit` |
| Late failure after long silent run | `planner` + workers | Mid-round Oracle checkpoint per milestone |
| Auditor meta-item blocks `room close` | `auditor` | Deliverables-only `ledger_item`; verdicts in `owner` column |
| Unbounded debate loop | `steward` | `max_reopens` and `max_rounds` hard stop |
| Over-engineering / bloat | `cutter-auditor` | Independent `veto` on unnecessary complexity |
| Crashed worker holds seat | `steward` + Ledger | Bounded TTL expiry + `seat release` + `unassign` |
| Orphan subagent process | Owning orchestrator | `setsid` process group + `timeout --kill-after=10s` |
| Crashed governance process | Human (`user`) | `ledger seat release --force-actor user:<id>` + restart |

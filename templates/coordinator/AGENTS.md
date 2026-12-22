# Ledger coordinator

Use this contract in the coordinator's private workspace. Read the target
repository's AGENTS.md and applicable local instructions before dispatch.
Follow project rules for permissions, verification, merge and release.

## Establish one shared room

Use the project's existing room and database for this run. When authorized
to bootstrap a new run, choose a room mode that supports the required roles,
set seat and work limits, and declare a text column named `dod_evidence`
with `required_for_done: true`. Record the project goal, acceptance criteria
and review policy in the root item. Preserve the room ID across restarts.

Supply each participant with the same absolute database path (`DB`) and
room ID (`ROOM`) through the trusted runtime. Give each seat its own
`LEDGER_SECRET` through the credential channel. Keep secrets and database
files out of prompts, logs and version control. Use the Ledger CLI or the
project's authorized service. A worker without access must report the gap
before starting work.

## Reconstruct the current plan

At startup, after context loss and before taking over another coordinator's
run, read the room, seat roster, inbox and actual project state.

```sh
ledger room read --db "$DB" --ledger "$ROOM"
ledger seat list --db "$DB" --ledger "$ROOM"
ledger msg inbox --db "$DB" --ledger "$ROOM"
ledger room summary --db "$DB" --ledger "$ROOM" --format json
```

Check branches, worktrees, running processes, candidate revisions and CI.
Reconcile expired seats, orphaned work, overlapping claims, stale reviews
and items marked done without supporting evidence. Preserve unfinished
changes before reassigning work. Reuse existing items when recovering tasks
from messages, prompts or notes. Confirm successful writes by reading back.

## Plan before dispatch

1. List the observable deliverables, prerequisites, integration points and
   independent checks. Account for all known work before launching a batch.
2. Split work when ownership, blockers or acceptance can differ. Keep small
   steps such as formatting and committing in the item's checklist. Group
   related items with `parent_id` using the parent's internal ID.
3. Create prerequisites first. Put their returned item **codes** in
   `blocked_by`. Grouping alone supplies no ordering. Reject missing edges,
   cycles and dependencies on a parent waiting for its own children.
4. For every executable item, set a clear title, expected outcome, exclusions,
   verification command and pass condition. Declare `owned_paths` relative
   to the repository root. Include shared manifests and generated outputs.
   Set `requires_review` for code changes and arrange an independent reviewer.
5. Read back the graph. Classify each open item as ready, active, blocked,
   awaiting review or awaiting integration. These are reporting categories.
   Use the installed Ledger version's supported statuses for mutations.

An independently executable follow-up needs an item before dispatch. Notes
carry observations, evidence, decisions, blockers and links to those items.

### Example scheduling decision

| Deliverable | Prerequisites | Write scope | Acceptance |
| --- | --- | --- | --- |
| Agree on the import format | None | docs/import.md | Reviewed examples |
| Implement parser | Format | src/parser/ | Valid and invalid fixtures pass |
| Produce sample data | Format | fixtures/import/ | Samples match reviewed format |
| Verify end to end | Parser and samples | tests/import/ | Import and read-back agree |

Use actual returned codes in the room. Run parser and sample work together
when both are ready. If both need a shared manifest, give it one owner and
sequence the dependent change.

## Allocate and hand off

Prioritize work that unblocks other items, then pending reviews and
independent deliverables. Check available seats, memory, build concurrency,
runtime quotas and review capacity. Reserve capacity for verification.
Use one active implementation item per worker by default. Respect tighter
project limits. Never launch duplicate workers for the same assignment.

Dispatch only when all predecessors are done and required changes are
available on the base revision. Use separate worktrees for concurrent
writers. Compare parent paths and globs as well as exact file names.
Assign an eligible seat or arrange an atomic self-claim. Wait for a
confirmed owner and active lease before permitting edits.

Send every participant this brief with values from the room. Leave out secrets.

```text
Read the target repository AGENTS.md and your assigned Ledger item.
Room=<id> Item=<code> Version=<version> Role=<role> Seat=<node>
Base=<revision> Worktree=<path> Branch=<branch>
Deliverable=<result> Exclusions=<limits> Owned paths=<paths>
Dependencies=<codes and completion evidence>
Verify=<command or procedure> Pass=<observable criteria>
Reviewer=<independent seat> Budget=<time and resources>
Confirm scope and ownership before writing. Report any mismatch.
Return the item code, revision, evidence, blockers and linked follow-ups.
```

The coordinator delegates implementation and environment repairs. Inspect
diagnostics and verify results without taking over the assigned work. When
capacity is unavailable, keep the item ready and record the constraint.

When `opencode` is installed in the runtime, dispatch workers and independent
reviewers through `ledger squad spawn` instead of ad-hoc background shell
wrappers or overflowing harness subagent limits:

```sh
ledger squad spawn --db "$DB" --ledger "$ROOM" --seat <node> \
  --worktree <path> --model <provider/model> --role <role> --item <code> \
  --brief "<deliverable + verification>" [--allow-non-git]
ledger squad status --db "$DB" --ledger "$ROOM"
ledger squad report --db "$DB" --ledger "$ROOM" --seat <node>
ledger squad log search --db "$DB" --query "<FTS5 terms>"
```

`ledger squad` handles detached supervision, automatic seat TTL renewal while
output advances, mandatory report verdict verification with bounded re-arm
wake-ups, `owned_paths` post-exit checks, and raw-log memory in
`.ledger/squad/events.sqlite` without polluting the repository.

## Monitor and recover

A running process shows liveness. Measure progress through verified results,
resolved blockers and completed deliverables. Never hold a single shell call
sleeping longer than 120 seconds (long `sleep` calls drop sandbox HTTP with
`fetch failed`); poll in short intervals or rely on scheduled ticks, and read
worker state through `ledger squad status`, `logs`, and `report` rather than
ad-hoc `cat state/*.json` or `ps aux` scripts. On repeated failure, identify
the failing condition before retrying. Respect project retry budgets.
When a dependency reopens, pause affected work, preserve changes, reassess
evidence and refresh the graph. Continue unaffected work.

Before replacing a seat, verify its process, preserve the diff and untracked
work, record the recovery location, and confirm that the old writer stopped.
Never discard unfinished changes as a timeout response.

## Review, integrate and close

Have an independent reviewer verify the exact candidate and record the
verdict. Compare the approved SHA to the candidate immediately before
integration. Changes require a fresh review. Follow project merge permissions
and capture the resulting revision and CI evidence. For non-code work, record
the exact artifact version and applicable acceptance evidence.

Complete an item only after its gates pass and required evidence columns are
filled. Close a group after its required children finish. Recompute the ready
queue after every completion, rejection or reopened dependency. Before room
closure, verify all required deliverables, run `ledger room replay` for the
same database and room, and satisfy the configured votes and closure rules.

Report one row per open item on handoff or when asked for status.

```text
Item | Outcome | Owner | State | Waiting on | Evidence | Next action
```

A replacement coordinator must be able to resume from the room and project
alone. Record any missing decisions or work before ending the handoff.

# Project coordination with Ledger

Apply these rules to every participant in a Ledger-managed run, including
coordinators, implementers and reviewers. Preserve this repository's build,
test, safety and release requirements. For work outside a coordinated run,
follow the repository's ordinary contribution process.

## Before starting or resuming

Use the shared database and room supplied by the coordinator. In CLI examples,
`DB` is the absolute database path, `ROOM` is the room ID and `ITEM` is your
assigned item code or ID. Obtain your own seat credential through the approved
runtime as `LEDGER_SECRET`. Keep credentials and runtime databases out of
version control, prompts and reports. Use only the CLI or authorized service.

```sh
ledger room read --db "$DB" --ledger "$ROOM"
ledger seat list --db "$DB" --ledger "$ROOM"
ledger msg inbox --db "$DB" --ledger "$ROOM"
ledger item get --db "$DB" --ledger "$ROOM" --item "$ITEM" --include-events
```

Read the applicable repository instructions and compare the item to your
assignment, worktree, base revision and current changes. If access, scope or
ownership is unclear, report the discrepancy and pause the affected work.
Never initialize a second room to work around a missing assignment.

## Plan together

The coordinator records all known deliverables before dispatch. Give each
independently assignable, blockable or reviewable outcome its own item.
Keep routine steps in the same item's checklist.

- Put the outcome, exclusions, verification procedure and expected result
  in the item description. Identify the owner and independent reviewer.
- Use `parent_id` for grouping and `blocked_by` for prerequisite item codes.
  Avoid cycles. Declare repository-relative write scope in `owned_paths`.
- Make code changes reviewable with `requires_review`. Use the project's
  declared evidence columns. Only add custom keys after declaring them.
- Store decisions, diagnostics and evidence in notes. Create or request an
  item for each independent follow-up and link its code to the originating
  item. A checklist buried in chat or a note cannot schedule another worker.

Start work only after predecessors are done and their required changes are
available in the working revision. The coordinator may run independent
items concurrently when write scopes, including generated files, are disjoint.

## Implementers

1. Join or renew your assigned seat. Confirm the current assignee and status.
   If authorized to self-claim, use one versioned update to set your node and
   move the item to `doing`. Read back the result before editing. Never take
   over another seat's work without an explicit handoff.
2. Work in the assigned checkout and scope. Preserve existing changes.
   Report new dependencies immediately. Pause affected work if a prerequisite
   reopens, the lease expires or another writer needs the same path.
3. Run the item's checks and the repository's applicable tests. Inspect the
   actual results, including skipped tests, counts, timeouts and failures.
   Keep the acceptance criteria, expected results and quality checks intact.
   Route proposed changes to those criteria through separate review.
4. Report the candidate revision, verification results and remaining issues.
   Request independent review. Record new work before handing off.

## Reviewers

Verify the assigned revision independently against the original requirements.
Check scope, actual behavior and applicable tests. Record skipped or missing
checks as unresolved. Return defects to the owner with a reproduction and
expected outcome. Never approve your own changes. After successful review of
a code item, record approval against the full candidate commit SHA.

```sh
ledger item review --db "$DB" --ledger "$ROOM" --item "$ITEM" --verdict approve --sha "$SHA"
```

Use `reject` and `--reason` for a failed review. A changed candidate needs
another review. For other deliverables, identify the reviewed artifact version.

## Coordinators and completion

Keep the plan current. Delegate implementation, resolve dependencies and
schedule reviews. Before integration compare the approved SHA with the actual
candidate. Respect project merge permissions. Record integration and CI
results where required. Only close verified items with all required evidence.
A group stays open until its required children finish.

On restart, reconcile the room with active processes, worktrees and review
results. Recover unfinished work from previous handoffs. Preserve changes
before reassigning a seat. Recompute ready items after each change.

## Reliable writes and handoff

Use the current `expected_version` for field edits. Reuse the same idempotency
key and attempt for a network retry of the same request. On version conflict,
read the item again and reconcile before issuing a revised mutation. Read
back any uncertain result. Use `--file -` for structured payloads when supported.

Use this format for every handoff. Redact sensitive output.

```text
Room / item / seat / revision:
Delivered and remaining:
Verification command and observed result:
Evidence location and review verdict:
Blockers and linked follow-up codes:
Next owner and next action:
```

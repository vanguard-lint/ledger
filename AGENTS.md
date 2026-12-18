# AGENTS.md

Ledger is an event-sourced SQLite work ledger for multi-agent workflows, implemented as a zero-dependency Node.js package (`@vanguard-lint/ledger`) governed by `vanguard-spec`.

Normative design: `.vanguard/docs/design/ledger.md`. Engine contract: `.vanguard/docs/modules/engine.md`.

## Commands

- Run tests: `node --test npm/ledger/test/ledger.test.js`
- Initialize DB: `node npm/ledger/bin/ledger.js init --db <path>`
- Check spec freshness: `vanguard check --format json`
- Check spec freshness with test binding: `vanguard check --format json --run-bindings`

## Invariants

- The server must open every write transaction with `BEGIN IMMEDIATE` before any read used to decide the write.
- The server must never execute `INSERT OR REPLACE` on any ledger table.
- `ledger_event` and `ledger_request` are immutable and append-only; SQLite triggers enforce this at the database layer.
- Every `ledger_request` row must be inserted with its finalized `response` (`NOT NULL`); never insert a placeholder and update later.
- Never hard-delete items or columns; use `archived_at` for items and `deprecated_at` for columns so event replay always matches `ledger_item`.
- Never silently coerce `ext` column values; reject type mismatches with `invalid_ext_value`.
- Never hand-edit `.vanguard/vanguard.lock` or run `vanguard observe` autonomously. An agent may run `vanguard observe <doc-id>` only after explicit human approval for that specific invocation.

## Working Rules

- Spec first: update `.vanguard/docs/design/ledger.md` or `.vanguard/docs/modules/engine.md` before changing implementation code.
- Keep `npm/ledger/` zero-dependency using Node.js `>= 22.5` built-ins (`node:sqlite`, `node:crypto`, `node:fs`, `node:path`, `node:test`).
- Before declaring a task done, run `node --test npm/ledger/test/ledger.test.js` and `vanguard check --format json`, and report exact exit codes.

## Boundaries

- Ask first: adding external npm dependencies, changing the SQLite DDL or trigger set, changing canonical error code names, or changing the 5-tool contract.
- Never commit `.ledger/` runtime databases, secrets, or unanonymized user data.

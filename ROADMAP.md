# Release Plan & Roadmap

This document defines how `@vanguard-lint/ledger` evolves from `v0.5.0` to `v1.0.0` without losing its zero-dependency simplicity.

## Core Architectural Invariants (Never Broken)

1. **Progressive complexity (opt-in only)**: Small teams (2–20 agents) on a laptop or air-gapped sandbox always stay on one package (`@vanguard-lint/ledger`), zero external dependencies, and one SQLite file (`.ledger/ledger.db`). Every scaling feature is strictly opt-in.
2. **Append-only audit trail**: History in `ledger_event`, `ledger_request`, `ledger_message`, `ledger_close_vote`, and `ledger_seat` is never deleted. Maintenance operations (`seat sweep`, `seat retire`) only mark soft timestamps.
3. **One minor release at a time**: Never jump multiple versions ahead on paper. Each minor version must be validated in at least one real multi-agent run before opening the next milestone.

## Release Cadence & Promotion Gate

A minor release is cut only when all five checks pass:

1. **Real-world validation**: The previous minor version has completed at least one live multi-agent run without unresolved protocol bugs.
2. **Spec first**: Normative docs in `.vanguard/docs/` and `skills/ledger/SKILL.md` are updated before or alongside code.
3. **Zero regressions**: `node --test npm/ledger/test/ledger.test.js` passes 100%, including `ledger room replay` (`0` mismatches).
4. **Fresh attestations**: `vanguard check --format json --run-bindings` exits `0` (`all fresh`).
5. **Skill sync**: `npm run sync-skills` updates `npm/ledger/bundled/` and `.well-known/agent-skills/index.json` (RFC v0.2.0 SHA-256 digests).

## Version Plan

| Version | Focus | Target Scale | Key Deliverables | Exit Criteria |
| --- | --- | --- | --- | --- |
| **`v0.5.0`** *(shipped)* | Loop Engineering kernel | 2–30 agents (local / sandbox) | `item get`, append-only `seat sweep`, `--max-wip-per-node` (Backpressure), `--max-reopens` (Stop trigger), `owned_paths` overlap check, 7-group CLI, RFC v0.2.0 `ledger skill` | Soak-tested in live multi-agent runs (`council` + `worktree` + `judge`); patch bugs in `0.5.x` as found |
| **`v0.6.0`** *(next)* | Context hygiene & session longevity | 5–30 agents (long-horizon runs) | `seat retire` + handoff note (Generation Rotation), compact shared gists (`FACT`/`FAIL` capped + deduplicated), scoped reads (`--owned-path`, `--limit`), topic-scoped messaging (`--topic`), engine-enforced `--max-rounds` | Reduces average prompt/read token overhead and survives 4+ hour multi-wave runs without context bloat |
| **`v0.7.0`** | Mid-turn coordination (opt-in MCP) | 5–50 agents (MCP-capable harnesses) | Separate optional package `@vanguard-lint/ledger-mcp` (stdio MCP wrapper) injecting unread `conflict`/`veto` notices mid-turn into tool results | Mid-turn `conflict`/`veto` interrupts active workers before wasted commits; core CLI stays 0-dependency |
| **`v0.8.0`** | Multi-host scale-out (opt-in server) | 50–1,024 agents (multi-container / distributed) | Optional `ledger serve` (thin HTTP/SSE front-end over `LedgerStore`), `ledger watch` via SSE push (zero polling), hierarchical sub-ledgers per module/crate, optional Postgres backend | 100+ concurrent writers with zero `SQLITE_BUSY` contention and identical CLI surface (`--server <url>` opt-in; `--db` SQLite remains default) |
| **`v1.0.0`** | Stability freeze | 2–1,024 agents | Frozen 10-table schema contract, frozen 7-group CLI + JSON envelope, removal of deprecated flat aliases (after deprecation notice), full upgrade & migration guide | Zero breaking changes across `v0.8.x` soak period; deterministic replay verified across SQLite and Postgres |

## Explicit Non-Goals for Core `ledger`

- **Container / process orchestration**: Spawning Docker containers, model proxies, or OS watchdogs belongs to external runners (such as Workloop, Docker Compose, or Kubernetes), never inside `ledger`.
- **Chat UI or Git hosting**: `ledger` coordinates state, permissions, and audit trails; source control and human chat stay in Git and external tools.

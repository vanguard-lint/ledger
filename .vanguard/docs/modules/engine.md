---
id: engine
schema: none
watches:
  paths:
    - "npm/ledger/lib/**"
    - "npm/ledger/bin/**"
  review_after: 180d
bindings:
  - ledger-tests
---

# Module Contract: Ledger Engine and CLI

This contract governs the Node.js implementation under `npm/ledger/`.

## Runtime and Dependencies

- Runtime: Node.js `>= 22.5` using built-in `node:sqlite` (`DatabaseSync`), `node:crypto`, `node:fs`, `node:path`, and `node:test`.
- External dependencies: zero. Adding any third-party package requires maintainer approval.

## Public Exports (`npm/ledger/lib/index.js`)

| Export | Kind | Responsibility |
| --- | --- | --- |
| `LedgerStore` | Class | Opens SQLite DB, applies PRAGMAs and DDL, executes the 5 tools, lifecycle, and replay |
| `LedgerError` | Class | Typed error carrying `code`, `message`, and `details` |
| `ERROR_CODES` | Object | Frozen map of canonical error code strings |
| `SCHEMA_SQL` | String | Authoritative DDL matching `.vanguard/docs/design/ledger.md` (SQLite DDL section) |
| `generateUlid` | Function | Monotonic Crockford Base32 ULID generator with prefix support |
| `formatLedgerMarkdown` | Function | Render a `ledgerRead` snapshot as an escaped GitHub-Flavored Markdown report |
| `formatLedgerCsv` | Function | Render a `ledgerRead` snapshot as RFC 4180 CSV |

## CLI Contract (`npm/ledger/bin/ledger.js`)

All CLI commands accept `--db <path>` (default `.ledger/ledger.db`) and emit machine-readable JSON to stdout.

| Command | Role |
| --- | --- |
| `ledger init` | Create or open the SQLite database and apply schema DDL |
| `ledger create` | Create a new open ledger (`--room-mode orchestrator|team|council`, `--roles`, `--close-quorum`, `--columns-json`) |
| `ledger grant` | Set a node's permission row in `ledger_grant` |
| `ledger join` | Claim a room seat (`leader`, `planner`, `auditor`, `steward`, or `worker`) and print `seat_secret` |
| `ledger renew` | Extend an active worker seat's TTL lease |
| `ledger release` | Release own seat, release a worker seat as leader/steward, or force-release as host |
| `ledger seats` | List active (or all) seats in a ledger without exposing secrets |
| `ledger close-vote` | Cast an append-only `approve` or `veto` vote for `council` close quorum |
| `ledger send` | Post an append-only message (`info`, `question`, `conflict`, `decision`) to a node or `*` |
| `ledger inbox` | Read unread or historical messages for a node after `--since-seq` |
| `ledger ack` | Mark message IDs as acknowledged for the calling node |
| `ledger watch` | Block until a new message arrives for a node (or `--timeout`), then print JSON and exit |
| `ledger read` | Execute `ledger_read` and print JSON state |
| `ledger add-items` | Execute `ledger_add_items` from JSON input |
| `ledger update-item` | Execute `ledger_update_item` |
| `ledger add-column` | Execute `ledger_add_column` |
| `ledger update-column` | Execute `ledger_update_column` |
| `ledger close` | Close an open ledger (leader, host, or team peer when all active items are `done`) |
| `ledger replay` | Replay `ledger_event` and verify equality against `ledger_item` |
| `ledger export` | Export ledger state to `markdown` or `csv` (stdout or `--out <path>`) |

## Exit Codes

- `0`: Command succeeded.
- `1`: Operational, validation, permission, or conflict error (JSON error object printed to stderr).
- `2`: Replay mismatch detected by `ledger replay`.

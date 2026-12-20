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

All CLI commands accept `--db <path>` (default `.ledger/ledger.db`) and emit machine-readable JSON to stdout (except `--version` and `room export` without `--out`). JSON payload flags accept `--json <payload>` or `--file <path|->` (`-` reads stdin).

The CLI exposes **7 canonical command groups** (`ledger <group> --help` prints group usage):

| Group | Subcommands | Responsibility |
| --- | --- | --- |
| `ledger room` | `init`, `create`, `read`, `vote`, `close`, `replay`, `export` | Lifecycle (`--max-wip-per-node`, `--max-reopens`), snapshots, close-quorum voting, replay verification, and Markdown/CSV export |
| `ledger seat` | `join`, `renew`, `release`, `list`, `sweep`, `grant` | Seat leases, TTL renewal, release, roster listing, append-only expired-seat sweep (zero deletes), and per-node grants |
| `ledger item` | `get`, `add`, `update` | Single-item lookup (`item_id` or `code`), batch-add with `owned_paths` overlap check, and field/`ext`/`refs`/note updates |
| `ledger col` | `add`, `update` | Declare typed custom columns (max 20 active) and edit/deprecate them |
| `ledger msg` | `send`, `inbox`, `ack` | Append-only messaging (`info`, `question`, `conflict`, `decision`) and acknowledgements |
| `ledger watch` | *(top-level)* | Block until unread messages arrive, `--until-items-done <codes|*>` is met, the ledger closes, or `--timeout` expires |
| `ledger skill` | `show`, `check`, `install`, `update` | Print bundled `SKILL.md`/principles offline, check freshness via `ETag`/24h TTL (`stderr` notice on `--help`/`skill`, opt-out via `LEDGER_NO_UPDATE_CHECK=1` or `CI=true`), install to `.agents/skills/`, or sync from GitHub `.well-known/agent-skills/index.json` (RFC v0.2.0, SHA-256 + `migratedTo`) |

Global flags: `--help` / `-h` prints the 6-group summary; `--version` / `-v` prints the package version and exits `0`. Legacy flat commands (`init`, `create`, `read`, `close-vote`, `close`, `replay`, `export`, `join`, `renew`, `release`, `seats`, `grant`, `add-items`, `update-item`, `add-column`, `update-column`, `send`, `inbox`, `ack`) remain supported as hidden backward-compatible aliases.

## Exit Codes

- `0`: Command succeeded.
- `1`: Operational, validation, permission, or conflict error (JSON error object printed to stderr).
- `2`: Replay mismatch detected by `ledger replay`.

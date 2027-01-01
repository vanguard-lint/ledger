---
id: squad
schema: none
watches:
  paths:
    - "npm/ledger/lib/squad.js"
    - "npm/ledger/lib/squad-report.js"
    - "npm/ledger/lib/runners/**"
    - "npm/ledger/lib/log-search/**"
    - "npm/ledger/lib/cli.js"
    - "npm/ledger/test/squad.test.js"
    - "npm/ledger/test/squad-continuity.test.js"
  review_after: 180d
bindings:
  - ledger-tests
---

# Ledger Squad Runner — Design Specification (`ledger squad`)

Optional process-lifecycle, ledger-governance, raw-log memory, and recovery layer in `@vanguard-lint/ledger` — **`opencode`-first**, with a built-in `claude` runner and a pluggable interface for others (`codex`). Zero overhead for users who only use the work ledger; **zero changes to `ledger.db` schema**.

---

## 1. Problems Solved (From `d3a95cd6`, `workloop`, & Hatchery)

| Area | Failure modes solved | Mechanism |
| --- | --- | --- |
| **Process & Sandbox** | VFS blocks `>` (`COMMAND_BLOCKED`), `timeout 60` (`PROBE_RC=124`) loses exit codes, brittle `/proc` self-match, orphan `cargo` trees | Detached supervisor (`_run`), `spawn` with pipes/FDs (no `sh -c`), exact `pid`/`pgid` in `state/<seat>.json`, `-pgid` `SIGTERM`→5s→`SIGKILL` |
| **Reliability & Limits** | Seat TTL expires mid-build, silent idle hangs, `429`/`ModelUnavailable`/`AUTH_ERROR`/`CONTEXT_LIMIT`, worktree & `target/` collisions | Auto-renew seat every `ttl/2` only while output advances; `--idle-max` kill; failure classifier + `--fallback-models` retry; 1-live-seat-per-worktree + `--isolated-target`; `squad resume [--clean-reset]` |
| **Governance & Purity** | Rogue spawns ignoring `blocked_by`/`owned_paths`/`requires_review`, silent exit-0 give-ups, missing `ledger` skill, `reports/*.md` polluting repo | Fail-closed binding to `ledger.db` tables (§3); mandatory report + JSON verdict + bounded re-arm loop (§4); reports in `.ledger/squad/reports/`; auto-register `ledger` skill to `~/.agents/skills/ledger/` |
| **Memory** | Lossy ingest-time summaries/wikis drop error details and inject stale rules (*The Bitter Lesson for Agent Memory*) | Immutable `.ledger/squad/events.sqlite` + zero-dep `log-search` (`describe`, `search`, `query`, `append`) (§5) |

---

## 2. Two-Tier Autonomy & CLI Surface

- **`--role leader | observer`:** Room-scoped (`--item` optional). Leader plans, creates items, and freely uses its own harness subagents **or** calls `ledger squad spawn --item ...` for isolated worktree workers.
- **Execution roles (`worker`, `writer`, `reviewer`, `tester`):** Must bind to `--item <code>` or `--items <codes|range>` (enforcing §3).

```sh
ledger squad spawn  --ledger <id> --seat <node> --worktree <dir> --model <m>
                    [--runner opencode|claude] [--role worker|writer|reviewer|tester|leader|observer]
                    [--item <code> | --items <c1,c2|ITEM-1..ITEM-5>] [--brief "<txt>" | --prompt-file <p> | --prompt -]
                    [--env-file <p>] [--require-env K1,K2] [--fallback-models m1,m2]
                    [--max-retries 2] [--max-rearms 2] [--ensure-skill auto|user|prompt|off]
                    [--ttl 1800] [--idle-max 900] [--max-runtime 3600] [--wind-down 180]
                    [--allow-non-git] [--isolated-target] [--release-seat] [--db <path>]
ledger squad status --ledger <id> [--seat <node>] [--idle-warn 300] [--format table|json]
ledger squad logs   --ledger <id> --seat <node> [--tail 80] [--grep <pat>]
ledger squad report --ledger <id> --seat <node> [--run <run_id>] [--json]
ledger squad log    describe [--type <T>] [--cursor <c>]
ledger squad log    search   --query "<FTS5>" [--type <T>] [--from <p>] [--through <p>] [--limit <n>]
ledger squad log    query    --sql "SELECT ... FROM events ..." [--from <p>] [--through <p>]
ledger squad log    append   --type <T> --data '<json>' [--ledger <id>] [--seat <node>] [--item <code>]
ledger squad stop   --ledger <id> --seat <node> [--grace 5] [--release-seat]
ledger squad resume --ledger <id> --seat <node> [--model <m>] [--brief "<txt>"] [--add-items <c1,c2|ITEM-1..ITEM-5>] [--clean-reset] [--new-session]
```

CLI convenience fallbacks: `--db` falls back to `LEDGER_DB` (then `.ledger/ledger.db`), `--ledger` falls back to `LEDGER_ID`, and `--secret` falls back to `LEDGER_SEAT_SECRET` / `LEDGER_SECRET`. JSON payload files (`--file`, `--columns-file`) strip a leading UTF-8 BOM. `--help` never initializes or opens a database.

---

## 3. Deep Binding to Existing `ledger.db` Tables

| Table & Columns | Fail-Closed Rule (`spawn` & `_run`) |
| --- | --- |
| `ledger` + `ledger_seat` | Refuse if `ledger.status !== 'open'`. Join/reuse seat via `store.joinSeat` (enforces `max_seats`, `role_limits`, single `leader`, `max_ttl_sec`). Reject execution spawn if seat's `doing` items ≥ `max_wip_per_node`. |
| `ledger_item` (`code`, `assignee_node_id`, `status`, `blocked_by`) | Execution roles require active `--item` or `--items` (comma list / `PREFIX-start..end` range) with at least one non-`done` item; every unfinished bound item must have all `blocked_by` items `done` and `assignee_node_id` matching `--seat` (or `NULL` → auto-assigned to `--seat` so the worker keeps strict `update_scope: assigned`, with the first unfinished item moved `todo → doing`). |
| `ledger_item.owned_paths` | **Pre-spawn:** block if another `RUNNING` seat owns overlapping `owned_paths`. **Prompt:** inject allowed paths. **Post-exit:** check `git diff --name-only <base_sha>..HEAD`; out-of-scope edits → re-arm / `SCOPE_VIOLATION`. |
| `ledger_column` (`required_for_done = 1`) | Before accepting `DONE`, verify all required columns are populated in `ledger_item.ext` or verdict; missing → re-arm. |
| `ledger_item.requires_review` + `ledger_item_review` | When `requires_review = 1`: writer stays `doing` with `refs.pending_review_sha` + notifies `leader`/`reviewer` via `ledger_message`. `--role reviewer` **forbids self-review** (`seat !== assignee_node_id`) and records `approve \| reject` into `ledger_item_review`. |
| `ledger_message` + `ledger_message_ack` | **Spawn/resume:** inject unacked messages for `--seat`/`item_id` into prompt. **Exit:** post concise summary (`item_id`, `status`, `commit_sha`, `report_path`) to `leader`. |

---

## 4. Prompt Contract, Report Verification & Anti-Giveup Re-Arm

### 4.1 Standardized 5-Layer Prompt (written via `fs.writeFileSync`)

1. **Runtime Context & Event Memory:** room, seat, role, worktree, branch, `HEAD`, `$LEDGER_SEAT_SECRET`, plus exact line:
   > `Use the log tools to find relevant information in your event history`
   and the 4 `ledger squad log` commands (`describe`, `search`, `query`, `append`).
2. **Role & Scope:** stay inside `<worktree>`, respect `owned_paths`, never weaken lint/CI, never create report/memory files inside the git tree.
3. **Task Brief & Inbox:** `--brief`/`--prompt-file`, bound item details, unread `ledger_message` items, compact `room summary`, and (on resume) Resume Handoff Block.
4. **Mandatory Report & Verdict Contract:** end your final response with a concise markdown report and ONE fenced ```` ```json ```` block (do NOT write files outside `<worktree>` — `_run` automatically harvests the final assistant message and persists it to `.ledger/squad/reports/<seat>--<run_id>.md`; direct writes to `LEDGER_REPORT_PATH` remain supported if allowed):
   `{ "status": "DONE|DONE_WITH_CONCERNS|BLOCKED|NEEDS_CONTEXT", "commit_sha": "...", "summary": "...", "evidence": [...], "concerns": [...], "blocker": null, "review_verdict": "approve|reject" }`.
5. **Skill Fallback (conditional):** omitted if `<worktree>/.agents/skills/ledger/SKILL.md` or `~/.agents/skills/ledger/SKILL.md` exists; auto-installs bundled skill offline to `~/.agents/skills/ledger/` via `lib/skill.js` (`--ensure-skill auto`, zero repo pollution); injects here only if `$HOME` is read-only.

### 4.2 Verdict Parsing & Bounded Re-Arm Loop

- **Parser:** extracts last fenced ```` ```json ```` block; falls back to markdown-stripped `STATUS: <TOKEN>` (tolerates `**DONE**`, bullets).
- **Auto wake-up (re-arm):** If `opencode` exits `0` with missing/invalid report, uncommitted files on `DONE`, `owned_paths` violation, missing `required_for_done` fields, unfinished items remaining in a multi-item `--items` batch on `DONE`, or hits `--idle-max`, `_run` re-spawns with a short targeted Re-Arm Prompt that repeats the original brief (and remaining item codes) up to `--max-rearms` (default `2`). `squad status` displays batch progress (`done/total`) for multi-item seats.
- **Required columns:** the prompt's verdict template lists `required_for_done` columns under `ext`. Squad also accepts them at the verdict's top level, and writes them with the status change so the item can close.
- **Visible reasons:** `squad status` exposes `reason` (why a worker was re-armed or gave up, why a ledger item was not updated, or the supervisor error). A supervisor error ends the run as `STOPPED` / `DEAD_DIRTY` with `failure_class: SUPERVISOR_ERROR`; a busy event log never stops a worker.
- **Session continuity:** the runner reports its session ID (`parseSessionId`), and re-arms and `squad resume` continue that session (`opencode run --session`, `claude --resume`) so reasoning survives.
  - Every prompt still carries the brief and a handoff, because opencode silently opens an empty session for an unknown ID.
  - A lost session or a full context (`SESSION_LOST`, `CONTEXT_LIMIT`) falls back once to a fresh session without using a re-arm.
  - `squad resume --clean-reset` and `--new-session` start fresh.
- **Time limits are per turn:** `--max-runtime` restarts on every re-arm, so a seat can run for up to `(max-rearms + 1) × max-runtime`.
- **Wind-down:** `--wind-down` seconds before the limit, the turn is stopped and the same session gets a short final turn to commit `wip:` work and reply with a handoff (`HandoffRecorded`). It does not use a re-arm. Default 180, or 0 when `--max-runtime` is under 900; capped at half the turn; skipped when no session ID is known.
- **Handoff:** the next prompt lists commits since the run started, the handoff note (or the last assistant messages), and up to 5 of the seat's `MemoryNote` events for the item.
- **Operating limits in the prompt:** workers are told their time and silence limits, and to run long builds in the background with a polled log, because a running command prints nothing and looks like a hang.
- **Fail-closed:** Exhausting `max_rearms` terminates as `GIVEUP_NO_REPORT` (or `SCOPE_VIOLATION` / `EXITED_DIRTY`) — never silently `DONE`.
- **Unified states (`squad status`):** `RUNNING`, `IDLE_WARN`, `REARMING`, `DONE`, `DONE_WITH_CONCERNS`, `BLOCKED`, `NEEDS_CONTEXT`, `GIVEUP_NO_REPORT`, `SCOPE_VIOLATION`, `STALLED`, `EXITED_DIRTY`, `DEAD_DIRTY`, `FAILED_AUTH`, `FAILED_QUOTA`, `CONTEXT_LIMIT`, `STOPPED`.

---

## 5. Log Collection Pipeline & `log-search` Agent Memory

### 5.1 How `_run` Collects Logs (Zero Shell Redirection)

`_run` spawns the runner with `stdio: ['ignore', 'pipe', 'pipe']` (never `sh -c`, never `>`), streaming `stdout` and `stderr` through a single in-process collector:

```text
opencode (stdout/stderr)
   │  (prefer `--format json` NDJSON; fallback plain text)
   ▼
_run Collector (in-process, zero shell)
   ├── 1. Raw file tee ──► .ledger/squad/logs/<seat>.log (append-only, for `squad logs`)
   ├── 2. Live metrics ──► updates `lastOutputAt` (drives seat auto-renew & `--idle-max`)
   │                       + 8 KB rolling tail (drives failure classifier on exit)
   └── 3. Sanitized chunker (strip ANSI, redact secrets, cap ≤ 16 KB/event)
           └──► appends `TurnOutput` rows into .ledger/squad/events.sqlite
```

- **NDJSON mode (`opencode run --format json`):** each parsed event (tool call, assistant message, error, step finish) is normalized, secret-redacted, capped at `≤ 16 KB`, and appended as `TurnOutput` (`{ seat, run_id, attempt, kind, text }`).
- **Tool results** keep about 4 KB: a quarter from the start and the rest from the end, where build errors usually are. The full output stays in `logs/<seat>.log`.
- **Session lookup:** `TurnExited` records the turn's `session_id`; join it to `TurnOutput` on `run_id` and `attempt`.
- **Plain-text fallback (`--print-logs` or other runners):** lines are buffered and flushed every `5s`, at `16 KB`, or on process exit (ANSI stripped, secrets redacted) — well below `log-search`'s `1 MB` `maxTextBytes` limit so huge build logs never break FTS5 indexing.

### 5.2 Unified Raw-Log Memory (`.ledger/squad/events.sqlite`)

Embeds a zero-dependency plain-JS port of `log-search` (`npm/ledger/lib/log-search/`, keeping `descriptions.ts` verbatim + MIT `LICENSE.tardigrade` + default `LogPolicy` limits) over `events(position, recorded_at, type, event, record)`:

| Memory Source | Event Types | Capture Trigger |
| --- | --- | --- |
| **1. `ledger.db` incremental sync** *(watermark `seq`, `<5ms`)* | `LedgerEvent`, `LedgerMessage`, `LedgerReview` | Before every `squad log` read & on `spawn`/`resume`/exit |
| **2. Squad lifecycle & full reports** | `SquadSpawned`, `TurnExited`, `ReportRecorded` (full `report_body`), `RearmTriggered`, `ResumeTriggered`, `SeatStalled`, `SeatStopped` | Emitted directly by `spawn` / `_run` / `resume` / `stop` |
| **3. Runner execution stream** | `TurnOutput` | Streamed by `_run` collector (§5.1) |
| **4. Active agent notes** | `MemoryNote` / custom type | Explicit `ledger squad log append --type <T> --data '<json>'` |

---

## 6. On-Disk Layout, Security & Runner Interface

```text
.ledger/
  ledger.db                           # unchanged 11-table work ledger
  squad/
    events.sqlite                     # append-only raw memory journal + FTS5 (log-search)
    state/<seat>.json                 # atomic temp+rename runtime state (no secrets)
    secrets/<seat>.secret             # chmod 0600, seat_secret only
    prompts/<seat>--<run_id>-a<n>.md  # composed prompt per attempt/re-arm
    reports/<seat>--<run_id>.md       # worker report + JSON verdict (gitignored)
    logs/<seat>.log                   # raw append-only runner log
```

- **Security invariants:** never write secrets into `events.sqlite`, `state/`, `prompts/`, `reports/`, or stdout; auto-redact `permit_key_`, `sk-`, `ghp_`, `wlt_`, `lsec_`; validate `report_path` stays under `.ledger/squad/reports/`; never kill PID `0`/`1`/caller PGID.
- **Pluggable runner (`lib/runners/opencode.js`):** `{ name, binary, buildArgs({ model, promptText, sessionId }), parseSessionId?(line), parseLine?(line), classifyFailure(tail, code, signal) }`. `parseLine` returns one `{ kind, text }`, an array of them, `[]` (recognized, nothing to record), or `null` (treat as plain text). Only `kind: 'text'` is eligible for report harvesting.
- **Windows consoles:** the supervisor has no console, so every helper process must set `windowsHide: true`; otherwise each `git` call opens a visible terminal. A test enforces this for `lib/`.
- **opencode server:** `opencode` 2.x routes `run` through a shared service that keeps MCP servers alive for every directory it has seen (about 230 MB per worktree in one field run). Workers use `--standalone` so everything exits with them.
  - For many parallel workers, start one `opencode serve` and set `LEDGER_OPENCODE_SERVER=<url>` (plus `OPENCODE_PASSWORD`); each worker then costs far less memory than its own server.
  - `LEDGER_OPENCODE_SERVER=service` restores the shared service.
- **Claude runner (`lib/runners/claude.js`):** runs `claude -p --output-format stream-json --verbose`.
  - Prompt arrives on stdin (`promptViaStdin: true`), so it never hits the Windows argv limit or appears in process listings.
  - Default permission mode is `acceptEdits` with `ledger` and basic `git` commands allowed. `bypassPermissions` is never a default; an operator must set `LEDGER_CLAUDE_PERMISSION_MODE` explicitly. `LEDGER_CLAUDE_ALLOWED_TOOLS` (comma-separated) appends allow rules such as `Bash(npm test *)`.
  - Subagent text is journaled as `context` and never harvested as the worker's report.
  - Failures are classified by named errors, because stream-json UUIDs contain digits such as `429` and `401`.
  - Requires a signed-in CLI (`claude auth status`); otherwise the seat ends as `FAILED_AUTH` without retry.

---

## 7. Implementation Plan (`v0.6.0`, Pending Approval)

1. `npm/ledger/lib/log-search/` — zero-dep JS port (`journal`, `describe`, `search`, `query`, `policy`, `clip`, verbatim `descriptions`, `LICENSE.tardigrade`) + `ledger.db` watermark sync.
2. `npm/ledger/lib/runners/{index,opencode}.js` — `opencode` + `mock` runner.
3. `npm/ledger/lib/squad-report.js` — 5-layer prompt composer, markdown-tolerant verdict parser, re-arm prompt builder, report reader/redactor.
4. `npm/ledger/lib/squad.js` + `cli.js` — `spawn`, `_run` (log collector + auto-renew + retry + re-arm + ledger sync), `status`, `logs`, `report`, `log`, `stop`, `resume`.
5. `npm/ledger/test/squad.test.js` — deterministic tests (no LLM/network) covering all §3–§6 invariants.
6. Update `skills/ledger/SKILL.md`, `README.md`, `npm run sync-skills`, bump to `0.6.0`.

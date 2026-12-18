---
id: ledger
schema: none
watches:
  paths:
    - "npm/ledger/lib/**"
    - "npm/ledger/bin/**"
    - "npm/ledger/test/**"
  review_after: 180d
bindings:
  - ledger-tests
---

# Ledger Specification

Ledger is an event-sourced SQLite work ledger for multi-agent workflows. Each workflow run owns one or more named ledgers. Agents and humans coordinate work items through five structured operations while an append-only event log guarantees replayable state, idempotent retries, optimistic concurrency, and node-level write permissions.

## 1. Terminology

- **Ledger**: A scoped work table belonging to a workflow run (`ledger_id`, prefix `lg_`).
- **Actor**: The caller identity pair `(actor_type, actor_id)` where `actor_type` is `node`, `user`, or `system`.
- **Node**: A workflow participant identified by `node_id` and governed by a `ledger_grant` row.
- **Core column**: A fixed SQL column on `ledger_item`.
- **Custom column**: A typed, ledger-scoped field declared in `ledger_column` (`column_id`, prefix `lc_`) whose values are stored in `ledger_item.ext`. Agents never execute DDL.
- **Request**: A single write invocation recorded in `ledger_request` (`request_id`, prefix `lr_`) for idempotency and retry safety.
- **Event**: An immutable state transition recorded in `ledger_event` (`event_id`, prefix `le_`). `ledger_event` is the source of truth; `ledger_item` is its materialized view.

## 2. Ten-Table Data Model

| Table | Role |
| --- | --- |
| `ledger` | Ledger metadata, room configuration, lifecycle status, and counters |
| `ledger_grant` | Per-node write permissions on a ledger |
| `ledger_seat` | Active and historical seat leases with hashed secrets |
| `ledger_column` | Custom column declarations for a ledger |
| `ledger_item` | Materialized current state of each work item |
| `ledger_request` | Immutable idempotency log mapping request keys to responses |
| `ledger_event` | Append-only event log (source of truth) |
| `ledger_message` | Append-only room mailbox for peer and broadcast messages |
| `ledger_message_ack` | Per-node acknowledgment receipts for mailbox messages |
| `ledger_close_vote` | Append-only `approve`/`veto` votes for `council` close quorum |

## 3. Connection PRAGMAs and Transaction Protocol

The database connection factory must apply these PRAGMAs on every connection before running any statement:

```sql
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
```

The database opener must set `PRAGMA journal_mode = WAL;` once when opening a file-backed database.

Write transactions must follow three rules:

1. The server must open every write path with `BEGIN IMMEDIATE` before any read used to decide the write (idempotency lookup, version check, or permission check). Upgrading a read transaction under WAL can fail with `SQLITE_BUSY` despite `busy_timeout`.
2. Write transactions must stay short and perform no network, tool, or agent I/O while open.
3. The server must never execute `INSERT OR REPLACE` on any ledger table.

### Canonical Write Sequence

Inside a single `BEGIN IMMEDIATE` transaction, the server executes these steps in order:

1. Verify that the target `ledger_id` exists. If not, rollback and return `ledger_not_found`.
2. Look up `ledger_request` by `(ledger_id, actor_type, actor_id, idempotency_key, attempt)`:
   - If a row exists and `request_hash` matches the canonical hash of the current request, commit and return the stored `response`. This replay path runs even when the ledger status is `closed`.
   - If a row exists and `request_hash` differs, rollback and return `request_conflict`.
3. If no matching `ledger_request` row exists:
   - If the ledger status is `closed`, rollback and return `ledger_closed`.
   - Validate permissions, payload schema, status transitions, required notes, `expected_version`, custom column types, and `required_for_done` constraints. On any failure, rollback and return the specific error code.
   - Pre-compute all outputs in memory: new item codes, new item versions, after-image event payloads, and the full serialized `response` JSON.
   - Insert the `ledger_request` row with the completed `response` (`NOT NULL`; never updated later).
   - Insert 1..N `ledger_event` rows referencing that `request_id` with sequential `seq` values.
   - Apply the corresponding mutations to `ledger_item`, `ledger_column`, and `ledger` counters (`last_seq`, `last_item_no`).
4. Commit the transaction and return the response.

## 4. SQLite DDL

```sql
CREATE TABLE IF NOT EXISTS ledger (
  ledger_id    TEXT PRIMARY KEY NOT NULL,
  workflow_id  TEXT NOT NULL,
  run_id       TEXT NOT NULL,
  name         TEXT NOT NULL DEFAULT 'main',
  room_mode    TEXT NOT NULL DEFAULT 'orchestrator'
                 CHECK (room_mode IN ('orchestrator','team','council')),
  max_seats    INTEGER CHECK (max_seats IS NULL OR max_seats >= 1),
  max_ttl_sec  INTEGER NOT NULL DEFAULT 1800
                 CHECK (max_ttl_sec BETWEEN 10 AND 86400),
  role_limits  TEXT CHECK (role_limits IS NULL OR (json_valid(role_limits) AND json_type(role_limits) = 'object')),
  close_quorum TEXT CHECK (close_quorum IS NULL OR (json_valid(close_quorum) AND json_type(close_quorum) = 'array')),
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  last_seq     INTEGER NOT NULL DEFAULT 0,
  last_item_no INTEGER NOT NULL DEFAULT 0,
  last_msg_seq INTEGER NOT NULL DEFAULT 0,
  project_id   TEXT,
  created_at   TEXT NOT NULL,
  closed_at    TEXT,
  UNIQUE (run_id, name)
);
CREATE INDEX IF NOT EXISTS idx_ledger_project ON ledger(project_id);

CREATE TABLE IF NOT EXISTS ledger_seat (
  seat_id     TEXT PRIMARY KEY NOT NULL,
  ledger_id   TEXT NOT NULL REFERENCES ledger(ledger_id),
  role        TEXT NOT NULL
                CHECK (role GLOB '[a-z]*' AND role NOT GLOB '*[^a-z0-9_-]*'
                       AND length(role) BETWEEN 2 AND 32),
  node_id     TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  ttl_sec     INTEGER,
  claimed_at  TEXT NOT NULL,
  expires_at  TEXT,
  released_at TEXT,
  released_by TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_seat_one_leader
  ON ledger_seat (ledger_id) WHERE role = 'leader' AND released_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_seat_active_node
  ON ledger_seat (ledger_id, node_id) WHERE released_at IS NULL;

CREATE TABLE IF NOT EXISTS ledger_grant (
  ledger_id      TEXT NOT NULL REFERENCES ledger(ledger_id),
  node_id        TEXT NOT NULL,
  can_add_item   INTEGER NOT NULL DEFAULT 0,
  update_scope   TEXT NOT NULL DEFAULT 'none'
                   CHECK (update_scope IN ('none','assigned','all')),
  can_add_column INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ledger_id, node_id)
);

CREATE TABLE IF NOT EXISTS ledger_column (
  column_id         TEXT PRIMARY KEY NOT NULL,
  ledger_id         TEXT NOT NULL REFERENCES ledger(ledger_id),
  key               TEXT NOT NULL
                      CHECK (key GLOB '[a-z]*'
                             AND key NOT GLOB '*[^a-z0-9_]*'
                             AND length(key) BETWEEN 2 AND 40
                             AND key NOT IN (
                               'item_id','ledger_id','code','parent_id','position',
                               'title','description','assignee_node_id','status',
                               'latest_note','latest_note_by_type','latest_note_by_id',
                               'latest_note_at','refs','ext','version',
                               'created_by_type','created_by_id','created_at',
                               'updated_by_type','updated_by_id','updated_at','archived_at')),
  label             TEXT NOT NULL,
  type              TEXT NOT NULL CHECK (type IN
                      ('text','number','boolean','enum','multi_enum',
                       'datetime','url','node_ref','item_ref')),
  description       TEXT NOT NULL DEFAULT '',
  options           TEXT CHECK (CASE WHEN type IN ('enum','multi_enum')
                                 THEN options IS NOT NULL AND json_valid(options)
                                      AND json_type(options) = 'array'
                                 ELSE options IS NULL END),
  write_policy      TEXT NOT NULL DEFAULT 'row' CHECK (write_policy IN ('row','owner')),
  required_for_done INTEGER NOT NULL DEFAULT 0,
  position          REAL NOT NULL,
  created_by_type   TEXT NOT NULL CHECK (created_by_type IN ('node','user','system')),
  created_by_id     TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  deprecated_at     TEXT,
  UNIQUE (ledger_id, key),
  UNIQUE (ledger_id, column_id)
);

CREATE TABLE IF NOT EXISTS ledger_item (
  item_id             TEXT PRIMARY KEY NOT NULL,
  ledger_id           TEXT NOT NULL REFERENCES ledger(ledger_id),
  code                TEXT NOT NULL,
  parent_id           TEXT,
  position            REAL NOT NULL,
  title               TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  description         TEXT NOT NULL DEFAULT '',
  assignee_node_id    TEXT,
  status              TEXT NOT NULL DEFAULT 'todo'
                        CHECK (status IN ('todo','doing','done','concern','blocked')),
  blocked_by          TEXT NOT NULL DEFAULT '[]'
                        CHECK (json_valid(blocked_by) AND json_type(blocked_by) = 'array'),
  refs                TEXT NOT NULL DEFAULT '{}'
                        CHECK (json_valid(refs) AND json_type(refs) = 'object'),
  latest_note         TEXT,
  latest_note_by_type TEXT,
  latest_note_by_id   TEXT,
  latest_note_at      TEXT,
  ext                 TEXT NOT NULL DEFAULT '{}'
                        CHECK (json_valid(ext) AND json_type(ext) = 'object'),
  version             INTEGER NOT NULL DEFAULT 1,
  created_by_type     TEXT NOT NULL CHECK (created_by_type IN ('node','user','system')),
  created_by_id       TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  updated_by_type     TEXT NOT NULL CHECK (updated_by_type IN ('node','user','system')),
  updated_by_id       TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  archived_at         TEXT,
  UNIQUE (ledger_id, code),
  UNIQUE (ledger_id, item_id),
  FOREIGN KEY (ledger_id, parent_id) REFERENCES ledger_item (ledger_id, item_id)
);
CREATE INDEX IF NOT EXISTS idx_ledger_item_view
  ON ledger_item (ledger_id, position) WHERE archived_at IS NULL;

CREATE TABLE IF NOT EXISTS ledger_request (
  request_id      TEXT PRIMARY KEY NOT NULL,
  ledger_id       TEXT NOT NULL REFERENCES ledger(ledger_id),
  actor_type      TEXT NOT NULL CHECK (actor_type IN ('node','user','system')),
  actor_id        TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  attempt         INTEGER NOT NULL DEFAULT 1,
  request_hash    TEXT NOT NULL,
  response        TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  UNIQUE (ledger_id, actor_type, actor_id, idempotency_key, attempt),
  UNIQUE (ledger_id, request_id)
);

CREATE TABLE IF NOT EXISTS ledger_event (
  event_id   TEXT PRIMARY KEY NOT NULL,
  ledger_id  TEXT NOT NULL REFERENCES ledger(ledger_id),
  seq        INTEGER NOT NULL,
  type       TEXT NOT NULL CHECK (type IN
               ('item.added','item.updated','item.archived',
                'column.added','column.updated','column.deprecated')),
  item_id    TEXT,
  column_id  TEXT,
  request_id TEXT NOT NULL,
  payload    TEXT NOT NULL DEFAULT '{}'
               CHECK (json_valid(payload) AND json_type(payload) = 'object'),
  note       TEXT CHECK (note IS NULL OR length(note) <= 4000),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('node','user','system')),
  actor_id   TEXT NOT NULL,
  attempt    INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  UNIQUE (ledger_id, seq),
  FOREIGN KEY (ledger_id, item_id)   REFERENCES ledger_item (ledger_id, item_id),
  FOREIGN KEY (ledger_id, column_id) REFERENCES ledger_column (ledger_id, column_id),
  FOREIGN KEY (ledger_id, request_id) REFERENCES ledger_request (ledger_id, request_id),
  CHECK ((type LIKE 'item.%'   AND item_id IS NOT NULL AND column_id IS NULL)
      OR (type LIKE 'column.%' AND column_id IS NOT NULL AND item_id IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_ledger_event_item ON ledger_event (ledger_id, item_id, seq);

CREATE TRIGGER IF NOT EXISTS trg_ledger_event_no_update BEFORE UPDATE ON ledger_event
BEGIN SELECT RAISE(ABORT, 'ledger_event is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_ledger_event_no_delete BEFORE DELETE ON ledger_event
BEGIN SELECT RAISE(ABORT, 'ledger_event is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_ledger_event_no_replace BEFORE INSERT ON ledger_event
WHEN EXISTS (SELECT 1 FROM ledger_event
             WHERE event_id = NEW.event_id
                OR (ledger_id = NEW.ledger_id AND seq = NEW.seq))
BEGIN SELECT RAISE(ABORT, 'ledger_event is append-only'); END;

CREATE TRIGGER IF NOT EXISTS trg_ledger_request_no_update BEFORE UPDATE ON ledger_request
BEGIN SELECT RAISE(ABORT, 'ledger_request is immutable'); END;
CREATE TRIGGER IF NOT EXISTS trg_ledger_request_no_replace BEFORE INSERT ON ledger_request
WHEN EXISTS (SELECT 1 FROM ledger_request
             WHERE request_id = NEW.request_id
                OR (ledger_id = NEW.ledger_id AND actor_type = NEW.actor_type
                    AND actor_id = NEW.actor_id
                    AND idempotency_key = NEW.idempotency_key
                    AND attempt = NEW.attempt))
BEGIN SELECT RAISE(ABORT, 'ledger_request is immutable'); END;
CREATE TRIGGER IF NOT EXISTS trg_ledger_request_no_delete BEFORE DELETE ON ledger_request
BEGIN SELECT RAISE(ABORT, 'ledger_request is immutable'); END;

CREATE TABLE IF NOT EXISTS ledger_message (
  message_id     TEXT PRIMARY KEY NOT NULL,
  ledger_id      TEXT NOT NULL REFERENCES ledger(ledger_id),
  seq            INTEGER NOT NULL,
  from_type      TEXT NOT NULL CHECK (from_type IN ('node','user','system')),
  from_id        TEXT NOT NULL,
  to_node_id     TEXT NOT NULL,
  kind           TEXT NOT NULL DEFAULT 'info'
                   CHECK (kind IN ('info','question','conflict','decision')),
  item_id        TEXT,
  correlation_id TEXT,
  body           TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 32768),
  created_at     TEXT NOT NULL,
  UNIQUE (ledger_id, seq),
  FOREIGN KEY (ledger_id, item_id) REFERENCES ledger_item (ledger_id, item_id)
);
CREATE INDEX IF NOT EXISTS idx_ledger_message_inbox
  ON ledger_message (ledger_id, to_node_id, seq);

CREATE TABLE IF NOT EXISTS ledger_message_ack (
  ledger_id  TEXT NOT NULL REFERENCES ledger(ledger_id),
  message_id TEXT NOT NULL REFERENCES ledger_message(message_id),
  node_id    TEXT NOT NULL,
  acked_at   TEXT NOT NULL,
  PRIMARY KEY (message_id, node_id)
);

CREATE TRIGGER IF NOT EXISTS trg_ledger_message_no_update BEFORE UPDATE ON ledger_message
BEGIN SELECT RAISE(ABORT, 'ledger_message is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_ledger_message_no_delete BEFORE DELETE ON ledger_message
BEGIN SELECT RAISE(ABORT, 'ledger_message is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_ledger_message_no_replace BEFORE INSERT ON ledger_message
WHEN EXISTS (SELECT 1 FROM ledger_message
             WHERE message_id = NEW.message_id
                OR (ledger_id = NEW.ledger_id AND seq = NEW.seq))
BEGIN SELECT RAISE(ABORT, 'ledger_message is append-only'); END;

CREATE TABLE IF NOT EXISTS ledger_close_vote (
  vote_id    TEXT PRIMARY KEY NOT NULL,
  ledger_id  TEXT NOT NULL REFERENCES ledger(ledger_id),
  seat_id    TEXT NOT NULL REFERENCES ledger_seat(seat_id),
  node_id    TEXT NOT NULL,
  role       TEXT NOT NULL
               CHECK (role GLOB '[a-z]*' AND role NOT GLOB '*[^a-z0-9_-]*'
                      AND length(role) BETWEEN 2 AND 32),
  vote       TEXT NOT NULL CHECK (vote IN ('approve','veto')),
  reason     TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_close_vote_ledger
  ON ledger_close_vote (ledger_id, created_at);

CREATE TRIGGER IF NOT EXISTS trg_ledger_close_vote_no_update BEFORE UPDATE ON ledger_close_vote
BEGIN SELECT RAISE(ABORT, 'ledger_close_vote is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_ledger_close_vote_no_delete BEFORE DELETE ON ledger_close_vote
BEGIN SELECT RAISE(ABORT, 'ledger_close_vote is append-only'); END;
```

Foreign keys omit `ON DELETE CASCADE` on `ledger_event`, `ledger_request`, and `ledger_item`. Deleting a ledger that still holds records fails closed.

## 5. Work Item Rules

### Status Transitions

| From | Allowed targets | Note required |
| --- | --- | --- |
| `todo` | `doing`, `blocked` | On `blocked` |
| `doing` | `todo`, `done`, `concern`, `blocked` | On `concern`, `blocked` |
| `done` | `doing` | Always (reopen) |
| `concern` | `doing` | Always (reopen) |
| `blocked` | `todo`, `doing` | Never |

- Transitioning to `done` or `concern` requires every active (`deprecated_at IS NULL`) custom column with `required_for_done = 1` to have a non-empty value in `ext` (rejecting `null`, empty/whitespace-only strings, and empty arrays with `missing_required_column`).
- Adding a new `required_for_done = 1` column mid-run does not retroactively invalidate items already in `done` or `concern`; it applies to subsequent transitions into `done` or `concern`.
- Required notes must be non-empty after trimming whitespace and must not exceed 4,000 characters.
- **Dependency gate (`blocked_by`)**: `blocked_by` holds an array of item `code` strings within the same ledger (structural field, requires `can_add_item = 1` to edit; self-reference rejected with `invalid_input`). Claiming an unassigned item or transitioning an item to `doing`, `done`, or `concern` fails with `item_blocked_by_dependency` while any referenced dependency item is not in status `done`.

### Archive and Unarchive

- **Archive**: Call `ledger_update_item` with `archive: true`. The request must not include any `set` fields; the server rejects combined archive-and-set calls with `invalid_input`. An optional `note` is stored on the `item.archived` event. Requires `can_add_item = 1`.
- **Unarchive**: Call `ledger_update_item` with `archive: false`. The server records an `item.updated` event setting `archived_at = null`. Requires `can_add_item = 1`.
- **Archived guard**: Any other update (including status, `ext`, `refs`, or note-only) targeting an archived item fails with `item_archived`.
- **Read visibility**: `ledger_read` excludes archived items by default and returns them when `include_archived: true` is passed.
- Items are never hard-deleted so event replay always succeeds.

## 6. Custom Column Rules

### Column Fields

| Field | Required | Meaning |
| --- | --- | --- |
| `key` | Yes | Machine key matching `^[a-z][a-z0-9_]{1,39}$` |
| `label` | Yes | Display title |
| `type` | Yes | Data type from the type table below |
| `description` | Yes | Instructions for downstream agents |
| `options` | Enum types | Non-empty JSON array of allowed values |
| `write_policy` | Default `row` | `row` or `owner` |
| `required_for_done` | Default `false` | Gate for `done` and `concern` transitions |
| `position` | Server-assigned | Display ordering |
| `deprecated_at` | Server-assigned | Non-null when retired |

### Column Lifecycle Rules

1. **Duplicate key**: Adding a column with an existing `key` and identical `type` returns the existing column without creating a new row (idempotent). Same `key` with a different `type` fails with `column_conflict`.
2. **Immutable identity**: `key` and `type` cannot change after creation. `options` may only append new values; removing existing options fails with `invalid_input`.
3. **Allowed edits**: `label`, `description`, appending `options`, and `deprecate: true`. The caller must hold `can_add_column = 1` and either be the column creator or hold `can_add_item = 1`.
4. **Deprecation**: Columns are never deleted. Setting `deprecated_at` hides the column from default views while preserving historical `ext` values. A deprecated column stops enforcing `required_for_done`.
5. **Active limit**: A ledger allows at most 20 active (`deprecated_at IS NULL`) custom columns. Exceeding 20 fails with `column_limit_exceeded`.
6. **Policy guard**: Combining `required_for_done = 1` with `write_policy = 'owner'` fails at declaration time with `invalid_column_policy`, because assigned workers would be unable to satisfy the completion gate.
7. **Strict schema**: Writing an undeclared key in `ext` fails with `unknown_column`; the server never auto-creates columns. Writing `null` clears the key from `ext`.

### Custom Column Types

| Type | Valid value in `ext` | Server validation |
| --- | --- | --- |
| `text` | String (<= 2,000 chars) | Type and length |
| `number` | Finite JSON number | `typeof === 'number'` and `Number.isFinite` |
| `boolean` | `true` or `false` | Boolean type |
| `enum` | One string in `options` | Membership |
| `multi_enum` | Array of strings in `options` | Element membership |
| `datetime` | ISO 8601 string with timezone offset | Parse and explicit `Z` or `±HH:MM` offset |
| `url` | `http://` or `https://` URL | Parsed URL scheme |
| `node_ref` | Known node ID in the run | Membership when run nodes are registered |
| `item_ref` | `code` of an item in the same ledger | Existence in `ledger_item` |

Type mismatches fail with `invalid_ext_value` naming the offending key and reason. The server never coerces types silently.

## 7. Permissions

Permissions are seeded in `ledger_grant` when a ledger is created and remain frozen for the duration of the run. Actors with `actor_type` of `user` or `system` bypass node-level grant checks unless explicitly restricted by the host application.

- `can_add_item = 1`: Allows `ledger_add_items`, modifying item structural fields (`title`, `description`, `assignee_node_id`, `parent_id`, `position`), and `archive`/`unarchive`.
- **Atomic self-claim**: A node with `update_scope` of `assigned` or `all` (even when `can_add_item = 0`) may set `assignee_node_id = actor_id` on an item whose current `assignee_node_id` is `NULL`, provided `expected_version` matches. The claim may be combined with `status`, `ext`, or `refs` in the same atomic `ledger_update_item` call.
- `update_scope`:
  - `none`: Read-only on item updates.
  - `assigned`: Allows updating `status`, `note`, `refs`, and `row`-policy `ext` keys only on items where `assignee_node_id = actor_id`.
  - `all`: Allows those updates on any item in the ledger.
- `can_add_column = 1`: Allows `ledger_add_column` and `ledger_update_column` (subject to the creator or `can_add_item` rule).
- `write_policy = 'owner'`: Only the actor that created the column may write that key in `ext`, across any non-archived item in the ledger.
- Reading (`ledger_read`) is always allowed for any actor with access to the ledger.

### Room Seats, Leases, and Capabilities (`ledger_seat`)

A ledger optionally operates in seat-managed mode supporting two room topologies:

- **`orchestrator` room** (default): Allows 1 active `leader` seat (infinite TTL, full grants, and authority to release any `worker` seat) plus up to `max_seats` active `worker` seats (bounded TTL, `update_scope = 'assigned'`, atomic self-claim). When an agent calls `joinSeat` with `prefer_role = 'auto'`, the first caller claims the `leader` seat; subsequent callers claim `worker` seats.
- **`team` room**: Allows 0 `leader` seats and up to `max_seats` equal `worker` (peer) seats (`can_add_item = 1`, `update_scope = 'assigned'`, `can_add_column = 1`, atomic self-claim, bounded TTL). Requesting `prefer_role = 'leader'` fails with `seat_role_unavailable`.
- **`council` room (Separation of Powers / Custom Capability Roles)**: Eliminates single-leader omnipotence by defining roles in `ledger.role_limits`. Each role maps to `{ max: integer | null, ttl: "infinite" | "bounded", caps: [...] }`. Passing integer counts only (e.g. `{"planner":1,"auditor":2,"steward":0,"worker":4}`) adjusts `max` on the default 4-role preset:
  - `planner`: `max: 1`, `ttl: "infinite"`, `caps: ["add_item","add_column","broadcast","close_vote"]`.
  - `auditor`: `max: 1`, `ttl: "infinite"`, `caps: ["owner_column","reopen","note_any","broadcast","close_vote"]`.
  - `steward`: `max: 1`, `ttl: "infinite"`, `caps: ["unassign","release_worker","note_any","broadcast","close_vote"]`.
  - `worker`: `max: null`, `ttl: "bounded"`, `caps: ["self_claim","update_assigned"]`.

Supported `council` capabilities (`caps`):

| Capability | Permitted action |
| --- | --- |
| `add_item` | Add items, edit structural fields, and archive/unarchive |
| `add_column` | Declare and update custom columns of any `write_policy` |
| `owner_column` | Declare and update `write_policy = 'owner'` columns only |
| `update_assigned` | Update `status`, `row` `ext`, `refs`, and `note` on own assigned items |
| `update_all` | Update `status`, `row` `ext`, `refs`, and `note` on any item |
| `self_claim` | Atomically claim unassigned, unblocked items |
| `note_any` | Append note-only comments on any non-archived item |
| `reopen` | Transition `done` or `concern` back to `doing` with required note |
| `unassign` | Clear `assignee_node_id` (optionally resetting `status` to `todo`) |
| `release_worker` | Release active bounded-TTL seats |
| `broadcast` | Post messages with `to_node_id = '*'` |
| `close_vote` | Cast `approve`/`veto` votes and invoke `closeLedger` when quorum is met |

Seat rules:

1. **Hashed secrets**: `joinSeat` generates a random `seat_secret` (`lsec_` prefix), stores only `SHA-256(seat_secret)` in `ledger_seat.secret_hash`, and returns the plaintext `seat_secret` once.
2. **TTL bounds**: Every `worker` seat requires an integer `ttl_sec` within `[10, ledger.max_ttl_sec]` (else `invalid_ttl`). `renewSeat` extends `expires_at` by `ttl_sec`. Stale worker seats (`Date.parse(expires_at) <= now`) are marked released (`released_by = 'ttl_expired'`) and persisted before evaluating seat-authenticated writes or inbox reads.
3. **Seat authentication**: On any ledger that has at least one `ledger_seat` row, every `node` write must present an active `seat_secret`. Missing or unknown secrets fail with `invalid_seat_secret`; expired or released secrets fail with `seat_expired`; presenting a secret belonging to a different `actor.id` fails with `permission_denied`.
4. **Release paths**: A seat can be released by its own holder (`seat_secret`), by the active `leader` (`seat_secret` + `target_node_id`), or by a host `user`/`system` override (`force_actor` + `target_node_id`, including recovering from a crashed leader).

### Room Mailbox (`ledger_message` and `ledger_message_ack`)

Agents coordinate across parallel tasks via an append-only room mailbox without mutating `ledger_item.version`:

- **Message kinds**: `info`, `question`, `conflict`, `decision`.
- **Addressing**: `to_node_id` targets a registered `node_id` (present in `ledger_seat` or `ledger_grant`) or `*` (room broadcast). Sending to an unknown `node_id` fails with `unknown_recipient` and returns `details.known_nodes`. In `orchestrator` rooms, broadcast (`*`) requires `leader` or `can_add_item = 1` (else `permission_denied`); in `team` rooms, all peers may broadcast.
- **Bounds**: `body` is 1..32,768 UTF-8 bytes; each non-broadcast recipient holds at most 262,144 unacknowledged bytes (else `inbox_full`).
- **Delivery and wakeup**: Agents pull unread messages by monotonic cursor (`since_seq`), receive an `unread_messages` count piggybacked on `ledger_update_item` and `renewSeat`, acknowledge messages per-node in `ledger_message_ack`, or run `ledger watch --once` as a background task that exits `0` as soon as a matching message arrives.

## 8. Five Tools, Concurrency, Refs, and Replay

Agents interact with a ledger exclusively through five operations:

| Operation | Purpose |
| --- | --- |
| `ledger_read` | Read ledger metadata, columns, items, and optional events |
| `ledger_add_items` | Batch-add 1..N items in one atomic request |
| `ledger_update_item` | Update fields, `ext`, `refs`, archive state, or append a note |
| `ledger_add_column` | Declare a new custom column |
| `ledger_update_column` | Edit label, description, append options, or deprecate |

### Optimistic Concurrency (`expected_version`)

- Any `ledger_update_item` call that mutates fields (`set` or `archive`) must supply `expected_version` matching the current `ledger_item.version`. A mismatch fails with `version_conflict`.
- A note-only `ledger_update_item` call (supplying `note` with no `set` and no `archive`) does not require `expected_version`.
- Every event targeting an item increments `ledger_item.version` by 1.

### Evidence References (`refs`)

- The server merges `{job_id, node, session_ref}` into `refs` only when the write creates an item or explicitly passes `set.refs`.
- A note-only update never mutates `refs`, preserving exact equality between event replay and `ledger_item`.
- Callers provide `{file, line}` and `{url}` entries in `refs`; the server validates that any `url` uses `http://` or `https://`.
- Updating `refs` counts as a field mutation and requires `expected_version`.

### Event Payload and Deterministic Replay

- `ledger_event.payload` stores the after-image of mutated fields and never duplicates `note`. Notes live solely in `ledger_event.note`.
- Replaying all `ledger_event` rows for a ledger in ascending `seq` order must reconstruct `ledger_item` identically:
  - `created_by_*` and `created_at` come from `item.added`.
  - `updated_by_*` and `updated_at` come from the latest event for that item.
  - `latest_note*` fields come from the latest event for that item with a non-null `note`.
  - `version` equals the count of events for that item.

## 9. Human-Readable Export (`markdown` and `csv`)

The engine provides a read-only export view (`exportLedger` / `ledger export`) so humans can inspect ledger state without reading raw JSON:

- **Supported formats**: `markdown` (alias `md`) and `csv`. Any other format value fails with `invalid_input`.
- **Markdown**: Renders a heading with ledger metadata (`ledger_id`, `workflow_id`, `run_id`, `status`, status counts), a GitHub-Flavored Markdown table of active items (`Code`, `Title`, `Status`, `Assignee`, `Version`, `Latest Note`, followed by custom columns ordered by `position`), and a separate `Archived Items` table when `include_archived` is enabled and archived items exist. Pipe characters (`|`), line breaks, and `<`/`>` in cell values are escaped so agent text never breaks table structure or injects raw HTML.
- **CSV**: Renders RFC 4180 output with header columns `code,title,status,assignee_node_id,version,latest_note,refs,archived_at` followed by custom column `key`s ordered by `position`. Fields containing commas, quotes, or newlines are double-quoted with internal quotes doubled (`""`). Structured values (`multi_enum`, `refs`) are JSON-encoded.
- Export is strictly read-only and never writes to `ledger_request` or `ledger_event`.

## 10. Ledger Lifecycle

- A ledger opens with `status = 'open'` when a workflow run starts. `createLedger` may pre-seed `columns` (recorded under `system:bootstrap`) so quality gates such as `dod_evidence` (`required_for_done = 1`) are active before any agent joins.
- Pausing for human input (`NEEDS_CONTEXT`), failing, or interrupting a run keeps the ledger `open` so retries and resumes continue writing.
- Closing a ledger (`status = 'closed'`, `closed_at` set) occurs only when a run completes or is explicitly cancelled. When invoked with a `seat_secret`:
  - In `orchestrator` rooms, only the active `leader` seat may close (`permission_denied` for workers).
  - In `team` rooms, any active peer seat may close once at least one active item exists and every active item has `status = 'done'` (else `ledger_not_ready_to_close` with `details.unfinished`).
  - In `council` rooms, any active seat holding `close_vote` may close once: (1) at least one active item exists and all active items have `status = 'done'`, (2) zero active `veto` votes exist in `ledger_close_vote` (else `close_vetoed`), and (3) every role in `ledger.close_quorum` (default `["planner","auditor"]`, or all roles with `close_vote` when custom roles are supplied) has at least one active seat whose latest vote is `approve` (else `close_quorum_not_met`).
  - Host calls without `seat_secret` close unconditionally.
- On a `closed` ledger, new write requests fail with `ledger_closed`, idempotent retries of previously recorded `(actor, idempotency_key, attempt)` return their stored `response`, and `ledger_read` remains available.

## 11. Error Codes

| Code | Trigger |
| --- | --- |
| `ledger_not_found` | Target `ledger_id` does not exist |
| `ledger_closed` | New write attempted on a closed ledger |
| `request_conflict` | Reused `(actor, idempotency_key, attempt)` with different payload hash |
| `permission_denied` | Actor lacks required grant or column `owner` policy |
| `item_not_found` | Target `item_id` does not exist in the ledger |
| `item_archived` | Non-unarchive write attempted on an archived item |
| `version_conflict` | `expected_version` missing on field mutation or does not match current version |
| `invalid_transition` | Status transition violates the transition table |
| `note_required` | Status transition requires a non-empty note |
| `missing_required_column` | Transition to `done`/`concern` missing a `required_for_done` column |
| `column_not_found` | Target `column_id` or `key` does not exist |
| `column_conflict` | Duplicate column `key` declared with a different `type` |
| `column_limit_exceeded` | Ledger already has 20 active custom columns |
| `invalid_column_policy` | Column combines `required_for_done = 1` with `write_policy = 'owner'` |
| `unknown_column` | Undeclared key written to `ext` |
| `invalid_ext_value` | Value in `ext` fails column type validation |
| `invalid_input` | Malformed argument, reserved key, invalid URL, or archive combined with `set` |
| `room_full` | Active worker seats reached `ledger.max_seats` |
| `seat_already_taken` | Leader seat already occupied or `node_id` already holds an active seat |
| `seat_role_unavailable` | Leader role requested in a `team` room |
| `invalid_ttl` | Worker `ttl_sec` outside `[10, ledger.max_ttl_sec]` |
| `invalid_seat_secret` | Missing or unrecognized `seat_secret` on a seat-managed ledger |
| `seat_expired` | Presented `seat_secret` belongs to a released or TTL-expired seat |
| `item_blocked_by_dependency` | Item cannot be claimed or started while a `blocked_by` item is not `done` |
| `inbox_full` | Target recipient has exceeded 262,144 unacknowledged bytes in `ledger_message` |
| `unknown_recipient` | Target `to_node_id` is neither `*` nor a known node in `ledger_seat` or `ledger_grant` |
| `ledger_not_ready_to_close` | Team peer attempted to close a ledger with zero active items or unfinished active items |
| `close_quorum_not_met` | Required roles in `ledger.close_quorum` have not all cast an active `approve` vote |
| `close_vetoed` | One or more seats hold an active `veto` vote blocking `council` close |

## 12. Verification Suite

The test suite (`npm/ledger/test/ledger.test.js`) must verify all 14 regression cases with `PRAGMA foreign_keys = ON`:

1. Create an item with foreign keys enabled.
2. Record both `item.*` and `column.*` events under composite foreign keys.
3. Reject `UPDATE`, `DELETE`, and `INSERT OR REPLACE` (by `event_id` or `(ledger_id, seq)`) on `ledger_event`.
4. Reject events missing `request_id` or referencing a `request_id` from another ledger.
5. Batch-add 3 items in 1 request producing 3 events with shared `request_id`; retry with same `(key, attempt)` returns stored response and creates 0 new events.
6. Re-execute a node with the same `idempotency_key` and incremented `attempt` and succeed.
7. Reject reserved column key (`status`), malformed key (`Bad Key!`), and `enum` missing `options`.
8. Reject declaring a column with both `required_for_done = 1` and `write_policy = 'owner'`.
9. Reject `INSERT OR REPLACE` (same `request_id` or same natural key), `UPDATE`, and `DELETE` on `ledger_request`.
10. Reject new writes on a `closed` ledger while allowing idempotent retry of an existing key to return its stored response.
11. Reject mismatched `expected_version` with `version_conflict`; allow note-only update without `expected_version`.
12. Reject transitions into `concern` or `blocked` without a note.
13. Reject `archive: true` combined with `set`; reject updates on archived items; allow `archive: false` to restore.
14. Verify deterministic replay of `ledger_event` equals `ledger_item` across all fields.

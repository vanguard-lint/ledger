'use strict';

const SCHEMA_SQL = `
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
  max_wip_per_node INTEGER CHECK (max_wip_per_node IS NULL OR max_wip_per_node >= 1),
  max_reopens  INTEGER CHECK (max_reopens IS NULL OR max_reopens >= 0),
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
  owned_paths         TEXT NOT NULL DEFAULT '[]'
                        CHECK (json_valid(owned_paths) AND json_type(owned_paths) = 'array'),
  requires_review     INTEGER NOT NULL DEFAULT 0 CHECK (requires_review IN (0, 1)),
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

CREATE TABLE IF NOT EXISTS ledger_item_review (
  review_id  TEXT PRIMARY KEY NOT NULL,
  ledger_id  TEXT NOT NULL REFERENCES ledger(ledger_id),
  item_id    TEXT NOT NULL,
  seat_id    TEXT NOT NULL REFERENCES ledger_seat(seat_id),
  node_id    TEXT NOT NULL,
  role       TEXT NOT NULL,
  verdict    TEXT NOT NULL CHECK (verdict IN ('approve','reject')),
  commit_sha TEXT NOT NULL CHECK (length(commit_sha) BETWEEN 4 AND 64),
  reason     TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  FOREIGN KEY (ledger_id, item_id) REFERENCES ledger_item (ledger_id, item_id)
);
CREATE INDEX IF NOT EXISTS idx_ledger_item_review_item
  ON ledger_item_review (ledger_id, item_id, created_at);

CREATE TRIGGER IF NOT EXISTS trg_ledger_item_review_no_update BEFORE UPDATE ON ledger_item_review
BEGIN SELECT RAISE(ABORT, 'ledger_item_review is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_ledger_item_review_no_delete BEFORE DELETE ON ledger_item_review
BEGIN SELECT RAISE(ABORT, 'ledger_item_review is append-only'); END;
`;

module.exports = { SCHEMA_SQL };

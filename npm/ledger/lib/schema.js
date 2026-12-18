'use strict';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS ledger (
  ledger_id    TEXT PRIMARY KEY NOT NULL,
  workflow_id  TEXT NOT NULL,
  run_id       TEXT NOT NULL,
  name         TEXT NOT NULL DEFAULT 'main',
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  last_seq     INTEGER NOT NULL DEFAULT 0,
  last_item_no INTEGER NOT NULL DEFAULT 0,
  project_id   TEXT,
  created_at   TEXT NOT NULL,
  closed_at    TEXT,
  UNIQUE (run_id, name)
);
CREATE INDEX IF NOT EXISTS idx_ledger_project ON ledger(project_id);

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
`;

module.exports = { SCHEMA_SQL };

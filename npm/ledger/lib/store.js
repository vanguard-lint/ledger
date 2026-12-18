'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { SCHEMA_SQL } = require('./schema');
const { generateUlid } = require('./ulid');
const { formatLedger } = require('./export');
const {
  ERROR_CODES,
  LedgerError,
  COLUMN_TYPES,
  hashRequest,
  validateActor,
  validateIdempotency,
  validateRefs,
  validateNote,
  validateColumnKey,
  validateColumnOptions,
  validateStatusTransition,
  validateExtValue,
} = require('./validation');

const STRUCTURAL_FIELDS = new Set([
  'title', 'description', 'assignee_node_id', 'parent_id', 'position',
]);

const ALLOWED_SET_FIELDS = new Set([
  'title', 'description', 'assignee_node_id', 'parent_id', 'position',
  'status', 'refs', 'ext',
]);

function nowIso() {
  return new Date().toISOString();
}

function parseItemRow(row) {
  return {
    ...row,
    refs: JSON.parse(row.refs),
    ext: JSON.parse(row.ext),
  };
}

function parseColumnRow(row) {
  return {
    ...row,
    options: row.options ? JSON.parse(row.options) : null,
    required_for_done: Boolean(row.required_for_done),
  };
}

function mergeRunContextRefs(baseRefs, runContext) {
  const merged = { ...(baseRefs || {}) };
  if (runContext && typeof runContext === 'object') {
    if (runContext.job_id !== undefined) merged.job_id = runContext.job_id;
    if (runContext.node !== undefined) merged.node = runContext.node;
    if (runContext.session_ref !== undefined) merged.session_ref = runContext.session_ref;
  }
  return merged;
}

class LedgerStore {
  constructor(dbPath = ':memory:') {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      const dir = path.dirname(path.resolve(dbPath));
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec(SCHEMA_SQL);
  }

  close() {
    this.db.close();
  }

  _withWriteTx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error if already rolled back
      }
      throw err;
    }
  }

  _getLedgerOrThrow(ledgerId) {
    const ledger = this.db
      .prepare('SELECT * FROM ledger WHERE ledger_id = ?')
      .get(ledgerId);
    if (!ledger) {
      throw new LedgerError(ERROR_CODES.LEDGER_NOT_FOUND, `ledger not found: ${ledgerId}`);
    }
    return ledger;
  }

  _getGrant(ledgerId, nodeId) {
    return this.db
      .prepare('SELECT * FROM ledger_grant WHERE ledger_id = ? AND node_id = ?')
      .get(ledgerId, nodeId) || null;
  }

  _getKnownNodes(ledgerId) {
    const rows = this.db
      .prepare('SELECT node_id FROM ledger_grant WHERE ledger_id = ?')
      .all(ledgerId);
    return new Set(rows.map((r) => r.node_id));
  }

  _getItemCodes(ledgerId) {
    const rows = this.db
      .prepare('SELECT code FROM ledger_item WHERE ledger_id = ?')
      .all(ledgerId);
    return new Set(rows.map((r) => r.code));
  }

  _getColumnsMap(ledgerId) {
    const rows = this.db
      .prepare('SELECT * FROM ledger_column WHERE ledger_id = ? ORDER BY position ASC')
      .all(ledgerId);
    const map = new Map();
    for (const r of rows) {
      map.set(r.key, r);
    }
    return map;
  }

  _executeIdempotentWrite({ ledgerId, actor, idempotencyKey, attempt = 1, op, requestPayload, execute }) {
    validateActor(actor);
    validateIdempotency(idempotencyKey, attempt);
    const requestHash = hashRequest(op, requestPayload);

    return this._withWriteTx(() => {
      const ledger = this._getLedgerOrThrow(ledgerId);

      const existingReq = this.db
        .prepare(
          `SELECT request_id, request_hash, response
             FROM ledger_request
            WHERE ledger_id = ? AND actor_type = ? AND actor_id = ?
              AND idempotency_key = ? AND attempt = ?`
        )
        .get(ledgerId, actor.type, actor.id, idempotencyKey, attempt);

      if (existingReq) {
        if (existingReq.request_hash === requestHash) {
          return JSON.parse(existingReq.response);
        }
        throw new LedgerError(
          ERROR_CODES.REQUEST_CONFLICT,
          `idempotency key "${idempotencyKey}" (attempt ${attempt}) reused with different payload`
        );
      }

      if (ledger.status === 'closed') {
        throw new LedgerError(ERROR_CODES.LEDGER_CLOSED, `ledger "${ledgerId}" is closed`);
      }

      const requestId = generateUlid('lr_');
      const timestamp = nowIso();

      const { response, commitMutations } = execute({
        ledger,
        requestId,
        timestamp,
        actor,
        attempt,
      });

      const responseJson = JSON.stringify(response);

      this.db
        .prepare(
          `INSERT INTO ledger_request
             (request_id, ledger_id, actor_type, actor_id, idempotency_key, attempt, request_hash, response, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          requestId,
          ledgerId,
          actor.type,
          actor.id,
          idempotencyKey,
          attempt,
          requestHash,
          responseJson,
          timestamp
        );

      commitMutations();
      return response;
    });
  }

  // --- Lifecycle helpers ---

  createLedger({ workflow_id, run_id, name = 'main', project_id = null, grants = [] }) {
    if (typeof workflow_id !== 'string' || !workflow_id.trim()) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'workflow_id is required');
    }
    if (typeof run_id !== 'string' || !run_id.trim()) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'run_id is required');
    }
    return this._withWriteTx(() => {
      const ledgerId = generateUlid('lg_');
      const createdAt = nowIso();
      this.db
        .prepare(
          `INSERT INTO ledger (ledger_id, workflow_id, run_id, name, status, last_seq, last_item_no, project_id, created_at)
           VALUES (?, ?, ?, ?, 'open', 0, 0, ?, ?)`
        )
        .run(ledgerId, workflow_id, run_id, name, project_id, createdAt);

      for (const g of grants) {
        this._upsertGrantInTx(ledgerId, g);
      }
      return this.db.prepare('SELECT * FROM ledger WHERE ledger_id = ?').get(ledgerId);
    });
  }

  _upsertGrantInTx(ledgerId, { node_id, can_add_item = false, update_scope = 'none', can_add_column = false }) {
    if (typeof node_id !== 'string' || !node_id.trim()) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'node_id is required');
    }
    if (!['none', 'assigned', 'all'].includes(update_scope)) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, `invalid update_scope: ${update_scope}`);
    }
    const existing = this._getGrant(ledgerId, node_id);
    if (existing) {
      this.db
        .prepare(
          `UPDATE ledger_grant
              SET can_add_item = ?, update_scope = ?, can_add_column = ?
            WHERE ledger_id = ? AND node_id = ?`
        )
        .run(can_add_item ? 1 : 0, update_scope, can_add_column ? 1 : 0, ledgerId, node_id);
    } else {
      this.db
        .prepare(
          `INSERT INTO ledger_grant (ledger_id, node_id, can_add_item, update_scope, can_add_column)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(ledgerId, node_id, can_add_item ? 1 : 0, update_scope, can_add_column ? 1 : 0);
    }
    return this._getGrant(ledgerId, node_id);
  }

  grantNode(ledgerId, grant) {
    return this._withWriteTx(() => {
      this._getLedgerOrThrow(ledgerId);
      return this._upsertGrantInTx(ledgerId, grant);
    });
  }

  closeLedger(ledgerId) {
    return this._withWriteTx(() => {
      const ledger = this._getLedgerOrThrow(ledgerId);
      if (ledger.status === 'closed') return ledger;
      const closedAt = nowIso();
      this.db
        .prepare(`UPDATE ledger SET status = 'closed', closed_at = ? WHERE ledger_id = ?`)
        .run(closedAt, ledgerId);
      return this.db.prepare('SELECT * FROM ledger WHERE ledger_id = ?').get(ledgerId);
    });
  }

  // --- Tool 1: ledger_read ---

  ledgerRead({
    ledger_id,
    include_archived = false,
    include_deprecated_columns = false,
    include_events = false,
    status = undefined,
    assignee_node_id = undefined,
  }) {
    const ledger = this._getLedgerOrThrow(ledger_id);

    const colSql = include_deprecated_columns
      ? 'SELECT * FROM ledger_column WHERE ledger_id = ? ORDER BY position ASC'
      : 'SELECT * FROM ledger_column WHERE ledger_id = ? AND deprecated_at IS NULL ORDER BY position ASC';
    const columns = this.db.prepare(colSql).all(ledger_id).map(parseColumnRow);

    const clauses = ['ledger_id = ?'];
    const params = [ledger_id];
    if (!include_archived) {
      clauses.push('archived_at IS NULL');
    }
    if (status !== undefined) {
      clauses.push('status = ?');
      params.push(status);
    }
    if (assignee_node_id !== undefined) {
      clauses.push('assignee_node_id = ?');
      params.push(assignee_node_id);
    }

    const items = this.db
      .prepare(`SELECT * FROM ledger_item WHERE ${clauses.join(' AND ')} ORDER BY position ASC`)
      .all(...params)
      .map(parseItemRow);

    const result = { ledger, columns, items };
    if (include_events) {
      result.events = this.db
        .prepare('SELECT * FROM ledger_event WHERE ledger_id = ? ORDER BY seq ASC')
        .all(ledger_id)
        .map((e) => ({ ...e, payload: JSON.parse(e.payload) }));
    }
    return result;
  }

  // --- Tool 2: ledger_add_column ---

  ledgerAddColumn({
    ledger_id,
    actor,
    idempotency_key,
    attempt = 1,
    key,
    label,
    type,
    description,
    options = null,
    write_policy = 'row',
    required_for_done = false,
  }) {
    const requestPayload = {
      key,
      label,
      type,
      description,
      options,
      write_policy,
      required_for_done: Boolean(required_for_done),
    };

    return this._executeIdempotentWrite({
      ledgerId: ledger_id,
      actor,
      idempotencyKey: idempotency_key,
      attempt,
      op: 'ledger_add_column',
      requestPayload,
      execute: ({ ledger, requestId, timestamp }) => {
        if (actor.type === 'node') {
          const grant = this._getGrant(ledger_id, actor.id);
          if (!grant || !grant.can_add_column) {
            throw new LedgerError(ERROR_CODES.PERMISSION_DENIED, `node "${actor.id}" lacks can_add_column`);
          }
        }

        validateColumnKey(key);
        if (typeof label !== 'string' || !label.trim()) {
          throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'column label is required');
        }
        if (!COLUMN_TYPES.has(type)) {
          throw new LedgerError(ERROR_CODES.INVALID_INPUT, `invalid column type: ${type}`);
        }
        if (typeof description !== 'string' || !description.trim()) {
          throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'column description is required');
        }
        if (!['row', 'owner'].includes(write_policy)) {
          throw new LedgerError(ERROR_CODES.INVALID_INPUT, `invalid write_policy: ${write_policy}`);
        }
        const reqDone = Boolean(required_for_done);
        if (reqDone && write_policy === 'owner') {
          throw new LedgerError(
            ERROR_CODES.INVALID_COLUMN_POLICY,
            'required_for_done cannot be combined with write_policy "owner"'
          );
        }

        const normalizedOptions = validateColumnOptions(type, options);
        const existingCols = this._getColumnsMap(ledger_id);
        const existing = existingCols.get(key);

        if (existing) {
          if (existing.type === type) {
            return {
              response: { column: parseColumnRow(existing), created: false },
              commitMutations: () => {},
            };
          }
          throw new LedgerError(
            ERROR_CODES.COLUMN_CONFLICT,
            `column "${key}" already exists with type "${existing.type}"`
          );
        }

        const activeCount = [...existingCols.values()].filter((c) => c.deprecated_at === null).length;
        if (activeCount >= 20) {
          throw new LedgerError(
            ERROR_CODES.COLUMN_LIMIT_EXCEEDED,
            'ledger has reached the maximum of 20 active custom columns'
          );
        }

        const maxPosRow = this.db
          .prepare('SELECT COALESCE(MAX(position), 0) AS max_pos FROM ledger_column WHERE ledger_id = ?')
          .get(ledger_id);
        const position = (maxPosRow ? maxPosRow.max_pos : 0) + 1000;
        const columnId = generateUlid('lc_');
        const nextSeq = ledger.last_seq + 1;
        const optionsJson = normalizedOptions ? JSON.stringify(normalizedOptions) : null;

        const columnRecord = {
          column_id: columnId,
          ledger_id,
          key,
          label,
          type,
          description,
          options: normalizedOptions,
          write_policy,
          required_for_done: reqDone,
          position,
          created_by_type: actor.type,
          created_by_id: actor.id,
          created_at: timestamp,
          deprecated_at: null,
        };

        const eventPayload = {
          key,
          label,
          type,
          description,
          options: normalizedOptions,
          write_policy,
          required_for_done: reqDone,
          position,
        };

        return {
          response: { column: columnRecord, created: true },
          commitMutations: () => {
            this.db
              .prepare(
                `INSERT INTO ledger_column
                   (column_id, ledger_id, key, label, type, description, options, write_policy,
                    required_for_done, position, created_by_type, created_by_id, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
              )
              .run(
                columnId,
                ledger_id,
                key,
                label,
                type,
                description,
                optionsJson,
                write_policy,
                reqDone ? 1 : 0,
                position,
                actor.type,
                actor.id,
                timestamp
              );

            this.db
              .prepare(
                `INSERT INTO ledger_event
                   (event_id, ledger_id, seq, type, item_id, column_id, request_id, payload, note, actor_type, actor_id, attempt, created_at)
                 VALUES (?, ?, ?, 'column.added', NULL, ?, ?, ?, NULL, ?, ?, ?, ?)`
              )
              .run(
                generateUlid('le_'),
                ledger_id,
                nextSeq,
                columnId,
                requestId,
                JSON.stringify(eventPayload),
                actor.type,
                actor.id,
                attempt,
                timestamp
              );

            this.db
              .prepare('UPDATE ledger SET last_seq = ? WHERE ledger_id = ?')
              .run(nextSeq, ledger_id);
          },
        };
      },
    });
  }

  // --- Tool 3: ledger_update_column ---

  ledgerUpdateColumn({
    ledger_id,
    actor,
    idempotency_key,
    attempt = 1,
    column_id = undefined,
    key = undefined,
    label = undefined,
    description = undefined,
    add_options = undefined,
    deprecate = undefined,
  }) {
    const requestPayload = { column_id, key, label, description, add_options, deprecate };

    return this._executeIdempotentWrite({
      ledgerId: ledger_id,
      actor,
      idempotencyKey: idempotency_key,
      attempt,
      op: 'ledger_update_column',
      requestPayload,
      execute: ({ ledger, requestId, timestamp }) => {
        const col = column_id
          ? this.db
              .prepare('SELECT * FROM ledger_column WHERE ledger_id = ? AND column_id = ?')
              .get(ledger_id, column_id)
          : this.db
              .prepare('SELECT * FROM ledger_column WHERE ledger_id = ? AND key = ?')
              .get(ledger_id, key);

        if (!col) {
          throw new LedgerError(
            ERROR_CODES.COLUMN_NOT_FOUND,
            `column not found: ${column_id || key}`
          );
        }

        if (actor.type === 'node') {
          const grant = this._getGrant(ledger_id, actor.id);
          const isCreator = col.created_by_type === 'node' && col.created_by_id === actor.id;
          if (!grant || !grant.can_add_column || (!isCreator && !grant.can_add_item)) {
            throw new LedgerError(
              ERROR_CODES.PERMISSION_DENIED,
              `node "${actor.id}" lacks permission to update column "${col.key}"`
            );
          }
        }

        let nextLabel = col.label;
        let nextDescription = col.description;
        let nextOptions = col.options ? JSON.parse(col.options) : null;
        let nextDeprecatedAt = col.deprecated_at;
        const changes = {};

        if (label !== undefined) {
          if (typeof label !== 'string' || !label.trim()) {
            throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'label must be a non-empty string');
          }
          nextLabel = label;
          changes.label = label;
        }

        if (description !== undefined) {
          if (typeof description !== 'string' || !description.trim()) {
            throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'description must be a non-empty string');
          }
          nextDescription = description;
          changes.description = description;
        }

        if (add_options !== undefined) {
          if (col.type !== 'enum' && col.type !== 'multi_enum') {
            throw new LedgerError(
              ERROR_CODES.INVALID_INPUT,
              `cannot add_options on non-enum column "${col.key}"`
            );
          }
          if (!Array.isArray(add_options) || add_options.length === 0) {
            throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'add_options must be a non-empty array');
          }
          for (const o of add_options) {
            if (typeof o !== 'string' || !o.length) {
              throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'each option must be a non-empty string');
            }
          }
          const merged = [...new Set([...(nextOptions || []), ...add_options])];
          nextOptions = merged;
          changes.options = merged;
        }

        let eventType = 'column.updated';
        if (deprecate === true) {
          nextDeprecatedAt = nextDeprecatedAt || timestamp;
          changes.deprecated_at = nextDeprecatedAt;
          eventType = 'column.deprecated';
        } else if (deprecate === false) {
          throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'deprecated columns cannot be un-deprecated');
        }

        if (Object.keys(changes).length === 0) {
          throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'no column changes provided');
        }

        const nextSeq = ledger.last_seq + 1;
        const updatedColumn = {
          ...parseColumnRow(col),
          label: nextLabel,
          description: nextDescription,
          options: nextOptions,
          deprecated_at: nextDeprecatedAt,
        };

        return {
          response: { column: updatedColumn },
          commitMutations: () => {
            this.db
              .prepare(
                `UPDATE ledger_column
                    SET label = ?, description = ?, options = ?, deprecated_at = ?
                  WHERE column_id = ?`
              )
              .run(
                nextLabel,
                nextDescription,
                nextOptions ? JSON.stringify(nextOptions) : null,
                nextDeprecatedAt,
                col.column_id
              );

            this.db
              .prepare(
                `INSERT INTO ledger_event
                   (event_id, ledger_id, seq, type, item_id, column_id, request_id, payload, note, actor_type, actor_id, attempt, created_at)
                 VALUES (?, ?, ?, ?, NULL, ?, ?, ?, NULL, ?, ?, ?, ?)`
              )
              .run(
                generateUlid('le_'),
                ledger_id,
                nextSeq,
                eventType,
                col.column_id,
                requestId,
                JSON.stringify(changes),
                actor.type,
                actor.id,
                attempt,
                timestamp
              );

            this.db
              .prepare('UPDATE ledger SET last_seq = ? WHERE ledger_id = ?')
              .run(nextSeq, ledger_id);
          },
        };
      },
    });
  }

  // --- Tool 4: ledger_add_items ---

  ledgerAddItems({
    ledger_id,
    actor,
    idempotency_key,
    attempt = 1,
    items,
    run_context = undefined,
  }) {
    const requestPayload = { items, run_context };

    return this._executeIdempotentWrite({
      ledgerId: ledger_id,
      actor,
      idempotencyKey: idempotency_key,
      attempt,
      op: 'ledger_add_items',
      requestPayload,
      execute: ({ ledger, requestId, timestamp }) => {
        if (actor.type === 'node') {
          const grant = this._getGrant(ledger_id, actor.id);
          if (!grant || !grant.can_add_item) {
            throw new LedgerError(ERROR_CODES.PERMISSION_DENIED, `node "${actor.id}" lacks can_add_item`);
          }
        }

        if (!Array.isArray(items) || items.length === 0) {
          throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'items must be a non-empty array');
        }

        const columnsMap = this._getColumnsMap(ledger_id);
        const knownNodes = this._getKnownNodes(ledger_id);
        const itemCodes = this._getItemCodes(ledger_id);

        const maxPosRow = this.db
          .prepare('SELECT COALESCE(MAX(position), 0) AS max_pos FROM ledger_item WHERE ledger_id = ?')
          .get(ledger_id);
        let nextPos = maxPosRow ? maxPosRow.max_pos : 0;
        let nextItemNo = ledger.last_item_no;
        let nextSeq = ledger.last_seq;

        const prepared = [];

        for (const raw of items) {
          if (!raw || typeof raw !== 'object') {
            throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'each item must be an object');
          }
          if (typeof raw.title !== 'string' || raw.title.length < 1 || raw.title.length > 300) {
            throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'item title must be 1..300 characters');
          }
          const description = raw.description === undefined ? '' : raw.description;
          if (typeof description !== 'string') {
            throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'item description must be a string');
          }
          const status = raw.status === undefined ? 'todo' : raw.status;
          if (!['todo', 'doing', 'done', 'concern', 'blocked'].includes(status)) {
            throw new LedgerError(ERROR_CODES.INVALID_INPUT, `invalid initial status: ${status}`);
          }
          const note = validateNote(raw.note);

          if (raw.parent_id !== undefined && raw.parent_id !== null) {
            const parent = this.db
              .prepare('SELECT item_id FROM ledger_item WHERE ledger_id = ? AND item_id = ?')
              .get(ledger_id, raw.parent_id);
            if (!parent) {
              throw new LedgerError(ERROR_CODES.ITEM_NOT_FOUND, `parent_id not found: ${raw.parent_id}`);
            }
          }

          validateRefs(raw.refs);
          const finalRefs = mergeRunContextRefs(raw.refs || {}, run_context);

          const finalExt = {};
          if (raw.ext !== undefined) {
            if (raw.ext === null || typeof raw.ext !== 'object' || Array.isArray(raw.ext)) {
              throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'item ext must be a JSON object');
            }
            for (const [k, v] of Object.entries(raw.ext)) {
              const col = columnsMap.get(k);
              if (!col) {
                throw new LedgerError(ERROR_CODES.UNKNOWN_COLUMN, `undeclared custom column "${k}"`);
              }
              if (col.write_policy === 'owner' && actor.type === 'node') {
                if (!(col.created_by_type === 'node' && col.created_by_id === actor.id)) {
                  throw new LedgerError(
                    ERROR_CODES.PERMISSION_DENIED,
                    `column "${k}" is owner-only`
                  );
                }
              }
              if (v !== null) {
                validateExtValue(col, v, { knownNodes, itemCodes });
                finalExt[k] = v;
              }
            }
          }

          if (status === 'done' || status === 'concern') {
            for (const col of columnsMap.values()) {
              if (col.deprecated_at === null && col.required_for_done === 1 && finalExt[col.key] === undefined) {
                throw new LedgerError(
                  ERROR_CODES.MISSING_REQUIRED_COLUMN,
                  `missing required_for_done column "${col.key}"`
                );
              }
            }
          }

          nextItemNo += 1;
          nextSeq += 1;
          const code = raw.code || `ITEM-${String(nextItemNo).padStart(3, '0')}`;
          if (itemCodes.has(code)) {
            throw new LedgerError(ERROR_CODES.INVALID_INPUT, `duplicate item code "${code}"`);
          }
          itemCodes.add(code);

          const position = typeof raw.position === 'number' ? raw.position : (nextPos += 1000);
          const itemId = generateUlid('li_');

          const itemRecord = {
            item_id: itemId,
            ledger_id,
            code,
            parent_id: raw.parent_id ?? null,
            position,
            title: raw.title,
            description,
            assignee_node_id: raw.assignee_node_id ?? null,
            status,
            refs: finalRefs,
            latest_note: note,
            latest_note_by_type: note !== null ? actor.type : null,
            latest_note_by_id: note !== null ? actor.id : null,
            latest_note_at: note !== null ? timestamp : null,
            ext: finalExt,
            version: 1,
            created_by_type: actor.type,
            created_by_id: actor.id,
            created_at: timestamp,
            updated_by_type: actor.type,
            updated_by_id: actor.id,
            updated_at: timestamp,
            archived_at: null,
          };

          const eventPayload = {
            code,
            parent_id: itemRecord.parent_id,
            position,
            title: itemRecord.title,
            description,
            assignee_node_id: itemRecord.assignee_node_id,
            status,
            refs: finalRefs,
            ext: finalExt,
          };

          prepared.push({ itemRecord, eventPayload, note, seq: nextSeq });
        }

        const finalSeq = nextSeq;
        const finalItemNo = nextItemNo;

        return {
          response: { items: prepared.map((p) => p.itemRecord) },
          commitMutations: () => {
            const insertItem = this.db.prepare(
              `INSERT INTO ledger_item (
                 item_id, ledger_id, code, parent_id, position, title, description,
                 assignee_node_id, status, refs, latest_note, latest_note_by_type,
                 latest_note_by_id, latest_note_at, ext, version,
                 created_by_type, created_by_id, created_at,
                 updated_by_type, updated_by_id, updated_at, archived_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, NULL)`
            );
            const insertEvent = this.db.prepare(
              `INSERT INTO ledger_event
                 (event_id, ledger_id, seq, type, item_id, column_id, request_id, payload, note, actor_type, actor_id, attempt, created_at)
               VALUES (?, ?, ?, 'item.added', ?, NULL, ?, ?, ?, ?, ?, ?, ?)`
            );

            for (const { itemRecord, eventPayload, note, seq } of prepared) {
              insertItem.run(
                itemRecord.item_id,
                ledger_id,
                itemRecord.code,
                itemRecord.parent_id,
                itemRecord.position,
                itemRecord.title,
                itemRecord.description,
                itemRecord.assignee_node_id,
                itemRecord.status,
                JSON.stringify(itemRecord.refs),
                itemRecord.latest_note,
                itemRecord.latest_note_by_type,
                itemRecord.latest_note_by_id,
                itemRecord.latest_note_at,
                JSON.stringify(itemRecord.ext),
                actor.type,
                actor.id,
                timestamp,
                actor.type,
                actor.id,
                timestamp
              );

              insertEvent.run(
                generateUlid('le_'),
                ledger_id,
                seq,
                itemRecord.item_id,
                requestId,
                JSON.stringify(eventPayload),
                note,
                actor.type,
                actor.id,
                attempt,
                timestamp
              );
            }

            this.db
              .prepare('UPDATE ledger SET last_seq = ?, last_item_no = ? WHERE ledger_id = ?')
              .run(finalSeq, finalItemNo, ledger_id);
          },
        };
      },
    });
  }

  // --- Tool 5: ledger_update_item ---

  ledgerUpdateItem({
    ledger_id,
    actor,
    idempotency_key,
    attempt = 1,
    item_id,
    expected_version = undefined,
    set = undefined,
    note = undefined,
    archive = undefined,
    run_context = undefined,
  }) {
    const requestPayload = { item_id, expected_version, set, note, archive, run_context };

    return this._executeIdempotentWrite({
      ledgerId: ledger_id,
      actor,
      idempotencyKey: idempotency_key,
      attempt,
      op: 'ledger_update_item',
      requestPayload,
      execute: ({ ledger, requestId, timestamp }) => {
        const rawItem = this.db
          .prepare('SELECT * FROM ledger_item WHERE ledger_id = ? AND item_id = ?')
          .get(ledger_id, item_id);

        if (!rawItem) {
          throw new LedgerError(ERROR_CODES.ITEM_NOT_FOUND, `item not found: ${item_id}`);
        }

        const item = parseItemRow(rawItem);
        const validatedNote = validateNote(note);
        const hasSet = set !== undefined && set !== null && Object.keys(set).length > 0;
        const hasArchiveFlag = archive !== undefined;

        if (hasArchiveFlag && typeof archive !== 'boolean') {
          throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'archive must be a boolean');
        }
        if (hasArchiveFlag && hasSet) {
          throw new LedgerError(
            ERROR_CODES.INVALID_INPUT,
            'archive cannot be combined with set fields'
          );
        }
        if (!hasArchiveFlag && !hasSet && (validatedNote === null || validatedNote.trim().length === 0)) {
          throw new LedgerError(
            ERROR_CODES.INVALID_INPUT,
            'update must specify set, archive, or a non-empty note'
          );
        }

        const grant = actor.type === 'node' ? this._getGrant(ledger_id, actor.id) : null;

        // Unarchive path
        if (archive === false) {
          if (actor.type === 'node' && (!grant || !grant.can_add_item)) {
            throw new LedgerError(ERROR_CODES.PERMISSION_DENIED, 'unarchive requires can_add_item');
          }
          if (expected_version !== item.version) {
            throw new LedgerError(
              ERROR_CODES.VERSION_CONFLICT,
              `expected_version ${expected_version} does not match current version ${item.version}`
            );
          }
          const nextVersion = item.version + 1;
          const nextSeq = ledger.last_seq + 1;
          const updatedItem = {
            ...item,
            archived_at: null,
            version: nextVersion,
            updated_by_type: actor.type,
            updated_by_id: actor.id,
            updated_at: timestamp,
            ...(validatedNote !== null
              ? {
                  latest_note: validatedNote,
                  latest_note_by_type: actor.type,
                  latest_note_by_id: actor.id,
                  latest_note_at: timestamp,
                }
              : {}),
          };

          return {
            response: { item: updatedItem },
            commitMutations: () => {
              this.db
                .prepare(
                  `UPDATE ledger_item
                      SET archived_at = NULL,
                          version = ?,
                          updated_by_type = ?,
                          updated_by_id = ?,
                          updated_at = ?,
                          latest_note = ?,
                          latest_note_by_type = ?,
                          latest_note_by_id = ?,
                          latest_note_at = ?
                    WHERE item_id = ?`
                )
                .run(
                  nextVersion,
                  actor.type,
                  actor.id,
                  timestamp,
                  updatedItem.latest_note,
                  updatedItem.latest_note_by_type,
                  updatedItem.latest_note_by_id,
                  updatedItem.latest_note_at,
                  item_id
                );

              this.db
                .prepare(
                  `INSERT INTO ledger_event
                     (event_id, ledger_id, seq, type, item_id, column_id, request_id, payload, note, actor_type, actor_id, attempt, created_at)
                   VALUES (?, ?, ?, 'item.updated', ?, NULL, ?, ?, ?, ?, ?, ?, ?)`
                )
                .run(
                  generateUlid('le_'),
                  ledger_id,
                  nextSeq,
                  item_id,
                  requestId,
                  JSON.stringify({ archived_at: null }),
                  validatedNote,
                  actor.type,
                  actor.id,
                  attempt,
                  timestamp
                );

              this.db
                .prepare('UPDATE ledger SET last_seq = ? WHERE ledger_id = ?')
                .run(nextSeq, ledger_id);
            },
          };
        }

        // Archived guard for all non-unarchive paths
        if (item.archived_at !== null) {
          throw new LedgerError(ERROR_CODES.ITEM_ARCHIVED, `item "${item_id}" is archived`);
        }

        // Archive path
        if (archive === true) {
          if (actor.type === 'node' && (!grant || !grant.can_add_item)) {
            throw new LedgerError(ERROR_CODES.PERMISSION_DENIED, 'archive requires can_add_item');
          }
          if (expected_version !== item.version) {
            throw new LedgerError(
              ERROR_CODES.VERSION_CONFLICT,
              `expected_version ${expected_version} does not match current version ${item.version}`
            );
          }
          const nextVersion = item.version + 1;
          const nextSeq = ledger.last_seq + 1;
          const updatedItem = {
            ...item,
            archived_at: timestamp,
            version: nextVersion,
            updated_by_type: actor.type,
            updated_by_id: actor.id,
            updated_at: timestamp,
            ...(validatedNote !== null
              ? {
                  latest_note: validatedNote,
                  latest_note_by_type: actor.type,
                  latest_note_by_id: actor.id,
                  latest_note_at: timestamp,
                }
              : {}),
          };

          return {
            response: { item: updatedItem },
            commitMutations: () => {
              this.db
                .prepare(
                  `UPDATE ledger_item
                      SET archived_at = ?,
                          version = ?,
                          updated_by_type = ?,
                          updated_by_id = ?,
                          updated_at = ?,
                          latest_note = ?,
                          latest_note_by_type = ?,
                          latest_note_by_id = ?,
                          latest_note_at = ?
                    WHERE item_id = ?`
                )
                .run(
                  timestamp,
                  nextVersion,
                  actor.type,
                  actor.id,
                  timestamp,
                  updatedItem.latest_note,
                  updatedItem.latest_note_by_type,
                  updatedItem.latest_note_by_id,
                  updatedItem.latest_note_at,
                  item_id
                );

              this.db
                .prepare(
                  `INSERT INTO ledger_event
                     (event_id, ledger_id, seq, type, item_id, column_id, request_id, payload, note, actor_type, actor_id, attempt, created_at)
                   VALUES (?, ?, ?, 'item.archived', ?, NULL, ?, ?, ?, ?, ?, ?, ?)`
                )
                .run(
                  generateUlid('le_'),
                  ledger_id,
                  nextSeq,
                  item_id,
                  requestId,
                  JSON.stringify({ archived_at: timestamp }),
                  validatedNote,
                  actor.type,
                  actor.id,
                  attempt,
                  timestamp
                );

              this.db
                .prepare('UPDATE ledger SET last_seq = ? WHERE ledger_id = ?')
                .run(nextSeq, ledger_id);
            },
          };
        }

        // Helper for row-level update permission
        const canUpdateRow = () => {
          if (actor.type !== 'node') return true;
          if (!grant) return false;
          if (grant.update_scope === 'all') return true;
          if (grant.update_scope === 'assigned' && item.assignee_node_id === actor.id) return true;
          return false;
        };

        // Note-only path (no set, no archive): exempt from expected_version, never touches refs
        if (!hasSet) {
          if (!canUpdateRow() && !(actor.type === 'node' && grant && grant.can_add_item)) {
            throw new LedgerError(
              ERROR_CODES.PERMISSION_DENIED,
              `actor "${actor.id}" lacks permission to add note on item "${item_id}"`
            );
          }
          const nextVersion = item.version + 1;
          const nextSeq = ledger.last_seq + 1;
          const updatedItem = {
            ...item,
            version: nextVersion,
            updated_by_type: actor.type,
            updated_by_id: actor.id,
            updated_at: timestamp,
            latest_note: validatedNote,
            latest_note_by_type: actor.type,
            latest_note_by_id: actor.id,
            latest_note_at: timestamp,
          };

          return {
            response: { item: updatedItem },
            commitMutations: () => {
              this.db
                .prepare(
                  `UPDATE ledger_item
                      SET version = ?,
                          updated_by_type = ?,
                          updated_by_id = ?,
                          updated_at = ?,
                          latest_note = ?,
                          latest_note_by_type = ?,
                          latest_note_by_id = ?,
                          latest_note_at = ?
                    WHERE item_id = ?`
                )
                .run(
                  nextVersion,
                  actor.type,
                  actor.id,
                  timestamp,
                  validatedNote,
                  actor.type,
                  actor.id,
                  timestamp,
                  item_id
                );

              this.db
                .prepare(
                  `INSERT INTO ledger_event
                     (event_id, ledger_id, seq, type, item_id, column_id, request_id, payload, note, actor_type, actor_id, attempt, created_at)
                   VALUES (?, ?, ?, 'item.updated', ?, NULL, ?, '{}', ?, ?, ?, ?, ?)`
                )
                .run(
                  generateUlid('le_'),
                  ledger_id,
                  nextSeq,
                  item_id,
                  requestId,
                  validatedNote,
                  actor.type,
                  actor.id,
                  attempt,
                  timestamp
                );

              this.db
                .prepare('UPDATE ledger SET last_seq = ? WHERE ledger_id = ?')
                .run(nextSeq, ledger_id);
            },
          };
        }

        // Field mutation path (set is non-empty)
        if (typeof set !== 'object' || Array.isArray(set)) {
          throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'set must be a JSON object');
        }
        for (const field of Object.keys(set)) {
          if (!ALLOWED_SET_FIELDS.has(field)) {
            throw new LedgerError(ERROR_CODES.INVALID_INPUT, `unsupported set field "${field}"`);
          }
        }
        if (expected_version !== item.version) {
          throw new LedgerError(
            ERROR_CODES.VERSION_CONFLICT,
            `expected_version ${expected_version} does not match current version ${item.version}`
          );
        }

        const columnsMap = this._getColumnsMap(ledger_id);
        const knownNodes = this._getKnownNodes(ledger_id);
        const itemCodes = this._getItemCodes(ledger_id);

        const nextState = { ...item, refs: { ...item.refs }, ext: { ...item.ext } };
        const eventPayload = {};

        // Structural fields require can_add_item
        for (const field of STRUCTURAL_FIELDS) {
          if (Object.prototype.hasOwnProperty.call(set, field)) {
            if (actor.type === 'node' && (!grant || !grant.can_add_item)) {
              throw new LedgerError(
                ERROR_CODES.PERMISSION_DENIED,
                `updating "${field}" requires can_add_item`
              );
            }
            const val = set[field];
            if (field === 'title' && (typeof val !== 'string' || val.length < 1 || val.length > 300)) {
              throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'title must be 1..300 characters');
            }
            if (field === 'description' && typeof val !== 'string') {
              throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'description must be a string');
            }
            if (field === 'position' && (typeof val !== 'number' || !Number.isFinite(val))) {
              throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'position must be a finite number');
            }
            if (field === 'parent_id' && val !== null) {
              if (val === item_id) {
                throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'item cannot be its own parent');
              }
              const p = this.db
                .prepare('SELECT item_id FROM ledger_item WHERE ledger_id = ? AND item_id = ?')
                .get(ledger_id, val);
              if (!p) {
                throw new LedgerError(ERROR_CODES.ITEM_NOT_FOUND, `parent_id not found: ${val}`);
              }
            }
            nextState[field] = val;
            eventPayload[field] = val;
          }
        }

        // Custom columns (ext)
        if (Object.prototype.hasOwnProperty.call(set, 'ext')) {
          if (set.ext === null || typeof set.ext !== 'object' || Array.isArray(set.ext)) {
            throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'set.ext must be a JSON object');
          }
          for (const [k, v] of Object.entries(set.ext)) {
            const col = columnsMap.get(k);
            if (!col) {
              throw new LedgerError(ERROR_CODES.UNKNOWN_COLUMN, `undeclared custom column "${k}"`);
            }
            if (col.write_policy === 'owner') {
              const isOwner = col.created_by_type === actor.type && col.created_by_id === actor.id;
              if (actor.type === 'node' && !isOwner) {
                throw new LedgerError(
                  ERROR_CODES.PERMISSION_DENIED,
                  `column "${k}" is owner-only`
                );
              }
            } else if (!canUpdateRow()) {
              throw new LedgerError(
                ERROR_CODES.PERMISSION_DENIED,
                `actor "${actor.id}" lacks row update permission for column "${k}"`
              );
            }

            if (v === null) {
              delete nextState.ext[k];
            } else {
              validateExtValue(col, v, { knownNodes, itemCodes });
              nextState.ext[k] = v;
            }
          }
          eventPayload.ext = { ...nextState.ext };
        }

        // refs (requires row update permission; merges run_context only when set.refs is passed)
        if (Object.prototype.hasOwnProperty.call(set, 'refs')) {
          if (!canUpdateRow()) {
            throw new LedgerError(
              ERROR_CODES.PERMISSION_DENIED,
              `actor "${actor.id}" lacks row update permission for refs`
            );
          }
          validateRefs(set.refs);
          const mergedRefs = mergeRunContextRefs({ ...nextState.refs, ...set.refs }, run_context);
          nextState.refs = mergedRefs;
          eventPayload.refs = mergedRefs;
        }

        // status (requires row update permission, valid transition, required note, required_for_done)
        if (Object.prototype.hasOwnProperty.call(set, 'status')) {
          if (!canUpdateRow()) {
            throw new LedgerError(
              ERROR_CODES.PERMISSION_DENIED,
              `actor "${actor.id}" lacks row update permission for status`
            );
          }
          validateStatusTransition(item.status, set.status, validatedNote);
          if (set.status === 'done' || set.status === 'concern') {
            for (const col of columnsMap.values()) {
              if (col.deprecated_at === null && col.required_for_done === 1) {
                const val = nextState.ext[col.key];
                if (val === undefined || val === null) {
                  throw new LedgerError(
                    ERROR_CODES.MISSING_REQUIRED_COLUMN,
                    `cannot mark item "${set.status}": missing required column "${col.key}"`
                  );
                }
              }
            }
          }
          nextState.status = set.status;
          eventPayload.status = set.status;
        }

        const nextVersion = item.version + 1;
        const nextSeq = ledger.last_seq + 1;

        const updatedItem = {
          ...nextState,
          version: nextVersion,
          updated_by_type: actor.type,
          updated_by_id: actor.id,
          updated_at: timestamp,
          ...(validatedNote !== null
            ? {
                latest_note: validatedNote,
                latest_note_by_type: actor.type,
                latest_note_by_id: actor.id,
                latest_note_at: timestamp,
              }
            : {}),
        };

        return {
          response: { item: updatedItem },
          commitMutations: () => {
            this.db
              .prepare(
                `UPDATE ledger_item
                    SET parent_id = ?,
                        position = ?,
                        title = ?,
                        description = ?,
                        assignee_node_id = ?,
                        status = ?,
                        refs = ?,
                        ext = ?,
                        latest_note = ?,
                        latest_note_by_type = ?,
                        latest_note_by_id = ?,
                        latest_note_at = ?,
                        version = ?,
                        updated_by_type = ?,
                        updated_by_id = ?,
                        updated_at = ?
                  WHERE item_id = ?`
              )
              .run(
                updatedItem.parent_id,
                updatedItem.position,
                updatedItem.title,
                updatedItem.description,
                updatedItem.assignee_node_id,
                updatedItem.status,
                JSON.stringify(updatedItem.refs),
                JSON.stringify(updatedItem.ext),
                updatedItem.latest_note,
                updatedItem.latest_note_by_type,
                updatedItem.latest_note_by_id,
                updatedItem.latest_note_at,
                nextVersion,
                actor.type,
                actor.id,
                timestamp,
                item_id
              );

            this.db
              .prepare(
                `INSERT INTO ledger_event
                   (event_id, ledger_id, seq, type, item_id, column_id, request_id, payload, note, actor_type, actor_id, attempt, created_at)
                 VALUES (?, ?, ?, 'item.updated', ?, NULL, ?, ?, ?, ?, ?, ?, ?)`
              )
              .run(
                generateUlid('le_'),
                ledger_id,
                nextSeq,
                item_id,
                requestId,
                JSON.stringify(eventPayload),
                validatedNote,
                actor.type,
                actor.id,
                attempt,
                timestamp
              );

            this.db
              .prepare('UPDATE ledger SET last_seq = ? WHERE ledger_id = ?')
              .run(nextSeq, ledger_id);
          },
        };
      },
    });
  }

  // --- Deterministic Replay Verification ---

  replayLedger(ledgerId) {
    this._getLedgerOrThrow(ledgerId);
    const events = this.db
      .prepare('SELECT * FROM ledger_event WHERE ledger_id = ? ORDER BY seq ASC')
      .all(ledgerId);

    const replayed = new Map();

    for (const ev of events) {
      if (!ev.type.startsWith('item.')) continue;
      const payload = JSON.parse(ev.payload);

      if (ev.type === 'item.added') {
        replayed.set(ev.item_id, {
          item_id: ev.item_id,
          ledger_id: ev.ledger_id,
          code: payload.code,
          parent_id: payload.parent_id ?? null,
          position: payload.position,
          title: payload.title,
          description: payload.description ?? '',
          assignee_node_id: payload.assignee_node_id ?? null,
          status: payload.status ?? 'todo',
          refs: payload.refs ?? {},
          latest_note: ev.note ?? null,
          latest_note_by_type: ev.note !== null ? ev.actor_type : null,
          latest_note_by_id: ev.note !== null ? ev.actor_id : null,
          latest_note_at: ev.note !== null ? ev.created_at : null,
          ext: payload.ext ?? {},
          version: 1,
          created_by_type: ev.actor_type,
          created_by_id: ev.actor_id,
          created_at: ev.created_at,
          updated_by_type: ev.actor_type,
          updated_by_id: ev.actor_id,
          updated_at: ev.created_at,
          archived_at: null,
        });
      } else if (ev.type === 'item.updated' || ev.type === 'item.archived') {
        const cur = replayed.get(ev.item_id);
        if (!cur) continue;
        for (const [k, v] of Object.entries(payload)) {
          cur[k] = v;
        }
        cur.version += 1;
        cur.updated_by_type = ev.actor_type;
        cur.updated_by_id = ev.actor_id;
        cur.updated_at = ev.created_at;
        if (ev.note !== null) {
          cur.latest_note = ev.note;
          cur.latest_note_by_type = ev.actor_type;
          cur.latest_note_by_id = ev.actor_id;
          cur.latest_note_at = ev.created_at;
        }
      }
    }

    const actualRows = this.db
      .prepare('SELECT * FROM ledger_item WHERE ledger_id = ? ORDER BY item_id ASC')
      .all(ledgerId)
      .map(parseItemRow);

    const actualMap = new Map(actualRows.map((r) => [r.item_id, r]));
    const mismatches = [];

    for (const [id, actual] of actualMap.entries()) {
      const expected = replayed.get(id);
      if (!expected) {
        mismatches.push({ item_id: id, reason: 'missing_in_replay' });
        continue;
      }
      for (const field of Object.keys(actual)) {
        if (JSON.stringify(actual[field]) !== JSON.stringify(expected[field])) {
          mismatches.push({
            item_id: id,
            field,
            actual: actual[field],
            replayed: expected[field],
          });
        }
      }
    }

    for (const id of replayed.keys()) {
      if (!actualMap.has(id)) {
        mismatches.push({ item_id: id, reason: 'missing_in_materialized' });
      }
    }

    return {
      ok: mismatches.length === 0,
      ledger_id: ledgerId,
      item_count: actualRows.length,
      event_count: events.length,
      mismatches,
    };
  }

  // --- Human-Readable Export (read-only) ---

  exportLedger({
    ledger_id,
    format = 'markdown',
    include_archived = false,
    include_deprecated_columns = false,
    status = undefined,
    assignee_node_id = undefined,
  }) {
    const snapshot = this.ledgerRead({
      ledger_id,
      include_archived,
      include_deprecated_columns,
      include_events: false,
      status,
      assignee_node_id,
    });
    return formatLedger(snapshot, format);
  }
}

module.exports = { LedgerStore };

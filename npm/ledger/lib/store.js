'use strict';

const crypto = require('node:crypto');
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
  hashSecret,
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
  'title', 'description', 'assignee_node_id', 'parent_id', 'position', 'blocked_by', 'owned_paths', 'requires_review',
]);

const ALLOWED_SET_FIELDS = new Set([
  'title', 'description', 'assignee_node_id', 'parent_id', 'position', 'blocked_by', 'owned_paths', 'requires_review',
  'status', 'refs', 'ext',
]);

const MESSAGE_KINDS = new Set(['info', 'question', 'conflict', 'decision']);
const MAX_MESSAGE_BYTES = 32768;
const MAX_INBOX_UNREAD_BYTES = 262144;
const ROLE_NAME_RE = /^[a-z][a-z0-9_-]{1,31}$/;
const COUNCIL_CAPS = new Set([
  'add_item',
  'add_column',
  'owner_column',
  'update_assigned',
  'update_all',
  'self_claim',
  'note_any',
  'reopen',
  'unassign',
  'release_worker',
  'broadcast',
  'close_vote',
]);
const DEFAULT_COUNCIL_ROLES = Object.freeze({
  planner: Object.freeze({ max: 1, ttl: 'infinite', caps: ['add_item', 'add_column', 'broadcast', 'close_vote'] }),
  auditor: Object.freeze({ max: 1, ttl: 'infinite', caps: ['owner_column', 'reopen', 'note_any', 'broadcast', 'close_vote'] }),
  steward: Object.freeze({ max: 1, ttl: 'infinite', caps: ['unassign', 'release_worker', 'note_any', 'broadcast', 'close_vote'] }),
  worker: Object.freeze({ max: null, ttl: 'bounded', caps: ['self_claim', 'update_assigned'] }),
});
const DEFAULT_COUNCIL_CLOSE_QUORUM = Object.freeze(['planner', 'auditor']);

function normalizeCouncilRolePolicy(roleLimitsInput, maxSeats) {
  // Detect whether caller passed custom role definitions (object values) or count overrides on default preset
  if (roleLimitsInput === null || roleLimitsInput === undefined) {
    const out = {};
    for (const [name, def] of Object.entries(DEFAULT_COUNCIL_ROLES)) {
      out[name] = { max: def.max, ttl: def.ttl, caps: [...def.caps] };
    }
    if (maxSeats !== null) out.worker.max = maxSeats;
    return { policy: out, isCustom: false };
  }
  if (typeof roleLimitsInput !== 'object' || Array.isArray(roleLimitsInput)) {
    throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'role_limits must be a JSON object');
  }
  const entries = Object.entries(roleLimitsInput);
  if (entries.length === 0) {
    throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'role_limits must define at least one role');
  }
  const isShorthandCounts = entries.every(([, v]) => v === null || typeof v === 'number');
  if (isShorthandCounts) {
    const out = {};
    for (const [name, def] of Object.entries(DEFAULT_COUNCIL_ROLES)) {
      out[name] = { max: def.max, ttl: def.ttl, caps: [...def.caps] };
    }
    for (const [r, lim] of entries) {
      if (!Object.prototype.hasOwnProperty.call(DEFAULT_COUNCIL_ROLES, r)) {
        throw new LedgerError(
          ERROR_CODES.INVALID_INPUT,
          `shorthand role_limits only supports default preset roles (${Object.keys(DEFAULT_COUNCIL_ROLES).join(', ')}); pass {max, ttl, caps} for custom role "${r}"`
        );
      }
      if (lim !== null && (!Number.isInteger(lim) || lim < 0)) {
        throw new LedgerError(ERROR_CODES.INVALID_INPUT, `role_limits.${r} must be null or a non-negative integer`);
      }
      out[r].max = lim;
    }
    if (maxSeats !== null && roleLimitsInput.worker === undefined) {
      out.worker.max = maxSeats;
    }
    return { policy: out, isCustom: false };
  }

  const out = {};
  for (const [name, rawDef] of entries) {
    if (!ROLE_NAME_RE.test(name) || name === 'auto' || name === 'leader') {
      throw new LedgerError(
        ERROR_CODES.INVALID_INPUT,
        `invalid custom council role name "${name}": must match ^[a-z][a-z0-9_-]{1,31}$ and cannot be "auto" or "leader"`
      );
    }
    if (!rawDef || typeof rawDef !== 'object' || Array.isArray(rawDef)) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, `role "${name}" definition must be an object {max, ttl, caps}`);
    }
    const max = rawDef.max === undefined ? null : rawDef.max;
    if (max !== null && (!Number.isInteger(max) || max < 0)) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, `role "${name}".max must be null or a non-negative integer`);
    }
    const ttl = rawDef.ttl === undefined ? 'bounded' : rawDef.ttl;
    if (ttl !== 'infinite' && ttl !== 'bounded') {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, `role "${name}".ttl must be "infinite" or "bounded"`);
    }
    if (!Array.isArray(rawDef.caps)) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, `role "${name}".caps must be an array`);
    }
    const caps = [];
    for (const c of rawDef.caps) {
      if (typeof c !== 'string' || !COUNCIL_CAPS.has(c)) {
        throw new LedgerError(ERROR_CODES.INVALID_INPUT, `unknown capability "${c}" on role "${name}"`);
      }
      if (!caps.includes(c)) caps.push(c);
    }
    out[name] = { max, ttl, caps };
  }
  return { policy: out, isCustom: true };
}

function getCouncilRoleDef(ledger, roleName) {
  if (!ledger || ledger.room_mode !== 'council' || !roleName) return null;
  const policy = ledger.role_limits ? JSON.parse(ledger.role_limits) : DEFAULT_COUNCIL_ROLES;
  const def = policy[roleName];
  if (!def) return null;
  if (typeof def === 'number' || def === null) {
    const base = DEFAULT_COUNCIL_ROLES[roleName];
    return base ? { max: def, ttl: base.ttl, caps: [...base.caps] } : null;
  }
  return def;
}

function seatHasCouncilCap(ledger, seat, cap) {
  if (!ledger || ledger.room_mode !== 'council' || !seat) return false;
  const def = getCouncilRoleDef(ledger, seat.role);
  return Boolean(def && Array.isArray(def.caps) && def.caps.includes(cap));
}

function nowIso() {
  return new Date().toISOString();
}

function parseItemRow(row) {
  return {
    ...row,
    blocked_by: row.blocked_by ? JSON.parse(row.blocked_by) : [],
    owned_paths: row.owned_paths ? JSON.parse(row.owned_paths) : [],
    requires_review: Boolean(row.requires_review),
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

function sanitizeSeatRow(row) {
  if (!row) return null;
  const { secret_hash, ...rest } = row;
  return rest;
}

function isRequiredExtValuePresent(val) {
  if (val === undefined || val === null) return false;
  if (typeof val === 'string' && val.trim().length === 0) return false;
  if (Array.isArray(val) && val.length === 0) return false;
  return true;
}

class LedgerStore {
  constructor(dbPath = ':memory:', options = {}) {
    this.dbPath = dbPath;
    this._now = typeof options.now === 'function' ? options.now : () => Date.now();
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
    this._migrateSchema();
  }

  _nowIso(offsetMs = 0) {
    return new Date(this._now() + offsetMs).toISOString();
  }

  _migrateSchema() {
    const cols = this.db.prepare('PRAGMA table_info(ledger)').all().map((c) => c.name);
    if (!cols.includes('room_mode')) {
      this.db.exec("ALTER TABLE ledger ADD COLUMN room_mode TEXT NOT NULL DEFAULT 'orchestrator'");
    }
    if (!cols.includes('max_seats')) {
      this.db.exec('ALTER TABLE ledger ADD COLUMN max_seats INTEGER');
    }
    if (!cols.includes('max_ttl_sec')) {
      this.db.exec('ALTER TABLE ledger ADD COLUMN max_ttl_sec INTEGER NOT NULL DEFAULT 1800');
    }
    if (!cols.includes('last_msg_seq')) {
      this.db.exec('ALTER TABLE ledger ADD COLUMN last_msg_seq INTEGER NOT NULL DEFAULT 0');
    }
    if (!cols.includes('role_limits')) {
      this.db.exec('ALTER TABLE ledger ADD COLUMN role_limits TEXT');
    }
    if (!cols.includes('close_quorum')) {
      this.db.exec('ALTER TABLE ledger ADD COLUMN close_quorum TEXT');
    }
    if (!cols.includes('max_wip_per_node')) {
      this.db.exec('ALTER TABLE ledger ADD COLUMN max_wip_per_node INTEGER');
    }
    if (!cols.includes('max_reopens')) {
      this.db.exec('ALTER TABLE ledger ADD COLUMN max_reopens INTEGER');
    }
    const itemCols = this.db.prepare('PRAGMA table_info(ledger_item)').all().map((c) => c.name);
    if (!itemCols.includes('blocked_by')) {
      this.db.exec("ALTER TABLE ledger_item ADD COLUMN blocked_by TEXT NOT NULL DEFAULT '[]'");
    }
    if (!itemCols.includes('owned_paths')) {
      this.db.exec("ALTER TABLE ledger_item ADD COLUMN owned_paths TEXT NOT NULL DEFAULT '[]'");
    }
    if (!itemCols.includes('requires_review')) {
      this.db.exec('ALTER TABLE ledger_item ADD COLUMN requires_review INTEGER NOT NULL DEFAULT 0');
    }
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
    const grantRows = this.db
      .prepare('SELECT node_id FROM ledger_grant WHERE ledger_id = ?')
      .all(ledgerId);
    const seatRows = this.db
      .prepare('SELECT node_id FROM ledger_seat WHERE ledger_id = ?')
      .all(ledgerId);
    const nodes = new Set();
    for (const r of grantRows) nodes.add(r.node_id);
    for (const r of seatRows) nodes.add(r.node_id);
    return nodes;
  }

  _getItemCodes(ledgerId) {
    const rows = this.db
      .prepare('SELECT code FROM ledger_item WHERE ledger_id = ?')
      .all(ledgerId);
    return new Set(rows.map((r) => r.code));
  }

  _validateBlockedBy(blockedBy, itemCodes, selfCode = null) {
    if (blockedBy === undefined) return [];
    if (!Array.isArray(blockedBy)) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'blocked_by must be an array of item codes');
    }
    const normalized = [];
    for (const dep of blockedBy) {
      if (typeof dep !== 'string' || !dep.trim()) {
        throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'each blocked_by entry must be a non-empty item code');
      }
      if (selfCode && dep === selfCode) {
        throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'item cannot depend on itself in blocked_by');
      }
      if (!itemCodes.has(dep)) {
        throw new LedgerError(ERROR_CODES.ITEM_NOT_FOUND, `blocked_by item code not found: ${dep}`);
      }
      if (!normalized.includes(dep)) {
        normalized.push(dep);
      }
    }
    return normalized;
  }

  _validateOwnedPaths(raw) {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'owned_paths must be an array of path strings');
    }
    const out = [];
    for (const p of raw) {
      if (typeof p !== 'string' || !p.trim()) {
        throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'each owned_paths entry must be a non-empty string');
      }
      const norm = p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
      if (!out.includes(norm)) out.push(norm);
    }
    return out;
  }

  _ownedPathPrefix(p) {
    return p.replace(/\/\*\*$/, '').replace(/\/\*$/, '').replace(/\/+$/, '');
  }

  _pathsOverlap(a, b) {
    const pa = this._ownedPathPrefix(a);
    const pb = this._ownedPathPrefix(b);
    if (pa === '*' || pa === '**' || pb === '*' || pb === '**') return true;
    return pa === pb || pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`);
  }

  _assertOwnershipDisjointInTx(ledgerId, assigneeNodeId, ownedPaths, excludeItemId = null) {
    if (!assigneeNodeId || !Array.isArray(ownedPaths) || ownedPaths.length === 0) return;
    const rows = this.db
      .prepare(
        `SELECT item_id, code, assignee_node_id, owned_paths
           FROM ledger_item
          WHERE ledger_id = ?
            AND archived_at IS NULL
            AND status != 'done'
            AND assignee_node_id IS NOT NULL
            AND assignee_node_id != ?`
      )
      .all(ledgerId, assigneeNodeId);
    for (const r of rows) {
      if (excludeItemId && r.item_id === excludeItemId) continue;
      const otherPaths = r.owned_paths ? JSON.parse(r.owned_paths) : [];
      for (const p of ownedPaths) {
        for (const op of otherPaths) {
          if (this._pathsOverlap(p, op)) {
            throw new LedgerError(
              ERROR_CODES.OWNERSHIP_CONFLICT,
              `owned_paths "${p}" for "${assigneeNodeId}" overlaps with "${op}" owned by "${r.assignee_node_id}" (${r.code})`,
              { conflicting_item: r.code, conflicting_assignee: r.assignee_node_id, path: p, conflicting_path: op }
            );
          }
        }
      }
    }
  }

  _assertWipLimitInTx(ledger, assigneeNodeId, excludeItemId = null) {
    if (ledger.max_wip_per_node === null || ledger.max_wip_per_node === undefined || !assigneeNodeId) return;
    const rows = this.db
      .prepare(
        `SELECT item_id, code FROM ledger_item
          WHERE ledger_id = ? AND archived_at IS NULL AND status = 'doing' AND assignee_node_id = ?`
      )
      .all(ledger.ledger_id, assigneeNodeId);
    const active = excludeItemId ? rows.filter((r) => r.item_id !== excludeItemId) : rows;
    if (active.length >= ledger.max_wip_per_node) {
      throw new LedgerError(
        ERROR_CODES.WIP_LIMIT_REACHED,
        `node "${assigneeNodeId}" already has ${active.length}/${ledger.max_wip_per_node} active doing item(s): ${active.map((r) => r.code).join(', ')}`,
        { node_id: assigneeNodeId, max_wip_per_node: ledger.max_wip_per_node, active_items: active.map((r) => r.code) }
      );
    }
  }

  _assertReopenLimitInTx(ledger, itemId) {
    if (ledger.max_reopens === null || ledger.max_reopens === undefined) return;
    const events = this.db
      .prepare(
        `SELECT type, payload FROM ledger_event
          WHERE ledger_id = ? AND item_id = ? ORDER BY seq ASC`
      )
      .all(ledger.ledger_id, itemId);
    let prevStatus = 'todo';
    let reopens = 0;
    for (const ev of events) {
      const payload = JSON.parse(ev.payload);
      if (ev.type === 'item.added' || ev.type === 'item.created') {
        prevStatus = payload.status || 'todo';
      } else if (ev.type === 'item.updated' && payload.status) {
        if ((prevStatus === 'done' || prevStatus === 'concern') && payload.status === 'doing') {
          reopens += 1;
        }
        prevStatus = payload.status;
      }
    }
    if (reopens >= ledger.max_reopens) {
      throw new LedgerError(
        ERROR_CODES.REOPEN_LIMIT_REACHED,
        `item "${itemId}" reached max_reopens limit (${reopens}/${ledger.max_reopens}) — escalate to human reviewer`,
        { item_id: itemId, reopens, max_reopens: ledger.max_reopens }
      );
    }
  }

  _assertDependenciesDoneInTx(ledgerId, blockedBy) {
    if (!Array.isArray(blockedBy) || blockedBy.length === 0) return;
    const unresolved = [];
    const stmt = this.db.prepare(
      'SELECT code, status, archived_at FROM ledger_item WHERE ledger_id = ? AND code = ?'
    );
    for (const depCode of blockedBy) {
      const row = stmt.get(ledgerId, depCode);
      if (!row || row.archived_at !== null || row.status !== 'done') {
        unresolved.push(depCode);
      }
    }
    if (unresolved.length > 0) {
      throw new LedgerError(
        ERROR_CODES.ITEM_BLOCKED_BY_DEPENDENCY,
        `item is blocked by unfinished dependencies: ${unresolved.join(', ')}`,
        { unresolved }
      );
    }
  }

  _countUnreadMessagesInTx(ledgerId, nodeId) {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
           FROM ledger_message m
           LEFT JOIN ledger_message_ack a
             ON a.message_id = m.message_id AND a.node_id = ?
          WHERE m.ledger_id = ?
            AND (m.to_node_id = ? OR m.to_node_id = '*')
            AND NOT (m.from_type = 'node' AND m.from_id = ?)
            AND a.message_id IS NULL`
      )
      .get(nodeId, ledgerId, nodeId, nodeId);
    return row ? row.cnt : 0;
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

  _isSeatExpired(seat, nowMs = this._now()) {
    if (!seat) return true;
    if (seat.released_at !== null) return true;
    if (seat.expires_at !== null) {
      const expMs = Date.parse(seat.expires_at);
      if (!Number.isNaN(expMs) && expMs <= nowMs) return true;
    }
    return false;
  }

  _expireStaleSeatsInTx(ledgerId, nowStr) {
    const nowMs = Date.parse(nowStr);
    const active = this.db
      .prepare(
        `SELECT seat_id, expires_at
           FROM ledger_seat
          WHERE ledger_id = ? AND released_at IS NULL AND expires_at IS NOT NULL`
      )
      .all(ledgerId);
    const expireStmt = this.db.prepare(
      `UPDATE ledger_seat
          SET released_at = ?,
              released_by = 'ttl_expired'
        WHERE seat_id = ? AND released_at IS NULL`
    );
    for (const row of active) {
      const expMs = Date.parse(row.expires_at);
      if (!Number.isNaN(expMs) && expMs <= nowMs) {
        expireStmt.run(row.expires_at, row.seat_id);
      }
    }
  }

  _sweepExpiredSeats(ledgerId) {
    const nowStr = this._nowIso();
    this._withWriteTx(() => {
      this._expireStaleSeatsInTx(ledgerId, nowStr);
    });
  }

  _resolveActorWithSeatInTx(ledgerId, actor, seatSecret, nowStr) {
    this._expireStaleSeatsInTx(ledgerId, nowStr);
    const nowMs = Date.parse(nowStr);
    const hasSeats = Boolean(
      this.db.prepare('SELECT 1 FROM ledger_seat WHERE ledger_id = ? LIMIT 1').get(ledgerId)
    );

    if (actor && (actor.type === 'user' || actor.type === 'system') && !seatSecret) {
      validateActor(actor);
      return actor;
    }

    if (hasSeats || seatSecret !== undefined) {
      if (typeof seatSecret !== 'string' || !seatSecret.trim()) {
        throw new LedgerError(
          ERROR_CODES.INVALID_SEAT_SECRET,
          'seat_secret is required on a seat-managed ledger'
        );
      }
      const seat = this.db
        .prepare('SELECT * FROM ledger_seat WHERE ledger_id = ? AND secret_hash = ?')
        .get(ledgerId, hashSecret(seatSecret));
      if (!seat) {
        throw new LedgerError(ERROR_CODES.INVALID_SEAT_SECRET, 'invalid seat_secret');
      }
      if (this._isSeatExpired(seat, nowMs)) {
        throw new LedgerError(
          ERROR_CODES.SEAT_EXPIRED,
          `seat "${seat.seat_id}" is no longer active (${seat.released_by || 'ttl_expired'})`
        );
      }
      if (actor !== undefined && actor !== null) {
        validateActor(actor);
        if (actor.type !== 'node' || actor.id !== seat.node_id) {
          throw new LedgerError(
            ERROR_CODES.PERMISSION_DENIED,
            `seat_secret belongs to node "${seat.node_id}", not "${actor.type}:${actor.id}"`
          );
        }
      }
      return { type: 'node', id: seat.node_id };
    }

    validateActor(actor);
    return actor;
  }

  _executeIdempotentWrite({ ledgerId, actor, seatSecret = undefined, idempotencyKey, attempt = 1, op, requestPayload, execute }) {
    validateIdempotency(idempotencyKey, attempt);
    const requestHash = hashRequest(op, requestPayload);
    this._sweepExpiredSeats(ledgerId);

    return this._withWriteTx(() => {
      const ledger = this._getLedgerOrThrow(ledgerId);
      const timestamp = this._nowIso();
      const effectiveActor = this._resolveActorWithSeatInTx(ledgerId, actor, seatSecret, timestamp);

      const existingReq = this.db
        .prepare(
          `SELECT request_id, request_hash, response
             FROM ledger_request
            WHERE ledger_id = ? AND actor_type = ? AND actor_id = ?
              AND idempotency_key = ? AND attempt = ?`
        )
        .get(ledgerId, effectiveActor.type, effectiveActor.id, idempotencyKey, attempt);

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

      const { response, commitMutations } = execute({
        ledger,
        requestId,
        timestamp,
        actor: effectiveActor,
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
          effectiveActor.type,
          effectiveActor.id,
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

  createLedger({
    workflow_id,
    run_id,
    name = 'main',
    project_id = null,
    room_mode = 'orchestrator',
    max_seats = null,
    max_ttl_sec = 1800,
    max_wip_per_node = null,
    max_reopens = null,
    role_limits = null,
    close_quorum = null,
    grants = [],
    columns = [],
  }) {
    if (typeof workflow_id !== 'string' || !workflow_id.trim()) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'workflow_id is required');
    }
    if (typeof run_id !== 'string' || !run_id.trim()) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'run_id is required');
    }
    if (!['orchestrator', 'team', 'council'].includes(room_mode)) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, `invalid room_mode: ${room_mode}`);
    }
    if (max_seats !== null && (!Number.isInteger(max_seats) || max_seats < 1)) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'max_seats must be null or a positive integer');
    }
    if (max_wip_per_node !== null && (!Number.isInteger(max_wip_per_node) || max_wip_per_node < 1)) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'max_wip_per_node must be null or a positive integer');
    }
    if (max_reopens !== null && (!Number.isInteger(max_reopens) || max_reopens < 0)) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'max_reopens must be null or a non-negative integer');
    }
    if (!Number.isInteger(max_ttl_sec) || max_ttl_sec < 10 || max_ttl_sec > 86400) {
      throw new LedgerError(ERROR_CODES.INVALID_TTL, 'max_ttl_sec must be an integer between 10 and 86400');
    }

    let normalizedRoleLimits = null;
    let normalizedCloseQuorum = null;
    if (room_mode === 'council') {
      const { policy, isCustom } = normalizeCouncilRolePolicy(role_limits, max_seats);
      normalizedRoleLimits = policy;

      const defaultQuorum = isCustom
        ? Object.entries(policy)
            .filter(([, def]) => def.caps.includes('close_vote'))
            .map(([name]) => name)
        : [...DEFAULT_COUNCIL_CLOSE_QUORUM];

      const quorumInput = close_quorum !== null ? close_quorum : defaultQuorum;
      if (!Array.isArray(quorumInput) || quorumInput.length === 0) {
        throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'close_quorum must be a non-empty array of roles with close_vote');
      }
      for (const r of quorumInput) {
        const def = policy[r];
        if (!def || !def.caps.includes('close_vote')) {
          throw new LedgerError(
            ERROR_CODES.INVALID_INPUT,
            `close_quorum role "${r}" must exist in role_limits and include capability "close_vote"`
          );
        }
      }
      normalizedCloseQuorum = [...new Set(quorumInput)];
    }

    if (!Array.isArray(columns)) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'columns must be an array');
    }
    if (columns.length > 20) {
      throw new LedgerError(ERROR_CODES.COLUMN_LIMIT_EXCEEDED, 'cannot pre-seed more than 20 columns');
    }
    return this._withWriteTx(() => {
      const ledgerId = generateUlid('lg_');
      const createdAt = this._nowIso();
      this.db
        .prepare(
          `INSERT INTO ledger
             (ledger_id, workflow_id, run_id, name, room_mode, max_seats, max_ttl_sec, role_limits, close_quorum, max_wip_per_node, max_reopens, status, last_seq, last_item_no, project_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 0, 0, ?, ?)`
        )
        .run(
          ledgerId,
          workflow_id,
          run_id,
          name,
          room_mode,
          max_seats,
          max_ttl_sec,
          normalizedRoleLimits ? JSON.stringify(normalizedRoleLimits) : null,
          normalizedCloseQuorum ? JSON.stringify(normalizedCloseQuorum) : null,
          max_wip_per_node,
          max_reopens,
          project_id,
          createdAt
        );

      for (const g of grants) {
        this._upsertGrantInTx(ledgerId, g);
      }

      if (columns.length > 0) {
        const seenKeys = new Set();
        const preparedCols = [];
        let pos = 0;
        let seq = 0;
        for (const col of columns) {
          if (!col || typeof col !== 'object') {
            throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'each column must be an object');
          }
          validateColumnKey(col.key);
          if (seenKeys.has(col.key)) {
            throw new LedgerError(ERROR_CODES.COLUMN_CONFLICT, `duplicate pre-seeded column key "${col.key}"`);
          }
          seenKeys.add(col.key);
          if (typeof col.label !== 'string' || !col.label.trim()) {
            throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'column label is required');
          }
          if (!COLUMN_TYPES.has(col.type)) {
            throw new LedgerError(ERROR_CODES.INVALID_INPUT, `invalid column type: ${col.type}`);
          }
          if (typeof col.description !== 'string' || !col.description.trim()) {
            throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'column description is required');
          }
          const writePolicy = col.write_policy || 'row';
          if (!['row', 'owner'].includes(writePolicy)) {
            throw new LedgerError(ERROR_CODES.INVALID_INPUT, `invalid write_policy: ${writePolicy}`);
          }
          const reqDone = Boolean(col.required_for_done);
          if (reqDone && writePolicy === 'owner') {
            throw new LedgerError(
              ERROR_CODES.INVALID_COLUMN_POLICY,
              'required_for_done cannot be combined with write_policy "owner"'
            );
          }
          const normalizedOptions = validateColumnOptions(col.type, col.options ?? null);
          pos += 1000;
          seq += 1;
          preparedCols.push({
            column_id: generateUlid('lc_'),
            key: col.key,
            label: col.label,
            type: col.type,
            description: col.description,
            options: normalizedOptions,
            write_policy: writePolicy,
            required_for_done: reqDone,
            position: pos,
            seq,
          });
        }

        const requestId = generateUlid('lr_');
        const reqHash = hashRequest('bootstrap_columns', columns);
        this.db
          .prepare(
            `INSERT INTO ledger_request
               (request_id, ledger_id, actor_type, actor_id, idempotency_key, attempt, request_hash, response, created_at)
             VALUES (?, ?, 'system', 'bootstrap', 'bootstrap-columns', 1, ?, ?, ?)`
          )
          .run(requestId, ledgerId, reqHash, JSON.stringify({ columns: preparedCols }), createdAt);

        const insCol = this.db.prepare(
          `INSERT INTO ledger_column
             (column_id, ledger_id, key, label, type, description, options, write_policy,
              required_for_done, position, created_by_type, created_by_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'system', 'bootstrap', ?)`
        );
        const insEv = this.db.prepare(
          `INSERT INTO ledger_event
             (event_id, ledger_id, seq, type, item_id, column_id, request_id, payload, note, actor_type, actor_id, attempt, created_at)
           VALUES (?, ?, ?, 'column.added', NULL, ?, ?, ?, NULL, 'system', 'bootstrap', 1, ?)`
        );

        for (const c of preparedCols) {
          insCol.run(
            c.column_id,
            ledgerId,
            c.key,
            c.label,
            c.type,
            c.description,
            c.options ? JSON.stringify(c.options) : null,
            c.write_policy,
            c.required_for_done ? 1 : 0,
            c.position,
            createdAt
          );
          insEv.run(
            generateUlid('le_'),
            ledgerId,
            c.seq,
            c.column_id,
            requestId,
            JSON.stringify({
              key: c.key,
              label: c.label,
              type: c.type,
              description: c.description,
              options: c.options,
              write_policy: c.write_policy,
              required_for_done: c.required_for_done,
              position: c.position,
            }),
            createdAt
          );
        }

        this.db
          .prepare('UPDATE ledger SET last_seq = ? WHERE ledger_id = ?')
          .run(seq, ledgerId);
      }

      return this.db.prepare('SELECT * FROM ledger WHERE ledger_id = ?').get(ledgerId);
    });
  }

  // --- Room Seats (Leader Election, Worker Leases, Capabilities) ---

  joinSeat({ ledger_id, node_id, prefer_role = 'auto', ttl_sec = 300 }) {
    if (typeof node_id !== 'string' || !node_id.trim()) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'node_id is required');
    }
    if (typeof prefer_role !== 'string' || (prefer_role !== 'auto' && !ROLE_NAME_RE.test(prefer_role))) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, `invalid prefer_role: ${prefer_role}`);
    }

    return this._withWriteTx(() => {
      const ledger = this._getLedgerOrThrow(ledger_id);
      if (ledger.status === 'closed') {
        throw new LedgerError(ERROR_CODES.LEDGER_CLOSED, `ledger "${ledger_id}" is closed`);
      }

      const nowStr = this._nowIso();
      this._expireStaleSeatsInTx(ledger_id, nowStr);

      const existingNode = this.db
        .prepare('SELECT seat_id FROM ledger_seat WHERE ledger_id = ? AND node_id = ? AND released_at IS NULL')
        .get(ledger_id, node_id);
      if (existingNode) {
        throw new LedgerError(
          ERROR_CODES.SEAT_ALREADY_TAKEN,
          `node "${node_id}" already holds an active seat`
        );
      }

      let assignedRole;
      let isInfiniteTtl = false;
      let councilRoleDef = null;

      if (ledger.room_mode === 'council') {
        if (prefer_role === 'leader') {
          throw new LedgerError(
            ERROR_CODES.SEAT_ROLE_UNAVAILABLE,
            'leader seat is not available in a council room'
          );
        }
        const policy = ledger.role_limits ? JSON.parse(ledger.role_limits) : DEFAULT_COUNCIL_ROLES;
        if (prefer_role === 'auto') {
          assignedRole = policy.worker
            ? 'worker'
            : Object.keys(policy).find((r) => getCouncilRoleDef(ledger, r)?.ttl === 'bounded') || Object.keys(policy)[0];
        } else {
          assignedRole = prefer_role;
        }
        councilRoleDef = getCouncilRoleDef(ledger, assignedRole);
        if (!councilRoleDef || councilRoleDef.max === 0) {
          throw new LedgerError(
            ERROR_CODES.SEAT_ROLE_UNAVAILABLE,
            `role "${assignedRole}" is not available in this council room`,
            { available_roles: Object.keys(policy) }
          );
        }
        if (councilRoleDef.max !== null) {
          const { cnt } = this.db
            .prepare('SELECT COUNT(*) AS cnt FROM ledger_seat WHERE ledger_id = ? AND role = ? AND released_at IS NULL')
            .get(ledger_id, assignedRole);
          if (cnt >= councilRoleDef.max) {
            throw new LedgerError(
              ERROR_CODES.ROOM_FULL,
              `council role "${assignedRole}" has reached its seat limit (${councilRoleDef.max})`
            );
          }
        }
        isInfiniteTtl = councilRoleDef.ttl === 'infinite';
      } else if (ledger.room_mode === 'team') {
        if (prefer_role !== 'auto' && prefer_role !== 'worker') {
          throw new LedgerError(
            ERROR_CODES.SEAT_ROLE_UNAVAILABLE,
            `role "${prefer_role}" is not available in a team room`
          );
        }
        assignedRole = 'worker';
      } else {
        if (!['auto', 'leader', 'worker'].includes(prefer_role)) {
          throw new LedgerError(
            ERROR_CODES.SEAT_ROLE_UNAVAILABLE,
            `role "${prefer_role}" requires room_mode "council"`
          );
        }
        const activeLeader = this.db
          .prepare("SELECT seat_id FROM ledger_seat WHERE ledger_id = ? AND role = 'leader' AND released_at IS NULL")
          .get(ledger_id);
        if (prefer_role === 'leader') {
          if (activeLeader) {
            throw new LedgerError(ERROR_CODES.SEAT_ALREADY_TAKEN, 'leader seat is already occupied');
          }
          assignedRole = 'leader';
        } else if (prefer_role === 'worker') {
          assignedRole = 'worker';
        } else {
          assignedRole = activeLeader ? 'worker' : 'leader';
        }
        isInfiniteTtl = assignedRole === 'leader';
      }

      let effectiveTtl = null;
      let expiresAt = null;
      if (!isInfiniteTtl) {
        if (!Number.isInteger(ttl_sec) || ttl_sec < 10 || ttl_sec > ledger.max_ttl_sec) {
          throw new LedgerError(
            ERROR_CODES.INVALID_TTL,
            `worker ttl_sec must be an integer between 10 and ${ledger.max_ttl_sec}`
          );
        }
        if (ledger.room_mode !== 'council' && ledger.max_seats !== null) {
          const { cnt } = this.db
            .prepare("SELECT COUNT(*) AS cnt FROM ledger_seat WHERE ledger_id = ? AND role = 'worker' AND released_at IS NULL")
            .get(ledger_id);
          if (cnt >= ledger.max_seats) {
            throw new LedgerError(
              ERROR_CODES.ROOM_FULL,
              `room has reached max_seats (${ledger.max_seats})`
            );
          }
        }
        effectiveTtl = ttl_sec;
        expiresAt = this._nowIso(ttl_sec * 1000);
      }

      const seatId = generateUlid('ls_');
      const seatSecret = `lsec_${crypto.randomBytes(32).toString('hex')}`;
      const secretHash = hashSecret(seatSecret);

      this.db
        .prepare(
          `INSERT INTO ledger_seat
             (seat_id, ledger_id, role, node_id, secret_hash, ttl_sec, claimed_at, expires_at, released_at, released_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`
        )
        .run(seatId, ledger_id, assignedRole, node_id, secretHash, effectiveTtl, nowStr, expiresAt);

      if (ledger.room_mode === 'council' && councilRoleDef) {
        const caps = new Set(councilRoleDef.caps);
        const updateScope = caps.has('update_all')
          ? 'all'
          : caps.has('update_assigned') || caps.has('self_claim')
            ? 'assigned'
            : 'none';
        this._upsertGrantInTx(ledger_id, {
          node_id,
          can_add_item: caps.has('add_item'),
          update_scope: updateScope,
          can_add_column: caps.has('add_column') || caps.has('owner_column'),
        });
      } else if (assignedRole === 'leader') {
        this._upsertGrantInTx(ledger_id, {
          node_id,
          can_add_item: true,
          update_scope: 'all',
          can_add_column: true,
        });
      } else if (ledger.room_mode === 'team') {
        this._upsertGrantInTx(ledger_id, {
          node_id,
          can_add_item: true,
          update_scope: 'assigned',
          can_add_column: true,
        });
      } else {
        this._upsertGrantInTx(ledger_id, {
          node_id,
          can_add_item: false,
          update_scope: 'assigned',
          can_add_column: false,
        });
      }

      const seat = sanitizeSeatRow(
        this.db.prepare('SELECT * FROM ledger_seat WHERE seat_id = ?').get(seatId)
      );
      return { seat, seat_secret: seatSecret };
    });
  }

  renewSeat({ ledger_id, seat_secret, ttl_sec }) {
    if (typeof seat_secret !== 'string' || !seat_secret.trim()) {
      throw new LedgerError(ERROR_CODES.INVALID_SEAT_SECRET, 'seat_secret is required');
    }
    return this._withWriteTx(() => {
      const ledger = this._getLedgerOrThrow(ledger_id);
      const nowStr = this._nowIso();
      this._expireStaleSeatsInTx(ledger_id, nowStr);

      const seat = this.db
        .prepare('SELECT * FROM ledger_seat WHERE ledger_id = ? AND secret_hash = ?')
        .get(ledger_id, hashSecret(seat_secret));
      if (!seat) {
        throw new LedgerError(ERROR_CODES.INVALID_SEAT_SECRET, 'invalid seat_secret');
      }
      if (seat.released_at !== null) {
        throw new LedgerError(ERROR_CODES.SEAT_EXPIRED, `seat "${seat.seat_id}" is no longer active`);
      }
      if (seat.expires_at === null) {
        return {
          seat: sanitizeSeatRow(seat),
          unread_messages: this._countUnreadMessagesInTx(ledger_id, seat.node_id),
        };
      }
      const nextTtl = ttl_sec !== undefined ? ttl_sec : seat.ttl_sec;
      if (!Number.isInteger(nextTtl) || nextTtl < 10 || nextTtl > ledger.max_ttl_sec) {
        throw new LedgerError(
          ERROR_CODES.INVALID_TTL,
          `worker ttl_sec must be an integer between 10 and ${ledger.max_ttl_sec}`
        );
      }
      const nextExpires = this._nowIso(nextTtl * 1000);
      this.db
        .prepare('UPDATE ledger_seat SET ttl_sec = ?, expires_at = ? WHERE seat_id = ?')
        .run(nextTtl, nextExpires, seat.seat_id);

      return {
        seat: sanitizeSeatRow(
          this.db.prepare('SELECT * FROM ledger_seat WHERE seat_id = ?').get(seat.seat_id)
        ),
        unread_messages: this._countUnreadMessagesInTx(ledger_id, seat.node_id),
      };
    });
  }

  releaseSeat({ ledger_id, seat_secret = undefined, target_node_id = undefined, force_actor = undefined }) {
    return this._withWriteTx(() => {
      this._getLedgerOrThrow(ledger_id);
      const nowStr = this._nowIso();
      this._expireStaleSeatsInTx(ledger_id, nowStr);

      let targetSeat = null;
      let releasedBy = null;

      if (force_actor) {
        validateActor(force_actor);
        if (force_actor.type !== 'user' && force_actor.type !== 'system') {
          throw new LedgerError(
            ERROR_CODES.PERMISSION_DENIED,
            'force_actor must be of type "user" or "system"'
          );
        }
        if (!target_node_id) {
          throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'target_node_id is required with force_actor');
        }
        targetSeat = this.db
          .prepare('SELECT * FROM ledger_seat WHERE ledger_id = ? AND node_id = ? AND released_at IS NULL')
          .get(ledger_id, target_node_id);
        if (!targetSeat) {
          throw new LedgerError(ERROR_CODES.INVALID_INPUT, `no active seat for node "${target_node_id}"`);
        }
        releasedBy = `${force_actor.type}:${force_actor.id}`;
      } else {
        if (typeof seat_secret !== 'string' || !seat_secret.trim()) {
          throw new LedgerError(ERROR_CODES.INVALID_SEAT_SECRET, 'seat_secret is required');
        }
        const callerSeat = this.db
          .prepare('SELECT * FROM ledger_seat WHERE ledger_id = ? AND secret_hash = ?')
          .get(ledger_id, hashSecret(seat_secret));
        if (!callerSeat) {
          throw new LedgerError(ERROR_CODES.INVALID_SEAT_SECRET, 'invalid seat_secret');
        }
        if (callerSeat.released_at !== null) {
          throw new LedgerError(ERROR_CODES.SEAT_EXPIRED, `seat "${callerSeat.seat_id}" is already released`);
        }

        if (!target_node_id || target_node_id === callerSeat.node_id) {
          targetSeat = callerSeat;
          releasedBy = `self:${callerSeat.node_id}`;
        } else {
          const ledger = this._getLedgerOrThrow(ledger_id);
          const canReleaseWorker =
            callerSeat.role === 'leader' || seatHasCouncilCap(ledger, callerSeat, 'release_worker');
          if (!canReleaseWorker) {
            throw new LedgerError(
              ERROR_CODES.PERMISSION_DENIED,
              'only an active leader or a seat with release_worker capability can release another node seat'
            );
          }
          targetSeat = this.db
            .prepare('SELECT * FROM ledger_seat WHERE ledger_id = ? AND node_id = ? AND released_at IS NULL')
            .get(ledger_id, target_node_id);
          if (!targetSeat) {
            throw new LedgerError(ERROR_CODES.INVALID_INPUT, `no active seat for node "${target_node_id}"`);
          }
          if (callerSeat.role !== 'leader' && targetSeat.expires_at === null) {
            throw new LedgerError(
              ERROR_CODES.PERMISSION_DENIED,
              `cannot release infinite-TTL governance seat "${targetSeat.role}"`
            );
          }
          releasedBy = `${callerSeat.role}:${callerSeat.node_id}`;
        }
      }

      this.db
        .prepare('UPDATE ledger_seat SET released_at = ?, released_by = ? WHERE seat_id = ?')
        .run(nowStr, releasedBy, targetSeat.seat_id);

      return {
        seat: sanitizeSeatRow(
          this.db.prepare('SELECT * FROM ledger_seat WHERE seat_id = ?').get(targetSeat.seat_id)
        ),
      };
    });
  }

  listSeats(ledgerId, { include_released = false } = {}) {
    return this._withWriteTx(() => {
      this._getLedgerOrThrow(ledgerId);
      this._expireStaleSeatsInTx(ledgerId, this._nowIso());
      const sql = include_released
        ? 'SELECT * FROM ledger_seat WHERE ledger_id = ? ORDER BY claimed_at ASC'
        : 'SELECT * FROM ledger_seat WHERE ledger_id = ? AND released_at IS NULL ORDER BY claimed_at ASC';
      return this.db.prepare(sql).all(ledgerId).map(sanitizeSeatRow);
    });
  }

  /**
   * Append-only soft-release of expired seats (never deletes rows from ledger_seat).
   */
  sweepSeats(ledgerId) {
    return this._withWriteTx(() => {
      this._getLedgerOrThrow(ledgerId);
      const beforeReleased = this.db
        .prepare('SELECT COUNT(*) AS n FROM ledger_seat WHERE ledger_id = ? AND released_at IS NOT NULL')
        .get(ledgerId).n;
      this._expireStaleSeatsInTx(ledgerId, this._nowIso());
      const afterReleased = this.db
        .prepare('SELECT COUNT(*) AS n FROM ledger_seat WHERE ledger_id = ? AND released_at IS NOT NULL')
        .get(ledgerId).n;
      const activeSeats = this.db
        .prepare('SELECT * FROM ledger_seat WHERE ledger_id = ? AND released_at IS NULL ORDER BY claimed_at ASC')
        .all(ledgerId)
        .map(sanitizeSeatRow);
      return {
        ok: true,
        swept_count: afterReleased - beforeReleased,
        active_seats: activeSeats,
        released_count: afterReleased,
      };
    });
  }

  /**
   * Read a single item by item_id or code (with optional item-scoped event history).
   */
  ledgerGetItem({ ledger_id, item, include_events = false }) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'item (item_id or code) is required');
    }
    this._getLedgerOrThrow(ledger_id);
    const row = this.db
      .prepare('SELECT * FROM ledger_item WHERE ledger_id = ? AND (item_id = ? OR code = ?)')
      .get(ledger_id, item, item);
    if (!row) {
      throw new LedgerError(ERROR_CODES.ITEM_NOT_FOUND, `item not found: ${item}`);
    }
    const hydrated = parseItemRow(row);
    const out = { item: hydrated };
    if (include_events) {
      out.events = this.db
        .prepare('SELECT * FROM ledger_event WHERE ledger_id = ? AND item_id = ? ORDER BY seq ASC')
        .all(ledger_id, hydrated.item_id)
        .map((e) => ({ ...e, payload: JSON.parse(e.payload) }));
    }
    return out;
  }

  // --- Room Mailbox (ledger_message + ledger_message_ack) ---

  sendMessage({
    ledger_id,
    actor = undefined,
    seat_secret = undefined,
    to_node_id,
    kind = 'info',
    body,
    item_id = null,
    correlation_id = null,
  }) {
    if (typeof to_node_id !== 'string' || !to_node_id.trim()) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'to_node_id is required (node_id or "*")');
    }
    if (!MESSAGE_KINDS.has(kind)) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, `invalid message kind: ${kind}`);
    }
    if (typeof body !== 'string' || body.length === 0) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'message body must be a non-empty string');
    }
    if (Buffer.byteLength(body, 'utf8') > MAX_MESSAGE_BYTES) {
      throw new LedgerError(
        ERROR_CODES.INVALID_INPUT,
        `message body exceeds ${MAX_MESSAGE_BYTES} bytes`
      );
    }

    this._sweepExpiredSeats(ledger_id);
    return this._withWriteTx(() => {
      const ledger = this._getLedgerOrThrow(ledger_id);
      if (ledger.status === 'closed') {
        throw new LedgerError(ERROR_CODES.LEDGER_CLOSED, `ledger "${ledger_id}" is closed`);
      }
      const nowStr = this._nowIso();
      const effectiveActor = this._resolveActorWithSeatInTx(ledger_id, actor, seat_secret, nowStr);

      if (to_node_id === '*' && effectiveActor.type === 'node') {
        if (ledger.room_mode === 'orchestrator') {
          const grant = this._getGrant(ledger_id, effectiveActor.id);
          if (!grant || !grant.can_add_item) {
            throw new LedgerError(
              ERROR_CODES.PERMISSION_DENIED,
              'only the leader (or a node with can_add_item) may broadcast in orchestrator mode'
            );
          }
        } else if (ledger.room_mode === 'council') {
          const callerSeat = this.db
            .prepare('SELECT * FROM ledger_seat WHERE ledger_id = ? AND node_id = ? AND released_at IS NULL')
            .get(ledger_id, effectiveActor.id);
          if (!seatHasCouncilCap(ledger, callerSeat, 'broadcast')) {
            throw new LedgerError(
              ERROR_CODES.PERMISSION_DENIED,
              'broadcast requires the "broadcast" capability in council mode'
            );
          }
        }
      }

      if (item_id !== null) {
        const item = this.db
          .prepare('SELECT item_id FROM ledger_item WHERE ledger_id = ? AND item_id = ?')
          .get(ledger_id, item_id);
        if (!item) {
          throw new LedgerError(ERROR_CODES.ITEM_NOT_FOUND, `item_id not found: ${item_id}`);
        }
      }

      if (to_node_id !== '*') {
        const knownNodes = this._getKnownNodes(ledger_id);
        if (!knownNodes.has(to_node_id)) {
          throw new LedgerError(
            ERROR_CODES.UNKNOWN_RECIPIENT,
            `unknown recipient "${to_node_id}": must be "*" or a registered node in this ledger`,
            { to_node_id, known_nodes: [...knownNodes].sort() }
          );
        }
        const unreadBytesRow = this.db
          .prepare(
            `SELECT COALESCE(SUM(LENGTH(CAST(m.body AS BLOB))), 0) AS total_bytes
               FROM ledger_message m
               LEFT JOIN ledger_message_ack a
                 ON a.message_id = m.message_id AND a.node_id = ?
              WHERE m.ledger_id = ?
                AND m.to_node_id = ?
                AND a.message_id IS NULL`
          )
          .get(to_node_id, ledger_id, to_node_id);
        const currentBytes = unreadBytesRow ? unreadBytesRow.total_bytes : 0;
        if (currentBytes + Buffer.byteLength(body, 'utf8') > MAX_INBOX_UNREAD_BYTES) {
          throw new LedgerError(
            ERROR_CODES.INBOX_FULL,
            `recipient "${to_node_id}" exceeded ${MAX_INBOX_UNREAD_BYTES} unread bytes`
          );
        }
      }

      const nextMsgSeq = (ledger.last_msg_seq || 0) + 1;
      const messageId = generateUlid('lm_');

      this.db
        .prepare(
          `INSERT INTO ledger_message
             (message_id, ledger_id, seq, from_type, from_id, to_node_id, kind, item_id, correlation_id, body, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          messageId,
          ledger_id,
          nextMsgSeq,
          effectiveActor.type,
          effectiveActor.id,
          to_node_id,
          kind,
          item_id,
          correlation_id,
          body,
          nowStr
        );

      this.db
        .prepare('UPDATE ledger SET last_msg_seq = ? WHERE ledger_id = ?')
        .run(nextMsgSeq, ledger_id);

      const message = this.db
        .prepare('SELECT * FROM ledger_message WHERE message_id = ?')
        .get(messageId);
      return { message };
    });
  }

  readInbox({
    ledger_id,
    node_id = undefined,
    seat_secret = undefined,
    since_seq = 0,
    include_acked = false,
    limit = 50,
  }) {
    const ledger = this._getLedgerOrThrow(ledger_id);
    let targetNodeId = node_id;

    if (!targetNodeId && seat_secret) {
      this._sweepExpiredSeats(ledger_id);
      const seat = this.db
        .prepare('SELECT * FROM ledger_seat WHERE ledger_id = ? AND secret_hash = ?')
        .get(ledger_id, hashSecret(seat_secret));
      if (!seat) {
        throw new LedgerError(ERROR_CODES.INVALID_SEAT_SECRET, 'invalid seat_secret');
      }
      if (this._isSeatExpired(seat, this._now())) {
        throw new LedgerError(
          ERROR_CODES.SEAT_EXPIRED,
          `seat "${seat.seat_id}" is no longer active (${seat.released_by || 'ttl_expired'})`
        );
      }
      targetNodeId = seat.node_id;
    }
    if (typeof targetNodeId !== 'string' || !targetNodeId.trim()) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'node_id or seat_secret is required');
    }
    if (!Number.isInteger(since_seq) || since_seq < 0) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'since_seq must be a non-negative integer');
    }

    const cappedLimit = Math.min(Math.max(1, Number(limit) || 50), 500);
    const rows = include_acked
      ? this.db
          .prepare(
            `SELECT m.*, a.acked_at
               FROM ledger_message m
               LEFT JOIN ledger_message_ack a
                 ON a.message_id = m.message_id AND a.node_id = ?
              WHERE m.ledger_id = ?
                AND (m.to_node_id = ? OR m.to_node_id = '*')
                AND NOT (m.from_type = 'node' AND m.from_id = ?)
                AND m.seq > ?
              ORDER BY m.seq ASC
              LIMIT ?`
          )
          .all(targetNodeId, ledger_id, targetNodeId, targetNodeId, since_seq, cappedLimit)
      : this.db
          .prepare(
            `SELECT m.*, NULL AS acked_at
               FROM ledger_message m
               LEFT JOIN ledger_message_ack a
                 ON a.message_id = m.message_id AND a.node_id = ?
              WHERE m.ledger_id = ?
                AND (m.to_node_id = ? OR m.to_node_id = '*')
                AND NOT (m.from_type = 'node' AND m.from_id = ?)
                AND m.seq > ?
                AND a.message_id IS NULL
              ORDER BY m.seq ASC
              LIMIT ?`
          )
          .all(targetNodeId, ledger_id, targetNodeId, targetNodeId, since_seq, cappedLimit);

    const lastSeq = rows.length > 0 ? rows[rows.length - 1].seq : Math.max(since_seq, ledger.last_msg_seq || 0);
    const unreadCount = this._countUnreadMessagesInTx(ledger_id, targetNodeId);

    return {
      node_id: targetNodeId,
      messages: rows,
      last_seq: lastSeq,
      unread_count: unreadCount,
    };
  }

  ackMessages({ ledger_id, actor = undefined, seat_secret = undefined, message_ids }) {
    if (!Array.isArray(message_ids) || message_ids.length === 0) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'message_ids must be a non-empty array');
    }
    return this._withWriteTx(() => {
      this._getLedgerOrThrow(ledger_id);
      const nowStr = this._nowIso();
      const effectiveActor = this._resolveActorWithSeatInTx(ledger_id, actor, seat_secret, nowStr);

      const checkMsg = this.db.prepare(
        'SELECT message_id FROM ledger_message WHERE ledger_id = ? AND message_id = ?'
      );
      const insertAck = this.db.prepare(
        `INSERT OR IGNORE INTO ledger_message_ack (ledger_id, message_id, node_id, acked_at)
         VALUES (?, ?, ?, ?)`
      );

      let acked = 0;
      for (const mid of message_ids) {
        if (!checkMsg.get(ledger_id, mid)) {
          throw new LedgerError(ERROR_CODES.INVALID_INPUT, `message_id not found: ${mid}`);
        }
        const info = insertAck.run(ledger_id, mid, effectiveActor.id, nowStr);
        acked += info.changes;
      }

      return {
        acked,
        unread_messages: this._countUnreadMessagesInTx(ledger_id, effectiveActor.id),
      };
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

  _evaluateCouncilQuorumInTx(ledger) {
    const ledgerId = ledger.ledger_id;
    const requiredRoles = ledger.close_quorum
      ? JSON.parse(ledger.close_quorum)
      : [...DEFAULT_COUNCIL_CLOSE_QUORUM];

    const activeItems = this.db
      .prepare('SELECT code, status FROM ledger_item WHERE ledger_id = ? AND archived_at IS NULL ORDER BY position ASC')
      .all(ledgerId);
    const unfinished = activeItems.filter((it) => it.status !== 'done').map((it) => it.code);

    const activeSeats = this.db
      .prepare('SELECT seat_id, node_id, role FROM ledger_seat WHERE ledger_id = ? AND released_at IS NULL')
      .all(ledgerId);
    const activeSeatIds = new Set(activeSeats.map((s) => s.seat_id));

    const allVotes = this.db
      .prepare('SELECT * FROM ledger_close_vote WHERE ledger_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(ledgerId);
    const latestBySeat = new Map();
    for (const v of allVotes) {
      if (activeSeatIds.has(v.seat_id)) {
        latestBySeat.set(v.seat_id, v);
      }
    }

    const activeVetoes = [];
    const approvedRoles = new Set();
    for (const v of latestBySeat.values()) {
      if (v.vote === 'veto') {
        activeVetoes.push({ node_id: v.node_id, role: v.role, reason: v.reason });
      } else if (v.vote === 'approve') {
        approvedRoles.add(v.role);
      }
    }

    const missingRoles = requiredRoles.filter((r) => !approvedRoles.has(r));
    const satisfied =
      activeItems.length > 0 &&
      unfinished.length === 0 &&
      activeVetoes.length === 0 &&
      missingRoles.length === 0;

    return {
      satisfied,
      required_roles: requiredRoles,
      approved_roles: [...approvedRoles].sort(),
      missing_roles: missingRoles,
      active_vetoes: activeVetoes,
      active_item_count: activeItems.length,
      unfinished_items: unfinished,
    };
  }

  closeVote({ ledger_id, seat_secret, vote, reason = '' }) {
    if (!['approve', 'veto'].includes(vote)) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, `vote must be "approve" or "veto", got "${vote}"`);
    }
    if (typeof reason !== 'string') {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'reason must be a string');
    }
    if (vote === 'veto' && reason.trim().length === 0) {
      throw new LedgerError(ERROR_CODES.NOTE_REQUIRED, 'veto vote requires a non-empty reason');
    }

    this._sweepExpiredSeats(ledger_id);
    return this._withWriteTx(() => {
      const ledger = this._getLedgerOrThrow(ledger_id);
      if (ledger.status === 'closed') {
        throw new LedgerError(ERROR_CODES.LEDGER_CLOSED, `ledger "${ledger_id}" is closed`);
      }
      if (ledger.room_mode !== 'council') {
        throw new LedgerError(
          ERROR_CODES.INVALID_INPUT,
          'closeVote is only supported on ledgers with room_mode "council"'
        );
      }

      const nowStr = this._nowIso();
      const actor = this._resolveActorWithSeatInTx(ledger_id, undefined, seat_secret, nowStr);
      const seat = this.db
        .prepare('SELECT * FROM ledger_seat WHERE ledger_id = ? AND node_id = ? AND released_at IS NULL')
        .get(ledger_id, actor.id);

      if (!seatHasCouncilCap(ledger, seat, 'close_vote')) {
        throw new LedgerError(
          ERROR_CODES.PERMISSION_DENIED,
          'casting close votes requires the "close_vote" capability'
        );
      }

      const voteId = generateUlid('lv_');
      this.db
        .prepare(
          `INSERT INTO ledger_close_vote (vote_id, ledger_id, seat_id, node_id, role, vote, reason, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(voteId, ledger_id, seat.seat_id, seat.node_id, seat.role, vote, reason, nowStr);

      const saved = this.db
        .prepare('SELECT * FROM ledger_close_vote WHERE vote_id = ?')
        .get(voteId);
      const quorum = this._evaluateCouncilQuorumInTx(ledger);
      return { vote: saved, quorum };
    });
  }

  reviewItem({ ledger_id, item_id, seat_secret, verdict, sha, reason = '' }) {
    if (!['approve', 'reject'].includes(verdict)) {
      throw new LedgerError(
        ERROR_CODES.INVALID_INPUT,
        `verdict must be "approve" or "reject", got "${verdict}"`
      );
    }
    if (typeof sha !== 'string' || !/^[0-9a-fA-F]{4,64}$/.test(sha.trim())) {
      throw new LedgerError(
        ERROR_CODES.INVALID_INPUT,
        'sha must be a 4-64 character hexadecimal commit SHA'
      );
    }
    if (typeof reason !== 'string') {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'reason must be a string');
    }
    if (verdict === 'reject' && reason.trim().length === 0) {
      throw new LedgerError(ERROR_CODES.NOTE_REQUIRED, 'reject verdict requires a non-empty reason');
    }

    this._sweepExpiredSeats(ledger_id);
    return this._withWriteTx(() => {
      const ledger = this._getLedgerOrThrow(ledger_id);
      if (ledger.status === 'closed') {
        throw new LedgerError(ERROR_CODES.LEDGER_CLOSED, `ledger "${ledger_id}" is closed`);
      }
      const row = this.db
        .prepare(
          'SELECT * FROM ledger_item WHERE ledger_id = ? AND (item_id = ? OR code = ?) AND archived_at IS NULL'
        )
        .get(ledger_id, item_id, item_id);
      if (!row) {
        throw new LedgerError(ERROR_CODES.ITEM_NOT_FOUND, `item not found: ${item_id}`);
      }
      const item = parseItemRow(row);

      const nowStr = this._nowIso();
      const actor = this._resolveActorWithSeatInTx(ledger_id, undefined, seat_secret, nowStr);
      const seat = this.db
        .prepare('SELECT * FROM ledger_seat WHERE ledger_id = ? AND node_id = ? AND released_at IS NULL')
        .get(ledger_id, actor.id);

      if (item.assignee_node_id && seat.node_id === item.assignee_node_id) {
        throw new LedgerError(
          ERROR_CODES.PERMISSION_DENIED,
          `reviewer "${seat.node_id}" cannot review their own assigned item "${item.code}"`
        );
      }
      if (ledger.room_mode === 'council') {
        const canReview =
          seatHasCouncilCap(ledger, seat, 'close_vote') || seatHasCouncilCap(ledger, seat, 'reopen');
        if (!canReview) {
          throw new LedgerError(
            ERROR_CODES.PERMISSION_DENIED,
            `role "${seat.role}" lacks review capability (requires "close_vote" or "reopen")`
          );
        }
      } else if (ledger.room_mode === 'orchestrator' && seat.role !== 'leader') {
        throw new LedgerError(
          ERROR_CODES.PERMISSION_DENIED,
          'reviewing items in orchestrator mode requires the "leader" seat'
        );
      }

      const reviewId = generateUlid('lr_');
      const normalizedSha = sha.trim().toLowerCase();
      this.db
        .prepare(
          `INSERT INTO ledger_item_review
             (review_id, ledger_id, item_id, seat_id, node_id, role, verdict, commit_sha, reason, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          reviewId,
          ledger_id,
          item.item_id,
          seat.seat_id,
          seat.node_id,
          seat.role,
          verdict,
          normalizedSha,
          reason,
          nowStr
        );

      const saved = this.db
        .prepare('SELECT * FROM ledger_item_review WHERE review_id = ?')
        .get(reviewId);
      return { review: saved, item_code: item.code };
    });
  }

  summarizeRoom({ ledger_id, stalled_mins = 30 } = {}) {
    const mins = Number(stalled_mins);
    if (!Number.isFinite(mins) || mins < 0) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'stalled_mins must be a non-negative number');
    }
    this._sweepExpiredSeats(ledger_id);
    const ledger = this._getLedgerOrThrow(ledger_id);
    const rawItems = this.db
      .prepare('SELECT * FROM ledger_item WHERE ledger_id = ? AND archived_at IS NULL ORDER BY position ASC')
      .all(ledger_id);
    const items = rawItems.map(parseItemRow);
    const doneCodes = new Set(items.filter((i) => i.status === 'done').map((i) => i.code));
    const latestReviewStmt = this.db.prepare(
      'SELECT * FROM ledger_item_review WHERE ledger_id = ? AND item_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1'
    );
    const nowMs = Date.now();
    const stalledThresholdMs = mins * 60_000;

    const rows = items.map((it) => {
      const pendingDeps = it.blocked_by.filter((c) => !doneCodes.has(c));
      const latestReview = latestReviewStmt.get(ledger_id, it.item_id) || null;
      const ageMins = Math.max(0, Math.floor((nowMs - Date.parse(it.updated_at)) / 60_000));
      const isStalled = it.status === 'doing' && nowMs - Date.parse(it.updated_at) >= stalledThresholdMs;
      const needsReview =
        it.requires_review && it.status !== 'done' && (!latestReview || latestReview.verdict !== 'approve');
      let state = it.status;
      if (it.status === 'todo' && pendingDeps.length === 0) state = 'unblocked';
      else if (it.status === 'todo' && pendingDeps.length > 0) state = 'waiting_deps';
      else if (isStalled) state = `STALLED (${ageMins}m)`;
      else if (it.status === 'doing' && needsReview) state = 'doing (needs review)';
      return {
        code: it.code,
        title: it.title,
        status: it.status,
        state,
        assignee: it.assignee_node_id || '-',
        pending_deps: pendingDeps,
        requires_review: it.requires_review,
        review_verdict: latestReview ? `${latestReview.verdict}@${latestReview.commit_sha.slice(0, 7)}` : '-',
        age_mins: ageMins,
        stalled: isStalled,
      };
    });

    const counts = {
      total: rows.length,
      done: rows.filter((r) => r.status === 'done').length,
      doing: rows.filter((r) => r.status === 'doing').length,
      unblocked: rows.filter((r) => r.state === 'unblocked').length,
      stalled: rows.filter((r) => r.stalled).length,
      blocked: rows.filter((r) => r.status === 'blocked' || r.pending_deps.length > 0).length,
    };

    const lines = [
      `# Room Summary: ${ledger.name} (${ledger.ledger_id}) — mode=${ledger.room_mode}, status=${ledger.status}`,
      `Progress: ${counts.done}/${counts.total} done | ${counts.doing} doing | ${counts.unblocked} unblocked | ${counts.stalled} stalled (>=${mins}m)`,
      '',
      '| Code | State | Assignee | Waiting On | Review | Title |',
      '| --- | --- | --- | --- | --- | --- |',
      ...rows.map(
        (r) =>
          `| ${r.code} | ${r.state} | ${r.assignee} | ${r.pending_deps.length ? r.pending_deps.join(', ') : '-'} | ${r.review_verdict} | ${r.title.replace(/\|/g, '\\|')} |`
      ),
    ];
    return {
      ledger_id: ledger.ledger_id,
      name: ledger.name,
      room_mode: ledger.room_mode,
      status: ledger.status,
      stalled_mins: mins,
      counts,
      items: rows,
      markdown: `${lines.join('\n')}\n`,
    };
  }

  closeLedger(ledgerId, { seat_secret = undefined } = {}) {
    if (seat_secret !== undefined) {
      this._sweepExpiredSeats(ledgerId);
    }
    return this._withWriteTx(() => {
      const ledger = this._getLedgerOrThrow(ledgerId);
      if (ledger.status === 'closed') return ledger;

      const nowStr = this._nowIso();
      if (seat_secret !== undefined) {
        const actor = this._resolveActorWithSeatInTx(ledgerId, undefined, seat_secret, nowStr);
        const seat = this.db
          .prepare('SELECT * FROM ledger_seat WHERE ledger_id = ? AND node_id = ? AND released_at IS NULL')
          .get(ledgerId, actor.id);

        if (ledger.room_mode === 'orchestrator') {
          if (!seat || seat.role !== 'leader') {
            throw new LedgerError(
              ERROR_CODES.PERMISSION_DENIED,
              'only the active leader seat may close an orchestrator ledger'
            );
          }
        } else if (ledger.room_mode === 'council') {
          if (!seatHasCouncilCap(ledger, seat, 'close_vote')) {
            throw new LedgerError(
              ERROR_CODES.PERMISSION_DENIED,
              'closing a council ledger requires the "close_vote" capability'
            );
          }
          const quorum = this._evaluateCouncilQuorumInTx(ledger);
          if (quorum.active_item_count === 0 || quorum.unfinished_items.length > 0) {
            throw new LedgerError(
              ERROR_CODES.LEDGER_NOT_READY_TO_CLOSE,
              quorum.active_item_count === 0
                ? 'cannot close council ledger with zero active items'
                : `cannot close council ledger while items are unfinished: ${quorum.unfinished_items.join(', ')}`,
              { unfinished: quorum.unfinished_items }
            );
          }
          if (quorum.active_vetoes.length > 0) {
            throw new LedgerError(
              ERROR_CODES.CLOSE_VETOED,
              `council close is vetoed by: ${quorum.active_vetoes.map((v) => `${v.role}:${v.node_id}`).join(', ')}`,
              { vetoes: quorum.active_vetoes }
            );
          }
          if (quorum.missing_roles.length > 0) {
            throw new LedgerError(
              ERROR_CODES.CLOSE_QUORUM_NOT_MET,
              `council close quorum not met; missing approvals from: ${quorum.missing_roles.join(', ')}`,
              { missing_roles: quorum.missing_roles, approved_roles: quorum.approved_roles }
            );
          }
        } else {
          const activeItems = this.db
            .prepare('SELECT code, status FROM ledger_item WHERE ledger_id = ? AND archived_at IS NULL ORDER BY position ASC')
            .all(ledgerId);
          if (activeItems.length === 0) {
            throw new LedgerError(
              ERROR_CODES.LEDGER_NOT_READY_TO_CLOSE,
              'cannot close team ledger with zero active items',
              { unfinished: [] }
            );
          }
          const unfinished = activeItems.filter((it) => it.status !== 'done').map((it) => it.code);
          if (unfinished.length > 0) {
            throw new LedgerError(
              ERROR_CODES.LEDGER_NOT_READY_TO_CLOSE,
              `cannot close team ledger while items are unfinished: ${unfinished.join(', ')}`,
              { unfinished }
            );
          }
        }
      }

      this.db
        .prepare(`UPDATE ledger SET status = 'closed', closed_at = ? WHERE ledger_id = ?`)
        .run(nowStr, ledgerId);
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
    actor = undefined,
    seat_secret = undefined,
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
      seatSecret: seat_secret,
      idempotencyKey: idempotency_key,
      attempt,
      op: 'ledger_add_column',
      requestPayload,
      execute: ({ ledger, requestId, timestamp, actor: effActor }) => {
        const caller = effActor;
        if (caller.type === 'node') {
          const grant = this._getGrant(ledger_id, caller.id);
          if (!grant || !grant.can_add_column) {
            throw new LedgerError(ERROR_CODES.PERMISSION_DENIED, `node "${caller.id}" lacks can_add_column`);
          }
          if (ledger.room_mode === 'council') {
            const seat = this.db
              .prepare('SELECT * FROM ledger_seat WHERE ledger_id = ? AND node_id = ? AND released_at IS NULL')
              .get(ledger_id, caller.id);
            const hasFullCol = seatHasCouncilCap(ledger, seat, 'add_column');
            const hasOwnerCol = seatHasCouncilCap(ledger, seat, 'owner_column');
            if (!hasFullCol && hasOwnerCol && write_policy !== 'owner') {
              throw new LedgerError(
                ERROR_CODES.PERMISSION_DENIED,
                `role "${seat.role}" has owner_column only and cannot declare write_policy "${write_policy}"`
              );
            }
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
          created_by_type: caller.type,
          created_by_id: caller.id,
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
                caller.type,
                caller.id,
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
                caller.type,
                caller.id,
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
    actor = undefined,
    seat_secret = undefined,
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
      seatSecret: seat_secret,
      idempotencyKey: idempotency_key,
      attempt,
      op: 'ledger_update_column',
      requestPayload,
      execute: ({ ledger, requestId, timestamp, actor: effActor }) => {
        const actor = effActor;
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
    actor = undefined,
    seat_secret = undefined,
    idempotency_key,
    attempt = 1,
    items,
    run_context = undefined,
  }) {
    const requestPayload = { items, run_context };

    return this._executeIdempotentWrite({
      ledgerId: ledger_id,
      actor,
      seatSecret: seat_secret,
      idempotencyKey: idempotency_key,
      attempt,
      op: 'ledger_add_items',
      requestPayload,
      execute: ({ ledger, requestId, timestamp, actor: effActor }) => {
        const actor = effActor;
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
              if (col.deprecated_at === null && col.required_for_done === 1 && !isRequiredExtValuePresent(finalExt[col.key])) {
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
          const blockedBy = this._validateBlockedBy(raw.blocked_by, itemCodes, code);
          const ownedPaths = this._validateOwnedPaths(raw.owned_paths);
          const assigneeNodeId = raw.assignee_node_id ?? null;
          if (status === 'doing' || status === 'done' || status === 'concern') {
            this._assertDependenciesDoneInTx(ledger_id, blockedBy);
          }
          if (status === 'doing') {
            this._assertWipLimitInTx(ledger, assigneeNodeId);
          }
          if (status !== 'done' && ownedPaths.length > 0 && assigneeNodeId) {
            this._assertOwnershipDisjointInTx(ledger_id, assigneeNodeId, ownedPaths);
            // Also check against earlier items prepared in the same batch
            for (const prev of prepared) {
              if (
                prev.itemRecord.status !== 'done' &&
                prev.itemRecord.assignee_node_id &&
                prev.itemRecord.assignee_node_id !== assigneeNodeId
              ) {
                for (const p of ownedPaths) {
                  for (const op of prev.itemRecord.owned_paths) {
                    if (this._pathsOverlap(p, op)) {
                      throw new LedgerError(
                        ERROR_CODES.OWNERSHIP_CONFLICT,
                        `owned_paths "${p}" for "${assigneeNodeId}" overlaps with "${op}" owned by "${prev.itemRecord.assignee_node_id}" (${prev.itemRecord.code})`,
                        {
                          conflicting_item: prev.itemRecord.code,
                          conflicting_assignee: prev.itemRecord.assignee_node_id,
                          path: p,
                          conflicting_path: op,
                        }
                      );
                    }
                  }
                }
              }
            }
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
            assignee_node_id: assigneeNodeId,
            status,
            blocked_by: blockedBy,
            owned_paths: ownedPaths,
            requires_review: Boolean(raw.requires_review),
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
            blocked_by: blockedBy,
            owned_paths: ownedPaths,
            requires_review: Boolean(raw.requires_review),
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
                 assignee_node_id, status, blocked_by, owned_paths, requires_review, refs, latest_note, latest_note_by_type,
                 latest_note_by_id, latest_note_at, ext, version,
                 created_by_type, created_by_id, created_at,
                 updated_by_type, updated_by_id, updated_at, archived_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, NULL)`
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
                JSON.stringify(itemRecord.blocked_by),
                JSON.stringify(itemRecord.owned_paths),
                itemRecord.requires_review ? 1 : 0,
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
    actor = undefined,
    seat_secret = undefined,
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
      seatSecret: seat_secret,
      idempotencyKey: idempotency_key,
      attempt,
      op: 'ledger_update_item',
      requestPayload,
      execute: ({ ledger, requestId, timestamp, actor: effActor }) => {
        const actor = effActor;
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
        const activeSeat =
          actor.type === 'node'
            ? this.db
                .prepare('SELECT * FROM ledger_seat WHERE ledger_id = ? AND node_id = ? AND released_at IS NULL')
                .get(ledger_id, actor.id)
            : null;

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

        // Helper for row-level update permission (accepts optional effective assignee after atomic self-claim)
        const canUpdateRow = (effectiveAssignee = item.assignee_node_id) => {
          if (actor.type !== 'node') return true;
          if (!grant) return false;
          if (grant.update_scope === 'all') return true;
          if (grant.update_scope === 'assigned' && effectiveAssignee === actor.id) return true;
          return false;
        };

        // Note-only path (no set, no archive): exempt from expected_version, never touches refs
        if (!hasSet) {
          const hasNoteAny = seatHasCouncilCap(ledger, activeSeat, 'note_any');
          if (!canUpdateRow() && !(actor.type === 'node' && grant && grant.can_add_item) && !hasNoteAny) {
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
            const hint = this._getColumnsMap(ledger_id).has(field)
              ? `; "${field}" is a custom column, pass it as set.ext.${field}`
              : '';
            throw new LedgerError(ERROR_CODES.INVALID_INPUT, `unsupported set field "${field}"${hint}`);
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

        // Structural fields require can_add_item, except atomic self-claim on unassigned items
        for (const field of STRUCTURAL_FIELDS) {
          if (Object.prototype.hasOwnProperty.call(set, field)) {
            const val = set[field];
            const canSelfClaim =
              ledger.room_mode !== 'council' || seatHasCouncilCap(ledger, activeSeat, 'self_claim');
            const isAtomicSelfClaim =
              field === 'assignee_node_id' &&
              actor.type === 'node' &&
              item.assignee_node_id === null &&
              val === actor.id &&
              canSelfClaim &&
              grant &&
              (grant.update_scope === 'assigned' || grant.update_scope === 'all');
            const isUnassignCap =
              field === 'assignee_node_id' &&
              seatHasCouncilCap(ledger, activeSeat, 'unassign') &&
              val === null;

            if (actor.type === 'node' && !isAtomicSelfClaim && !isUnassignCap && (!grant || !grant.can_add_item)) {
              throw new LedgerError(
                ERROR_CODES.PERMISSION_DENIED,
                `updating "${field}" requires can_add_item`
              );
            }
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
            if (field === 'blocked_by') {
              const normalizedDeps = this._validateBlockedBy(val, itemCodes, item.code);
              nextState.blocked_by = normalizedDeps;
              eventPayload.blocked_by = normalizedDeps;
              continue;
            }
            if (field === 'owned_paths') {
              const normalizedPaths = this._validateOwnedPaths(val);
              nextState.owned_paths = normalizedPaths;
              eventPayload.owned_paths = normalizedPaths;
              continue;
            }
            if (field === 'requires_review') {
              if (typeof val !== 'boolean') {
                throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'requires_review must be a boolean');
              }
              nextState.requires_review = val;
              eventPayload.requires_review = val;
              continue;
            }
            if (isAtomicSelfClaim) {
              this._assertDependenciesDoneInTx(ledger_id, nextState.blocked_by);
            }
            nextState[field] = val;
            eventPayload[field] = val;
          }
          if (
            nextState.status !== 'done' &&
            nextState.assignee_node_id &&
            Array.isArray(nextState.owned_paths) &&
            nextState.owned_paths.length > 0
          ) {
            this._assertOwnershipDisjointInTx(
              ledger_id,
              nextState.assignee_node_id,
              nextState.owned_paths,
              item_id
            );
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
            } else if (!canUpdateRow(nextState.assignee_node_id)) {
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
          if (!canUpdateRow(nextState.assignee_node_id)) {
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

        // status (requires row update permission, reopen cap, or unassign reset-to-todo)
        if (Object.prototype.hasOwnProperty.call(set, 'status')) {
          const isCapReopen =
            seatHasCouncilCap(ledger, activeSeat, 'reopen') &&
            (item.status === 'done' || item.status === 'concern') &&
            set.status === 'doing';
          const isCapUnassignReset =
            seatHasCouncilCap(ledger, activeSeat, 'unassign') &&
            set.status === 'todo' &&
            Object.prototype.hasOwnProperty.call(set, 'assignee_node_id') &&
            set.assignee_node_id === null;

          if (!canUpdateRow(nextState.assignee_node_id) && !isCapReopen && !isCapUnassignReset) {
            throw new LedgerError(
              ERROR_CODES.PERMISSION_DENIED,
              `actor "${actor.id}" lacks row update permission for status`
            );
          }
          validateStatusTransition(item.status, set.status, validatedNote);
          if ((item.status === 'done' || item.status === 'concern') && set.status === 'doing') {
            this._assertReopenLimitInTx(ledger, item_id);
          }
          if (set.status === 'doing' || set.status === 'done' || set.status === 'concern') {
            this._assertDependenciesDoneInTx(ledger_id, nextState.blocked_by);
          }
          if (set.status === 'doing') {
            this._assertWipLimitInTx(ledger, nextState.assignee_node_id, item_id);
          }
          if (set.status === 'done' && nextState.requires_review) {
            const latestReview = this.db
              .prepare(
                'SELECT * FROM ledger_item_review WHERE ledger_id = ? AND item_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1'
              )
              .get(ledger_id, item_id);
            if (!latestReview || latestReview.verdict !== 'approve') {
              throw new LedgerError(
                ERROR_CODES.ITEM_REVIEW_REQUIRED,
                `cannot mark item "${item.code}" done: requires an independent "approve" review verdict bound to a commit SHA`
              );
            }
          }
          if (set.status === 'done' || set.status === 'concern') {
            for (const col of columnsMap.values()) {
              if (col.deprecated_at === null && col.required_for_done === 1) {
                if (!isRequiredExtValuePresent(nextState.ext[col.key])) {
                  throw new LedgerError(
                    ERROR_CODES.MISSING_REQUIRED_COLUMN,
                    `cannot mark item "${set.status}": missing or empty required column "${col.key}"`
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

        const unreadMessages =
          actor.type === 'node' ? this._countUnreadMessagesInTx(ledger_id, actor.id) : 0;

        return {
          response: { item: updatedItem, ...(actor.type === 'node' ? { unread_messages: unreadMessages } : {}) },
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
                        blocked_by = ?,
                        owned_paths = ?,
                        requires_review = ?,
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
                JSON.stringify(updatedItem.blocked_by),
                JSON.stringify(updatedItem.owned_paths),
                updatedItem.requires_review ? 1 : 0,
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
          blocked_by: payload.blocked_by ?? [],
          owned_paths: payload.owned_paths ?? [],
          requires_review: Boolean(payload.requires_review),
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

'use strict';

const crypto = require('node:crypto');

const ERROR_CODES = Object.freeze({
  LEDGER_NOT_FOUND: 'ledger_not_found',
  LEDGER_CLOSED: 'ledger_closed',
  REQUEST_CONFLICT: 'request_conflict',
  PERMISSION_DENIED: 'permission_denied',
  ITEM_NOT_FOUND: 'item_not_found',
  ITEM_ARCHIVED: 'item_archived',
  VERSION_CONFLICT: 'version_conflict',
  INVALID_TRANSITION: 'invalid_transition',
  NOTE_REQUIRED: 'note_required',
  MISSING_REQUIRED_COLUMN: 'missing_required_column',
  COLUMN_NOT_FOUND: 'column_not_found',
  COLUMN_CONFLICT: 'column_conflict',
  COLUMN_LIMIT_EXCEEDED: 'column_limit_exceeded',
  INVALID_COLUMN_POLICY: 'invalid_column_policy',
  UNKNOWN_COLUMN: 'unknown_column',
  INVALID_EXT_VALUE: 'invalid_ext_value',
  INVALID_INPUT: 'invalid_input',
  ROOM_FULL: 'room_full',
  SEAT_ALREADY_TAKEN: 'seat_already_taken',
  SEAT_ROLE_UNAVAILABLE: 'seat_role_unavailable',
  INVALID_TTL: 'invalid_ttl',
  INVALID_SEAT_SECRET: 'invalid_seat_secret',
  SEAT_EXPIRED: 'seat_expired',
  ITEM_BLOCKED_BY_DEPENDENCY: 'item_blocked_by_dependency',
  INBOX_FULL: 'inbox_full',
  UNKNOWN_RECIPIENT: 'unknown_recipient',
  LEDGER_NOT_READY_TO_CLOSE: 'ledger_not_ready_to_close',
  CLOSE_QUORUM_NOT_MET: 'close_quorum_not_met',
  CLOSE_VETOED: 'close_vetoed',
  WIP_LIMIT_REACHED: 'wip_limit_reached',
  REOPEN_LIMIT_REACHED: 'reopen_limit_reached',
  OWNERSHIP_CONFLICT: 'ownership_conflict',
  ITEM_REVIEW_REQUIRED: 'item_review_required',
});

class LedgerError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }

  toJSON() {
    return {
      error: this.code,
      message: this.message,
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

const RESERVED_COLUMN_KEYS = new Set([
  'item_id', 'ledger_id', 'code', 'parent_id', 'position',
  'title', 'description', 'assignee_node_id', 'status',
  'latest_note', 'latest_note_by_type', 'latest_note_by_id',
  'latest_note_at', 'refs', 'ext', 'version',
  'created_by_type', 'created_by_id', 'created_at',
  'updated_by_type', 'updated_by_id', 'updated_at', 'archived_at', 'blocked_by',
]);

const COLUMN_TYPES = new Set([
  'text', 'number', 'boolean', 'enum', 'multi_enum',
  'datetime', 'url', 'node_ref', 'item_ref',
]);

const ACTOR_TYPES = new Set(['node', 'user', 'system']);

const STATUS_TRANSITIONS = Object.freeze({
  todo: { doing: false, blocked: true },
  doing: { todo: false, done: false, concern: true, blocked: true },
  done: { doing: true },
  concern: { doing: true },
  blocked: { todo: false, doing: false },
});

const COLUMN_KEY_RE = /^[a-z][a-z0-9_]{1,39}$/;
const ISO_OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function canonicalize(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalize(v === undefined ? null : v)).join(',')}]`;
  }
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(',')}}`;
}

function hashRequest(op, payload) {
  return crypto
    .createHash('sha256')
    .update(`${op}:${canonicalize(payload)}`)
    .digest('hex');
}

function hashSecret(secret) {
  return crypto.createHash('sha256').update(String(secret)).digest('hex');
}

function validateActor(actor) {
  if (!actor || typeof actor !== 'object') {
    throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'actor object is required');
  }
  if (!ACTOR_TYPES.has(actor.type)) {
    throw new LedgerError(ERROR_CODES.INVALID_INPUT, `invalid actor.type: ${actor.type}`);
  }
  if (typeof actor.id !== 'string' || actor.id.trim().length === 0) {
    throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'actor.id must be a non-empty string');
  }
}

function validateIdempotency(idempotencyKey, attempt) {
  if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0) {
    throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'idempotency_key must be a non-empty string');
  }
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'attempt must be a positive integer');
  }
}

function validateHttpUrl(value, fieldName) {
  if (typeof value !== 'string') {
    throw new LedgerError(ERROR_CODES.INVALID_INPUT, `${fieldName} must be an http:// or https:// URL`);
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new LedgerError(ERROR_CODES.INVALID_INPUT, `${fieldName} is not a valid URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new LedgerError(ERROR_CODES.INVALID_INPUT, `${fieldName} must use http:// or https://`);
  }
}

function validateRefs(refs) {
  if (refs === undefined) return;
  if (refs === null || typeof refs !== 'object' || Array.isArray(refs)) {
    throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'refs must be a JSON object');
  }
  if (refs.url !== undefined && refs.url !== null) {
    validateHttpUrl(refs.url, 'refs.url');
  }
  if (Array.isArray(refs.urls)) {
    for (const u of refs.urls) {
      validateHttpUrl(u, 'refs.urls[]');
    }
  }
}

function validateNote(note) {
  if (note === undefined || note === null) return null;
  if (typeof note !== 'string') {
    throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'note must be a string');
  }
  if (note.length > 4000) {
    throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'note exceeds 4000 characters');
  }
  return note;
}

function validateColumnKey(key) {
  if (typeof key !== 'string' || !COLUMN_KEY_RE.test(key)) {
    throw new LedgerError(ERROR_CODES.INVALID_INPUT, `invalid column key: ${key}`);
  }
  if (RESERVED_COLUMN_KEYS.has(key)) {
    throw new LedgerError(ERROR_CODES.INVALID_INPUT, `reserved column key: ${key}`);
  }
}

function validateColumnOptions(type, options) {
  if (type === 'enum' || type === 'multi_enum') {
    if (!Array.isArray(options) || options.length === 0) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, `${type} column requires a non-empty options array`);
    }
    for (const opt of options) {
      if (typeof opt !== 'string' || opt.length === 0) {
        throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'column options must be non-empty strings');
      }
    }
    return [...new Set(options)];
  }
  if (options !== undefined && options !== null) {
    throw new LedgerError(ERROR_CODES.INVALID_INPUT, `options is only allowed for enum and multi_enum columns`);
  }
  return null;
}

function validateStatusTransition(fromStatus, toStatus, note) {
  if (fromStatus === toStatus) return;
  const allowed = STATUS_TRANSITIONS[fromStatus];
  if (!allowed || !Object.prototype.hasOwnProperty.call(allowed, toStatus)) {
    throw new LedgerError(
      ERROR_CODES.INVALID_TRANSITION,
      `cannot transition status from ${fromStatus} to ${toStatus}`
    );
  }
  const requiresNote = allowed[toStatus];
  if (requiresNote && (typeof note !== 'string' || note.trim().length === 0)) {
    throw new LedgerError(
      ERROR_CODES.NOTE_REQUIRED,
      `transition from ${fromStatus} to ${toStatus} requires a non-empty note`
    );
  }
}

function validateExtValue(col, value, context) {
  if (value === null) return; // clearing value is valid
  const fail = (reason) => {
    throw new LedgerError(
      ERROR_CODES.INVALID_EXT_VALUE,
      `invalid value for column "${col.key}": ${reason}`,
      { key: col.key, type: col.type, reason }
    );
  };

  switch (col.type) {
    case 'text':
      if (typeof value !== 'string') fail('expected string');
      if (value.length > 2000) fail('exceeds 2000 characters');
      break;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) fail('expected finite number');
      break;
    case 'boolean':
      if (typeof value !== 'boolean') fail('expected boolean');
      break;
    case 'enum': {
      const opts = JSON.parse(col.options);
      if (typeof value !== 'string' || !opts.includes(value)) {
        fail(`must be one of [${opts.join(', ')}]`);
      }
      break;
    }
    case 'multi_enum': {
      const opts = JSON.parse(col.options);
      if (!Array.isArray(value)) fail('expected array of strings');
      for (const entry of value) {
        if (typeof entry !== 'string' || !opts.includes(entry)) {
          fail(`invalid option "${entry}"`);
        }
      }
      break;
    }
    case 'datetime':
      if (typeof value !== 'string' || !ISO_OFFSET_RE.test(value) || Number.isNaN(Date.parse(value))) {
        fail('expected ISO 8601 datetime with timezone offset');
      }
      break;
    case 'url': {
      if (typeof value !== 'string') fail('expected http:// or https:// URL');
      let parsed;
      try {
        parsed = new URL(value);
      } catch {
        fail('malformed URL');
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        fail('URL scheme must be http:// or https://');
      }
      break;
    }
    case 'node_ref':
      if (typeof value !== 'string' || value.trim().length === 0) {
        fail('expected non-empty node_id');
      }
      if (context.knownNodes && context.knownNodes.size > 0 && !context.knownNodes.has(value)) {
        fail(`unknown node_ref "${value}"`);
      }
      break;
    case 'item_ref':
      if (typeof value !== 'string' || !context.itemCodes.has(value)) {
        fail(`item_ref "${value}" does not exist in ledger`);
      }
      break;
    default:
      fail(`unsupported column type "${col.type}"`);
  }
}

module.exports = {
  ERROR_CODES,
  LedgerError,
  RESERVED_COLUMN_KEYS,
  COLUMN_TYPES,
  ACTOR_TYPES,
  STATUS_TRANSITIONS,
  canonicalize,
  hashRequest,
  hashSecret,
  validateActor,
  validateIdempotency,
  validateHttpUrl,
  validateRefs,
  validateNote,
  validateColumnKey,
  validateColumnOptions,
  validateStatusTransition,
  validateExtValue,
};

'use strict';

const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const SECRET_PATTERNS = [
  /\bpermit_key_[A-Za-z0-9_\-]{8,}\b/g,
  /\bsk-[A-Za-z0-9_\-]{12,}\b/g,
  /\bghp_[A-Za-z0-9]{12,}\b/g,
  /\bwlt_[A-Za-z0-9_\-]{8,}\b/g,
  /\blsec_[A-Za-z0-9_\-]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9._\-]{16,}\b/g,
];

function redactSecrets(text) {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (m) => {
      if (m.startsWith('Bearer ')) return 'Bearer [REDACTED]';
      const prefix = m.slice(0, Math.min(6, m.indexOf('_') + 1 || 3));
      return `${prefix}[REDACTED]`;
    });
  }
  return out;
}

function redactDeep(value) {
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v);
    return out;
  }
  return value;
}

function ensureSyncTable(journal) {
  journal.db.exec(
    'CREATE TABLE IF NOT EXISTS squad_ledger_sync (source TEXT PRIMARY KEY, last_rowid INTEGER NOT NULL)'
  );
}

function getWatermark(journal, source) {
  const row = journal.db
    .prepare('SELECT last_rowid FROM squad_ledger_sync WHERE source = ?')
    .get(source);
  return row ? Number(row.last_rowid) : 0;
}

function setWatermark(journal, source, lastRowid) {
  journal.db
    .prepare(
      'INSERT INTO squad_ledger_sync (source, last_rowid) VALUES (?, ?) ON CONFLICT(source) DO UPDATE SET last_rowid = excluded.last_rowid'
    )
    .run(source, lastRowid);
}

function tableExists(db, name) {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name);
  return Boolean(row);
}

/**
 * Incrementally sync new rows from ledger.db (ledger_event, ledger_message,
 * ledger_item_review) into the log-search event journal. Runs in <5ms via
 * SQLite rowid watermarks.
 */
function syncLedgerToJournal(journal, ledgerDbPath) {
  if (!ledgerDbPath || !fs.existsSync(ledgerDbPath)) {
    return { synced: 0 };
  }
  ensureSyncTable(journal);

  const ldb = new DatabaseSync(ledgerDbPath, { readOnly: true });
  let synced = 0;
  try {
    // 1. ledger_event
    if (tableExists(ldb, 'ledger_event')) {
      const wm = getWatermark(journal, 'ledger_event');
      const rows = ldb
        .prepare(
          `SELECT e.rowid AS _rid, e.event_id, e.ledger_id, e.seq, e.type AS event_kind,
                  e.item_id, i.code AS item_code, e.column_id, e.payload, e.note,
                  e.actor_type, e.actor_id, e.created_at
             FROM ledger_event e
             LEFT JOIN ledger_item i ON i.item_id = e.item_id
            WHERE e.rowid > ?
            ORDER BY e.rowid ASC`
        )
        .all(wm);
      let maxRid = wm;
      for (const r of rows) {
        let parsedPayload = {};
        try {
          parsedPayload = JSON.parse(r.payload || '{}');
        } catch {
          parsedPayload = { raw: r.payload };
        }
        journal.append(
          redactDeep({
            type: 'LedgerEvent',
            ledger_id: r.ledger_id,
            seq: r.seq,
            event_id: r.event_id,
            event_kind: r.event_kind,
            item_id: r.item_id,
            item_code: r.item_code || null,
            actor: `${r.actor_type}:${r.actor_id}`,
            note: r.note || null,
            payload: parsedPayload,
            created_at: r.created_at,
          }),
          { recordedAt: Date.parse(r.created_at) || Date.now() }
        );
        maxRid = Math.max(maxRid, Number(r._rid));
        synced++;
      }
      if (maxRid > wm) setWatermark(journal, 'ledger_event', maxRid);
    }

    // 2. ledger_message
    if (tableExists(ldb, 'ledger_message')) {
      const wm = getWatermark(journal, 'ledger_message');
      const rows = ldb
        .prepare(
          `SELECT m.rowid AS _rid, m.message_id, m.ledger_id, m.seq, m.from_type, m.from_id,
                  m.to_node_id, m.kind, m.item_id, i.code AS item_code, m.body, m.created_at
             FROM ledger_message m
             LEFT JOIN ledger_item i ON i.item_id = m.item_id
            WHERE m.rowid > ?
            ORDER BY m.rowid ASC`
        )
        .all(wm);
      let maxRid = wm;
      for (const r of rows) {
        journal.append(
          redactDeep({
            type: 'LedgerMessage',
            ledger_id: r.ledger_id,
            seq: r.seq,
            message_id: r.message_id,
            from: `${r.from_type}:${r.from_id}`,
            to: r.to_node_id,
            kind: r.kind,
            item_id: r.item_id,
            item_code: r.item_code || null,
            body: r.body,
            created_at: r.created_at,
          }),
          { recordedAt: Date.parse(r.created_at) || Date.now() }
        );
        maxRid = Math.max(maxRid, Number(r._rid));
        synced++;
      }
      if (maxRid > wm) setWatermark(journal, 'ledger_message', maxRid);
    }

    // 3. ledger_item_review
    if (tableExists(ldb, 'ledger_item_review')) {
      const wm = getWatermark(journal, 'ledger_item_review');
      const rows = ldb
        .prepare(
          `SELECT rv.rowid AS _rid, rv.review_id, rv.ledger_id, rv.item_id, i.code AS item_code,
                  rv.seat_id, rv.node_id, rv.role, rv.verdict, rv.commit_sha, rv.reason, rv.created_at
             FROM ledger_item_review rv
             LEFT JOIN ledger_item i ON i.item_id = rv.item_id
            WHERE rv.rowid > ?
            ORDER BY rv.rowid ASC`
        )
        .all(wm);
      let maxRid = wm;
      for (const r of rows) {
        journal.append(
          redactDeep({
            type: 'LedgerReview',
            ledger_id: r.ledger_id,
            review_id: r.review_id,
            item_id: r.item_id,
            item_code: r.item_code || null,
            reviewer: r.node_id,
            role: r.role,
            verdict: r.verdict,
            commit_sha: r.commit_sha,
            reason: r.reason || '',
            created_at: r.created_at,
          }),
          { recordedAt: Date.parse(r.created_at) || Date.now() }
        );
        maxRid = Math.max(maxRid, Number(r._rid));
        synced++;
      }
      if (maxRid > wm) setWatermark(journal, 'ledger_item_review', maxRid);
    }
  } finally {
    ldb.close();
  }
  return { synced };
}

module.exports = { redactSecrets, redactDeep, syncLedgerToJournal };

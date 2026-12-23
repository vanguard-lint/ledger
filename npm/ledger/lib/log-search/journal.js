'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { DEFAULT_LOG_POLICY, resolvePolicy } = require('./policy');

const LOG_TABLE = Object.freeze({
  name: 'events',
  columns: Object.freeze({
    position: 'INTEGER: zero-based journal position',
    recorded_at: 'INTEGER: journal timestamp in milliseconds, nullable',
    type: 'TEXT: domain event discriminator, nullable',
    event: 'TEXT: domain event as JSON',
    record: 'TEXT: observed journal record as JSON, including envelope and metadata',
  }),
});

function domainEvent(recordJson) {
  const record = JSON.parse(recordJson);
  if (record !== null && typeof record === 'object' && !Array.isArray(record) && 'event' in record) {
    return record.event;
  }
  return record;
}

function openLogJournal(dbPath, options) {
  const policy = resolvePolicy(DEFAULT_LOG_POLICY, options && options.policy, 'log policy');
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const db = new DatabaseSync(dbPath === ':memory:' ? ':memory:' : dbPath);
  if (dbPath !== ':memory:') {
    // Order matters: without a busy timeout, concurrent supervisors fail here with "database is locked".
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec(
    'CREATE TABLE IF NOT EXISTS events (position INTEGER PRIMARY KEY, recorded_at INTEGER, type TEXT, event TEXT NOT NULL, record TEXT NOT NULL)'
  );

  const position = () => {
    const row = db.prepare('SELECT COALESCE(MAX(position) + 1, 0) AS p FROM events').get();
    return row ? row.p : 0;
  };

  const append = (event, appendOptions) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const at = position();
      const recordedAt =
        appendOptions && appendOptions.recordedAt !== undefined
          ? appendOptions.recordedAt
          : Date.now();
      const record = JSON.stringify(
        (appendOptions && appendOptions.record) || {
          position: at,
          recorded_at: recordedAt,
          event,
        }
      );
      const type =
        event !== null && typeof event === 'object' && typeof event.type === 'string'
          ? event.type
          : null;
      db.prepare(
        'INSERT INTO events (position, recorded_at, type, event, record) VALUES (?, ?, ?, ?, ?)'
      ).run(at, recordedAt, type, JSON.stringify(event), record);
      db.exec('COMMIT');
      return at;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  };

  const read = (from, to) =>
    db
      .prepare(
        'SELECT position, recorded_at, type, event, record FROM events WHERE position >= ? AND position < ? ORDER BY position'
      )
      .all(from, to);

  return { db, policy, position, append, read, close: () => db.close() };
}

module.exports = { LOG_TABLE, domainEvent, openLogJournal };

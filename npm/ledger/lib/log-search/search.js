'use strict';

const { createHash } = require('node:crypto');
const { domainEvent } = require('./journal');
const { DEFAULT_LOG_SEARCH_INDEX_POLICY, resolvePolicy } = require('./policy');

const encoder = new TextEncoder();

function eventText(recordJson, maxBytes) {
  const event = domainEvent(recordJson);
  const pending = [event];
  const strings = [];
  let bytes = 0;
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === 'string') {
      bytes += encoder.encode(value).byteLength + (strings.length ? 1 : 0);
      if (bytes > maxBytes) throw new Error(`Search event exceeds maxTextBytes ${maxBytes}`);
      strings.push(value);
    } else if (value !== null && typeof value === 'object') {
      const children = Object.values(value);
      for (let index = children.length - 1; index >= 0; index--) pending.push(children[index]);
    }
  }
  return {
    type:
      event !== null && typeof event === 'object' && typeof event.type === 'string'
        ? event.type
        : null,
    text: strings.join('\n'),
  };
}

function indexTableName(name, tokenizer) {
  const digest = createHash('sha256')
    .update(encoder.encode(JSON.stringify([name, tokenizer])))
    .digest('hex');
  return `experimental_log_search_v2_${digest.slice(0, 16)}`;
}

function searchLog(journal, input, options) {
  const policy = resolvePolicy(
    DEFAULT_LOG_SEARCH_INDEX_POLICY,
    options && options.policy,
    'search index policy'
  );
  for (const name of ['batchSize', 'maxIndexEvents', 'maxTextBytes']) {
    if (!Number.isSafeInteger(policy[name]) || policy[name] < 1) {
      throw new Error(`${name} must be a positive safe integer`);
    }
  }
  if (!['unicode61', 'porter unicode61', 'trigram'].includes(policy.tokenizer)) {
    throw new Error('Unsupported search tokenizer');
  }
  const logPolicy = journal.policy;
  const request = {
    query: input.query,
    type: input.type ?? null,
    from: input.from ?? 0,
    through: input.through ?? journal.position(),
    limit: input.limit ?? logPolicy.maxResults,
    snippetChars: input.snippetChars ?? 256,
    snippetTokens: input.snippetTokens ?? logPolicy.maxSnippetTokens,
    maxQueryChars: logPolicy.maxQueryChars,
  };
  for (const value of [
    request.limit,
    request.snippetChars,
    request.snippetTokens,
    request.maxQueryChars,
  ]) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid search limit');
  }
  if (
    request.limit >= Number.MAX_SAFE_INTEGER ||
    request.snippetTokens > 64 ||
    typeof request.query !== 'string' ||
    !request.query.trim() ||
    request.query.includes('\0') ||
    request.query.length > request.maxQueryChars
  ) {
    throw new Error('Search query exceeds its policy');
  }
  const head = journal.position();
  if (
    !Number.isSafeInteger(request.from) ||
    !Number.isSafeInteger(request.through) ||
    request.from < 0 ||
    request.through < request.from ||
    request.through > head
  ) {
    throw new Error('Search range is outside the thread history');
  }

  const db = journal.db;
  const table = indexTableName((options && options.name) || 'journal', policy.tokenizer);
  db.exec(
    'CREATE TABLE IF NOT EXISTS experimental_log_search_index (name TEXT PRIMARY KEY, position INTEGER NOT NULL) WITHOUT ROWID'
  );
  db.exec(
    `CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING fts5(type UNINDEXED, text, tokenize='${policy.tokenizer}')`
  );

  let remaining = policy.maxIndexEvents;
  while (true) {
    const progress = db
      .prepare('SELECT position FROM experimental_log_search_index WHERE name = ?')
      .get(table);
    const from = progress ? progress.position : 0;
    if (!Number.isSafeInteger(from) || from < 0 || from > head) {
      throw new Error('Invalid search index position');
    }
    if (from >= request.through) break;
    if (remaining === 0) {
      throw new Error(
        `Search index incomplete: indexedThrough ${from}, through ${request.through}, maxIndexEvents ${policy.maxIndexEvents}; retry with a new call ID to resume`
      );
    }
    const to = Math.min(request.through, from + Math.min(policy.batchSize, remaining));
    const rows = db
      .prepare(
        'SELECT position, record FROM events WHERE position >= ? AND position < ? ORDER BY position'
      )
      .all(from, to);
    if (rows.length !== to - from) throw new Error('Search index journal range is unavailable');
    for (let offset = 0; offset < rows.length; offset++) {
      const row = rows[offset];
      if (row.position !== from + offset || typeof row.record !== 'string') {
        throw new Error('Invalid search index journal sequence');
      }
      const doc = eventText(row.record, policy.maxTextBytes);
      db.prepare(`INSERT INTO ${table}(rowid, type, text) VALUES (?, ?, ?)`).run(
        row.position,
        doc.type,
        doc.text
      );
    }
    remaining -= rows.length;
    db.prepare(
      'INSERT INTO experimental_log_search_index (name, position) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET position = excluded.position'
    ).run(table, to);
    if (to === request.through) break;
  }

  const progress = db
    .prepare('SELECT position FROM experimental_log_search_index WHERE name = ?')
    .get(table);
  const rows = db
    .prepare(
      `SELECT rowid AS position, type, bm25(${table}) AS score, substr(snippet(${table}, 1, '', '', '...', ?), 1, ?) AS snippet FROM ${table} WHERE ${table} MATCH ? AND rowid >= ? AND rowid < ? AND (? IS NULL OR type = ?) ORDER BY score, rowid LIMIT ?`
    )
    .all(
      request.snippetTokens,
      request.snippetChars + 1,
      request.query,
      request.from,
      request.through,
      request.type ?? null,
      request.type ?? null,
      request.limit + 1
    );

  return {
    from: request.from,
    through: request.through,
    limit: request.limit,
    hits: rows.slice(0, request.limit).map((row) => ({
      position: row.position,
      type: row.type,
      score: row.score,
      snippet: row.snippet.slice(0, request.snippetChars),
      truncated: row.snippet.length > request.snippetChars,
    })),
    more: rows.length > request.limit,
    indexedThrough: progress ? progress.position : 0,
    indexPolicy: policy,
    policy: logPolicy,
  };
}

module.exports = { eventText, indexTableName, searchLog };

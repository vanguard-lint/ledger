'use strict';

const { clipText } = require('./clip');
const { DEFAULT_LOG_POLICY, DEFAULT_LOG_QUERY_POLICY, resolvePolicy } = require('./policy');

function stripLiterals(sql) {
  return sql.replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"]|"")*"/g, '""');
}

const FORBIDDEN =
  /\b(pragma|attach|detach|insert|update|delete|drop|alter|create|vacuum|reindex|begin|commit|rollback|replace|fiddle)\b/i;
const FORBIDDEN_TABLE =
  /\b(sqlite_(master|temp_master|sequence)|experimental_log_search_|squad_ledger_sync)\b/i;

function queryLog(journal, input, options) {
  const policy = resolvePolicy(
    DEFAULT_LOG_QUERY_POLICY,
    options && options.policy,
    'query policy'
  );
  const sql = input && input.sql;
  if (typeof sql !== 'string' || !sql.trim() || sql.includes('\0')) {
    throw new Error('Query must be one non-empty SELECT statement');
  }
  if (sql.length > policy.maxQueryChars) {
    throw new Error(`Query exceeds maxQueryChars ${policy.maxQueryChars}`);
  }
  const stripped = stripLiterals(sql);
  if (stripped.replace(/;\s*$/, '').includes(';')) {
    throw new Error('Query rejected: multiple statements are not allowed');
  }
  if (!/^\s*(select|with)\b/i.test(stripped)) {
    throw new Error('Query rejected: only read-only SELECT statements are allowed');
  }
  if (FORBIDDEN.test(stripped) || FORBIDDEN_TABLE.test(stripped)) {
    throw new Error(
      'Query rejected: only the events table is readable; connection changes and PRAGMAs are rejected'
    );
  }

  const head = journal.position();
  const from = (input && input.from) ?? 0;
  const through = (input && input.through) ?? head;
  if (
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(through) ||
    from < 0 ||
    through < from ||
    through > head
  ) {
    throw new Error('Query range is outside the thread history');
  }
  const readEvents = through - from;
  if (readEvents > policy.maxReadEvents) {
    throw new Error(
      `Query exceeds maxReadEvents ${policy.maxReadEvents}; work limits fail explicitly and never return partial aggregates`
    );
  }
  const history = journal.read(from, through);
  let readBytes = 0;
  for (const row of history) readBytes += Buffer.byteLength(row.record);
  if (readBytes > policy.maxReadBytes) {
    throw new Error(
      `Query exceeds maxReadBytes ${policy.maxReadBytes}; work limits fail explicitly and never return partial aggregates`
    );
  }

  const statement = journal.db.prepare(sql);
  const columns = (statement.columns ? statement.columns() : []).map((col) => col.name);
  if (columns.length === 0) throw new Error('Query rejected: statement returns no columns');
  if (columns.length > policy.maxColumns) {
    throw new Error(`Query exceeds maxColumns ${policy.maxColumns}`);
  }
  const rows = [];
  let resultBytes = 0;
  let moreRows = false;
  for (const row of statement.iterate()) {
    const text = JSON.stringify(row);
    if (text.length > policy.maxValueBytes) {
      throw new Error(
        `Query result value exceeds maxValueBytes ${policy.maxValueBytes}; work limits fail explicitly`
      );
    }
    if (resultBytes + text.length > policy.maxResultBytes) {
      moreRows = true;
      break;
    }
    rows.push(row);
    resultBytes += text.length;
  }
  const clipped = clipText(JSON.stringify({ columns, rows }), policy.maxResultBytes);
  return {
    from,
    through,
    queryPolicy: policy,
    readEvents,
    readBytes,
    text: clipped.text,
    truncated: clipped.truncated,
    moreRows,
    policy: DEFAULT_LOG_POLICY,
  };
}

module.exports = { queryLog };

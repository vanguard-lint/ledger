'use strict';

const { ERROR_CODES, LedgerError } = require('./validation');

function escapeMarkdownCell(value) {
  if (value === null || value === undefined) return '';
  let str;
  if (Array.isArray(value)) {
    str = value.join(', ');
  } else if (typeof value === 'object') {
    str = JSON.stringify(value);
  } else {
    str = String(value);
  }
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ');
}

function buildMarkdownTable(headers, rows) {
  const headerLine = `| ${headers.map(escapeMarkdownCell).join(' | ')} |`;
  const sepLine = `| ${headers.map(() => '---').join(' | ')} |`;
  const bodyLines = rows.map((row) => `| ${row.map(escapeMarkdownCell).join(' | ')} |`);
  return [headerLine, sepLine, ...bodyLines].join('\n');
}

function formatItemRowForMarkdown(item, columns) {
  const base = [
    item.code,
    item.title,
    item.status,
    item.assignee_node_id || '',
    item.version,
    item.latest_note || '',
  ];
  for (const col of columns) {
    base.push(item.ext ? item.ext[col.key] : '');
  }
  return base;
}

function formatLedgerMarkdown({ ledger, columns, items }) {
  const activeItems = items.filter((it) => it.archived_at === null);
  const archivedItems = items.filter((it) => it.archived_at !== null);

  const counts = { todo: 0, doing: 0, done: 0, concern: 0, blocked: 0 };
  for (const it of activeItems) {
    if (Object.prototype.hasOwnProperty.call(counts, it.status)) {
      counts[it.status] += 1;
    }
  }

  const lines = [
    `# Ledger: ${escapeMarkdownCell(ledger.name)}`,
    '',
    `- **Ledger ID**: \`${ledger.ledger_id}\``,
    `- **Workflow / Run**: \`${escapeMarkdownCell(ledger.workflow_id)}\` / \`${escapeMarkdownCell(ledger.run_id)}\``,
    `- **Status**: \`${ledger.status}\``,
    `- **Summary**: ${activeItems.length} active (${counts.todo} todo, ${counts.doing} doing, ${counts.done} done, ${counts.concern} concern, ${counts.blocked} blocked)`,
    '',
    '## Items',
    '',
  ];

  const headers = ['Code', 'Title', 'Status', 'Assignee', 'Version', 'Latest Note', ...columns.map((c) => c.label)];

  if (activeItems.length === 0) {
    lines.push('_No active items._');
  } else {
    lines.push(buildMarkdownTable(headers, activeItems.map((it) => formatItemRowForMarkdown(it, columns))));
  }

  if (archivedItems.length > 0) {
    lines.push('', '## Archived Items', '');
    const archHeaders = [...headers, 'Archived At'];
    const archRows = archivedItems.map((it) => [
      ...formatItemRowForMarkdown(it, columns),
      it.archived_at,
    ]);
    lines.push(buildMarkdownTable(archHeaders, archRows));
  }

  lines.push('');
  return lines.join('\n');
}

function escapeCsvField(value) {
  if (value === null || value === undefined) return '';
  let str;
  if (typeof value === 'object') {
    str = JSON.stringify(value);
  } else {
    str = String(value);
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function formatLedgerCsv({ columns, items }) {
  const headers = [
    'code',
    'title',
    'status',
    'assignee_node_id',
    'version',
    'latest_note',
    'refs',
    'archived_at',
    ...columns.map((c) => c.key),
  ];

  const lines = [headers.map(escapeCsvField).join(',')];

  for (const item of items) {
    const row = [
      item.code,
      item.title,
      item.status,
      item.assignee_node_id ?? '',
      item.version,
      item.latest_note ?? '',
      item.refs && Object.keys(item.refs).length > 0 ? item.refs : '',
      item.archived_at ?? '',
      ...columns.map((c) => (item.ext && item.ext[c.key] !== undefined ? item.ext[c.key] : '')),
    ];
    lines.push(row.map(escapeCsvField).join(','));
  }

  return `${lines.join('\n')}\n`;
}

function formatLedger(data, format) {
  const normalized = typeof format === 'string' ? format.toLowerCase() : '';
  if (normalized === 'markdown' || normalized === 'md') {
    return formatLedgerMarkdown(data);
  }
  if (normalized === 'csv') {
    return formatLedgerCsv(data);
  }
  throw new LedgerError(
    ERROR_CODES.INVALID_INPUT,
    `unsupported export format "${format}": expected "markdown" or "csv"`
  );
}

module.exports = {
  escapeMarkdownCell,
  escapeCsvField,
  formatLedgerMarkdown,
  formatLedgerCsv,
  formatLedger,
};

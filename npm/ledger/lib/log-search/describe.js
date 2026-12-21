'use strict';

const { clipText } = require('./clip');
const { LOG_TABLE, domainEvent } = require('./journal');

function asObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

function declaredEventSchemas(document) {
  const root = asObject(document);
  const result = [];
  const visit = (value, seen) => {
    const member = asObject(value);
    if (typeof (member && member.$ref) === 'string' && member.$ref.startsWith('#')) {
      if (seen.has(member.$ref)) return;
      let resolved = document;
      for (const key of member.$ref.slice(2).split('/')) {
        resolved = asObject(resolved) ? asObject(resolved)[key] : undefined;
      }
      if (resolved === undefined) throw new Error(`Missing event schema reference: ${member.$ref}`);
      visit(resolved, new Set([...seen, member.$ref]));
      return;
    }
    const branches = member && (member.anyOf || member.oneOf);
    if (Array.isArray(branches)) {
      for (const branch of branches) visit(branch, seen);
      return;
    }
    const discriminator = asObject(asObject(member && member.properties) && asObject(member.properties).type);
    const names =
      typeof (discriminator && discriminator.const) === 'string'
        ? [discriminator.const]
        : Array.isArray(discriminator && discriminator.enum)
          ? discriminator.enum.filter((v) => typeof v === 'string')
          : [];
    const exported = member
      ? { ...member, ...(root && root.definitions ? { definitions: root.definitions } : {}) }
      : value;
    for (const type of names.length ? names : [null]) result.push({ type, schema: exported });
  };
  visit(document, new Set());
  return result;
}

function describeLog(journal, input, policy, options) {
  const requestedType = input && input.type === '' ? undefined : input && input.type;
  const head = journal.position();
  const types = new Map();
  const entry = (type) => {
    let value = types.get(type);
    if (!value) {
      value = { type, schemas: [], count: 0, fields: Object.create(null), samples: [] };
      types.set(type, value);
    }
    return value;
  };
  const schemaDocs = options && typeof options.schemas === 'function' ? options.schemas() : [];
  for (const doc of schemaDocs || []) {
    for (const value of declaredEventSchemas(doc)) entry(value.type).schemas.push(value.schema);
  }
  const observedThrough = Math.min(head, policy.maxScanEvents);
  const rows = journal.read(0, observedThrough);
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    if (row.position !== index) throw new Error('Invalid journal sequence during discovery');
    const event = domainEvent(row.record);
    const body = asObject(event);
    const value = entry(typeof (body && body.type) === 'string' ? body.type : null);
    value.count++;
    if (requestedType !== value.type) continue;
    for (const [key, field] of Object.entries(body || {})) {
      const kind = field === null ? 'null' : Array.isArray(field) ? 'array' : typeof field;
      if (!value.fields[key]) value.fields[key] = [];
      if (!value.fields[key].includes(kind)) value.fields[key].push(kind);
    }
    if (value.samples.length < policy.maxSamples) {
      const text = JSON.stringify(event);
      value.samples.push({ position: row.position, ...clipText(text, policy.maxRecordChars) });
    }
  }
  const selected = [...types.values()]
    .filter((value) => requestedType === undefined || value.type === requestedType)
    .sort((a, b) => (a.type || '').localeCompare(b.type || ''));
  if (requestedType !== undefined && selected.length === 0) {
    throw new Error('Unknown event type; omit type to list declarations and observed event types');
  }
  const cursor = (input && input.cursor) ?? 0;
  if (cursor > selected.length) throw new Error('Discovery cursor is outside the event type list');
  const limit = Math.min((input && input.limit) ?? policy.maxResults, policy.maxResults);
  const page = selected.slice(cursor, cursor + limit);
  return {
    table: LOG_TABLE,
    position: head,
    declarationsAvailable: Boolean(options && options.schemas),
    observedThrough,
    observedComplete: observedThrough === head,
    types: page.map((value) => ({
      type: value.type,
      declared: value.schemas.length > 0,
      observedCount: value.count,
      schemas:
        requestedType === undefined
          ? []
          : value.schemas.map((schema) => clipText(JSON.stringify(schema), policy.maxRecordChars)),
      fields: value.fields,
      samples: value.samples,
    })),
    totalTypes: selected.length,
    nextCursor: cursor + page.length < selected.length ? cursor + page.length : null,
    limit,
    policy,
  };
}

module.exports = { declaredEventSchemas, describeLog };

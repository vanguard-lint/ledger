'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { LedgerStore, ERROR_CODES } = require('../lib');

const BIN = path.resolve(__dirname, '../bin/ledger.js');

function setupStore() {
  const store = new LedgerStore(':memory:');
  const ledger = store.createLedger({
    workflow_id: 'wf_test',
    run_id: 'run_01',
    grants: [
      { node_id: 'planner', can_add_item: true, update_scope: 'all', can_add_column: true },
      { node_id: 'worker-1', can_add_item: false, update_scope: 'assigned', can_add_column: false },
      { node_id: 'reviewer', can_add_item: false, update_scope: 'none', can_add_column: true },
      { node_id: 'observer', can_add_item: false, update_scope: 'none', can_add_column: false },
    ],
  });
  return { store, ledger };
}

test('1. creates item with PRAGMA foreign_keys = ON', () => {
  const { store, ledger } = setupStore();
  try {
    const fk = store.db.prepare('PRAGMA foreign_keys').get();
    assert.equal(fk.foreign_keys, 1);

    const res = store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'add-1',
      items: [{ title: 'Implement DDL', assignee_node_id: 'worker-1' }],
    });
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0].code, 'ITEM-001');
    assert.equal(res.items[0].status, 'todo');
  } finally {
    store.close();
  }
});

test('2. records both item.* and column.* events under composite FKs', () => {
  const { store, ledger } = setupStore();
  try {
    store.ledgerAddColumn({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'col-1',
      key: 'priority',
      label: 'Priority',
      type: 'enum',
      description: 'Task priority',
      options: ['low', 'high'],
    });

    store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'item-1',
      items: [{ title: 'Check FK', ext: { priority: 'high' } }],
    });

    const data = store.ledgerRead({ ledger_id: ledger.ledger_id, include_events: true });
    assert.equal(data.events.length, 2);
    assert.equal(data.events[0].type, 'column.added');
    assert.ok(data.events[0].column_id);
    assert.equal(data.events[0].item_id, null);
    assert.equal(data.events[1].type, 'item.added');
    assert.ok(data.events[1].item_id);
    assert.equal(data.events[1].column_id, null);
  } finally {
    store.close();
  }
});

test('3. blocks UPDATE, DELETE, and INSERT OR REPLACE on ledger_event', () => {
  const { store, ledger } = setupStore();
  try {
    store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'k1',
      items: [{ title: 'Immutable event' }],
    });

    const ev = store.db.prepare('SELECT * FROM ledger_event LIMIT 1').get();

    assert.throws(
      () => store.db.prepare("UPDATE ledger_event SET note = 'tamper' WHERE event_id = ?").run(ev.event_id),
      /ledger_event is append-only/
    );
    assert.throws(
      () => store.db.prepare('DELETE FROM ledger_event WHERE event_id = ?').run(ev.event_id),
      /ledger_event is append-only/
    );
    assert.throws(
      () =>
        store.db
          .prepare(
            `INSERT OR REPLACE INTO ledger_event
               (event_id, ledger_id, seq, type, item_id, column_id, request_id, payload, note, actor_type, actor_id, attempt, created_at)
             VALUES (?, ?, ?, ?, ?, NULL, ?, '{}', 'replaced', 'node', 'planner', 1, ?)`
          )
          .run(ev.event_id, ev.ledger_id, ev.seq, ev.type, ev.item_id, ev.request_id, ev.created_at),
      /ledger_event is append-only/
    );
    assert.throws(
      () =>
        store.db
          .prepare(
            `INSERT OR REPLACE INTO ledger_event
               (event_id, ledger_id, seq, type, item_id, column_id, request_id, payload, note, actor_type, actor_id, attempt, created_at)
             VALUES ('le_other', ?, ?, ?, ?, NULL, ?, '{}', 'replaced-seq', 'node', 'planner', 1, ?)`
          )
          .run(ev.ledger_id, ev.seq, ev.type, ev.item_id, ev.request_id, ev.created_at),
      /ledger_event is append-only/
    );
  } finally {
    store.close();
  }
});

test('4. rejects event missing request_id or referencing request from another ledger', () => {
  const { store, ledger } = setupStore();
  try {
    const ledger2 = store.createLedger({
      workflow_id: 'wf_test',
      run_id: 'run_02',
      grants: [{ node_id: 'planner', can_add_item: true, update_scope: 'all', can_add_column: true }],
    });

    const { items } = store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'k1',
      items: [{ title: 'Item A' }],
    });
    store.ledgerAddItems({
      ledger_id: ledger2.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'k2',
      items: [{ title: 'Item B' }],
    });

    const req2 = store.db
      .prepare('SELECT request_id FROM ledger_request WHERE ledger_id = ?')
      .get(ledger2.ledger_id);

    assert.throws(
      () =>
        store.db
          .prepare(
            `INSERT INTO ledger_event
               (event_id, ledger_id, seq, type, item_id, column_id, request_id, payload, note, actor_type, actor_id, attempt, created_at)
             VALUES ('le_null_req', ?, 99, 'item.updated', ?, NULL, NULL, '{}', NULL, 'node', 'planner', 1, '2026-01-01T00:00:00Z')`
          )
          .run(ledger.ledger_id, items[0].item_id),
      /NOT NULL constraint failed/
    );

    assert.throws(
      () =>
        store.db
          .prepare(
            `INSERT INTO ledger_event
               (event_id, ledger_id, seq, type, item_id, column_id, request_id, payload, note, actor_type, actor_id, attempt, created_at)
             VALUES ('le_cross_req', ?, 100, 'item.updated', ?, NULL, ?, '{}', NULL, 'node', 'planner', 1, '2026-01-01T00:00:00Z')`
          )
          .run(ledger.ledger_id, items[0].item_id, req2.request_id),
      /FOREIGN KEY constraint failed/
    );
  } finally {
    store.close();
  }
});

test('5. batch-adds 3 items in 1 request (3 events, shared request_id) and idempotent retry adds 0 events', () => {
  const { store, ledger } = setupStore();
  try {
    const req = {
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'batch-3',
      items: [{ title: 'One' }, { title: 'Two' }, { title: 'Three' }],
    };

    const first = store.ledgerAddItems(req);
    assert.equal(first.items.length, 3);

    const retry = store.ledgerAddItems(req);
    assert.deepEqual(retry, first);

    const events = store.db
      .prepare('SELECT * FROM ledger_event WHERE ledger_id = ? ORDER BY seq ASC')
      .all(ledger.ledger_id);
    assert.equal(events.length, 3);
    assert.equal(new Set(events.map((e) => e.request_id)).size, 1);

    // Same key + attempt with different payload -> request_conflict
    assert.throws(
      () =>
        store.ledgerAddItems({
          ...req,
          items: [{ title: 'Different' }],
        }),
      (err) => err.code === ERROR_CODES.REQUEST_CONFLICT
    );
  } finally {
    store.close();
  }
});

test('6. allows re-running same idempotency_key with incremented attempt', () => {
  const { store, ledger } = setupStore();
  try {
    const first = store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'step-x',
      attempt: 1,
      items: [{ title: 'Attempt 1' }],
    });
    const second = store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'step-x',
      attempt: 2,
      items: [{ title: 'Attempt 2' }],
    });
    assert.notEqual(first.items[0].item_id, second.items[0].item_id);
    assert.equal(second.items[0].code, 'ITEM-002');
  } finally {
    store.close();
  }
});

test('7. rejects reserved column key, malformed key, and enum missing options (server & DDL)', () => {
  const { store, ledger } = setupStore();
  try {
    assert.throws(
      () =>
        store.ledgerAddColumn({
          ledger_id: ledger.ledger_id,
          actor: { type: 'node', id: 'planner' },
          idempotency_key: 'c1',
          key: 'status',
          label: 'Status',
          type: 'text',
          description: 'Reserved',
        }),
      (err) => err.code === ERROR_CODES.INVALID_INPUT
    );

    assert.throws(
      () =>
        store.ledgerAddColumn({
          ledger_id: ledger.ledger_id,
          actor: { type: 'node', id: 'planner' },
          idempotency_key: 'c2',
          key: 'Bad Key!',
          label: 'Bad',
          type: 'text',
          description: 'Malformed',
        }),
      (err) => err.code === ERROR_CODES.INVALID_INPUT
    );

    assert.throws(
      () =>
        store.ledgerAddColumn({
          ledger_id: ledger.ledger_id,
          actor: { type: 'node', id: 'planner' },
          idempotency_key: 'c3',
          key: 'severity',
          label: 'Severity',
          type: 'enum',
          description: 'Missing options',
        }),
      (err) => err.code === ERROR_CODES.INVALID_INPUT
    );

    // Direct SQL DDL checks
    assert.throws(
      () =>
        store.db
          .prepare(
            `INSERT INTO ledger_column (column_id, ledger_id, key, label, type, description, options, position, created_by_type, created_by_id, created_at)
             VALUES ('lc_bad1', ?, 'status', 'Status', 'text', '', NULL, 1, 'system', 'sys', '2026-01-01T00:00:00Z')`
          )
          .run(ledger.ledger_id),
      /CHECK constraint failed/
    );
    assert.throws(
      () =>
        store.db
          .prepare(
            `INSERT INTO ledger_column (column_id, ledger_id, key, label, type, description, options, position, created_by_type, created_by_id, created_at)
             VALUES ('lc_bad2', ?, 'Bad Key!', 'Bad', 'text', '', NULL, 2, 'system', 'sys', '2026-01-01T00:00:00Z')`
          )
          .run(ledger.ledger_id),
      /CHECK constraint failed/
    );
    assert.throws(
      () =>
        store.db
          .prepare(
            `INSERT INTO ledger_column (column_id, ledger_id, key, label, type, description, options, position, created_by_type, created_by_id, created_at)
             VALUES ('lc_bad3', ?, 'sev', 'Sev', 'enum', '', NULL, 3, 'system', 'sys', '2026-01-01T00:00:00Z')`
          )
          .run(ledger.ledger_id),
      /CHECK constraint failed/
    );
  } finally {
    store.close();
  }
});

test('8. rejects required_for_done combined with write_policy owner', () => {
  const { store, ledger } = setupStore();
  try {
    assert.throws(
      () =>
        store.ledgerAddColumn({
          ledger_id: ledger.ledger_id,
          actor: { type: 'node', id: 'reviewer' },
          idempotency_key: 'col-owner-req',
          key: 'verdict',
          label: 'Verdict',
          type: 'text',
          description: 'Review verdict',
          write_policy: 'owner',
          required_for_done: true,
        }),
      (err) => err.code === ERROR_CODES.INVALID_COLUMN_POLICY
    );
  } finally {
    store.close();
  }
});

test('9. blocks INSERT OR REPLACE (by request_id or natural key), UPDATE, and DELETE on ledger_request', () => {
  const { store, ledger } = setupStore();
  try {
    store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'req-imm',
      items: [{ title: 'Request immutability' }],
    });
    const req = store.db.prepare('SELECT * FROM ledger_request LIMIT 1').get();

    assert.throws(
      () =>
        store.db
          .prepare("UPDATE ledger_request SET response = '{}' WHERE request_id = ?")
          .run(req.request_id),
      /ledger_request is immutable/
    );
    assert.throws(
      () =>
        store.db
          .prepare(
            `INSERT OR REPLACE INTO ledger_request
               (request_id, ledger_id, actor_type, actor_id, idempotency_key, attempt, request_hash, response, created_at)
             VALUES (?, ?, 'node', 'planner', 'different-key', 1, 'hash', '{}', ?)`
          )
          .run(req.request_id, req.ledger_id, req.created_at),
      /ledger_request is immutable/
    );
    assert.throws(
      () =>
        store.db
          .prepare(
            `INSERT OR REPLACE INTO ledger_request
               (request_id, ledger_id, actor_type, actor_id, idempotency_key, attempt, request_hash, response, created_at)
             VALUES ('lr_new', ?, ?, ?, ?, ?, 'hash', '{}', ?)`
          )
          .run(req.ledger_id, req.actor_type, req.actor_id, req.idempotency_key, req.attempt, req.created_at),
      /ledger_request is immutable/
    );
    assert.throws(
      () => store.db.prepare('DELETE FROM ledger_request WHERE request_id = ?').run(req.request_id),
      /ledger_request is immutable/
    );
  } finally {
    store.close();
  }
});

test('10. closed ledger rejects new writes but replays stored response for existing idempotency key', () => {
  const { store, ledger } = setupStore();
  try {
    const addArgs = {
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'before-close',
      items: [{ title: 'Created before close' }],
    };
    const first = store.ledgerAddItems(addArgs);
    store.closeLedger(ledger.ledger_id);

    // Retry existing key succeeds and returns stored response
    const retry = store.ledgerAddItems(addArgs);
    assert.deepEqual(retry, first);

    // New write fails with ledger_closed
    assert.throws(
      () =>
        store.ledgerAddItems({
          ledger_id: ledger.ledger_id,
          actor: { type: 'node', id: 'planner' },
          idempotency_key: 'after-close',
          items: [{ title: 'Should fail' }],
        }),
      (err) => err.code === ERROR_CODES.LEDGER_CLOSED
    );
  } finally {
    store.close();
  }
});

test('11. rejects mismatched expected_version with version_conflict; allows note-only without expected_version', () => {
  const { store, ledger } = setupStore();
  try {
    const { items } = store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'add-v',
      items: [{ title: 'Versioned', assignee_node_id: 'worker-1', refs: { file: 'a.js', line: 10 } }],
    });
    const itemId = items[0].item_id;

    // Wrong expected_version fails
    assert.throws(
      () =>
        store.ledgerUpdateItem({
          ledger_id: ledger.ledger_id,
          actor: { type: 'node', id: 'worker-1' },
          idempotency_key: 'bad-ver',
          item_id: itemId,
          expected_version: 99,
          set: { status: 'doing' },
        }),
      (err) => err.code === ERROR_CODES.VERSION_CONFLICT
    );

    // Note-only succeeds without expected_version and does not mutate refs
    const noted = store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'worker-1' },
      idempotency_key: 'note-only',
      item_id: itemId,
      note: 'Investigating root cause',
      run_context: { job_id: 'job_999', node: 'worker-1' },
    });
    assert.equal(noted.item.version, 2);
    assert.equal(noted.item.latest_note, 'Investigating root cause');
    assert.deepEqual(noted.item.refs, { file: 'a.js', line: 10 });
  } finally {
    store.close();
  }
});

test('12. rejects transitions into concern or blocked without a non-empty note', () => {
  const { store, ledger } = setupStore();
  try {
    const { items } = store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'add-s',
      items: [{ title: 'Status check', assignee_node_id: 'worker-1' }],
    });
    const itemId = items[0].item_id;

    // todo -> blocked without note fails
    assert.throws(
      () =>
        store.ledgerUpdateItem({
          ledger_id: ledger.ledger_id,
          actor: { type: 'node', id: 'worker-1' },
          idempotency_key: 'blk-no-note',
          item_id: itemId,
          expected_version: 1,
          set: { status: 'blocked' },
        }),
      (err) => err.code === ERROR_CODES.NOTE_REQUIRED
    );

    // todo -> doing succeeds
    store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'worker-1' },
      idempotency_key: 'to-doing',
      item_id: itemId,
      expected_version: 1,
      set: { status: 'doing' },
    });

    // doing -> concern without note fails
    assert.throws(
      () =>
        store.ledgerUpdateItem({
          ledger_id: ledger.ledger_id,
          actor: { type: 'node', id: 'worker-1' },
          idempotency_key: 'concern-no-note',
          item_id: itemId,
          expected_version: 2,
          set: { status: 'concern' },
        }),
      (err) => err.code === ERROR_CODES.NOTE_REQUIRED
    );

    // doing -> concern with note succeeds
    const res = store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'worker-1' },
      idempotency_key: 'concern-ok',
      item_id: itemId,
      expected_version: 2,
      set: { status: 'concern' },
      note: 'Flaky integration test observed',
    });
    assert.equal(res.item.status, 'concern');
  } finally {
    store.close();
  }
});

test('13. rejects archive:true combined with set; rejects updates on archived item; allows archive:false restore', () => {
  const { store, ledger } = setupStore();
  try {
    const { items } = store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'add-arch',
      items: [{ title: 'Archivable', assignee_node_id: 'worker-1' }],
    });
    const itemId = items[0].item_id;

    // archive:true with set rejected
    assert.throws(
      () =>
        store.ledgerUpdateItem({
          ledger_id: ledger.ledger_id,
          actor: { type: 'node', id: 'planner' },
          idempotency_key: 'arch-with-set',
          item_id: itemId,
          expected_version: 1,
          archive: true,
          set: { status: 'doing' },
        }),
      (err) => err.code === ERROR_CODES.INVALID_INPUT
    );

    // archive:true succeeds
    const archived = store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'arch-ok',
      item_id: itemId,
      expected_version: 1,
      archive: true,
      note: 'Duplicate task',
    });
    assert.ok(archived.item.archived_at);

    // Default read excludes archived; include_archived returns it
    assert.equal(store.ledgerRead({ ledger_id: ledger.ledger_id }).items.length, 0);
    assert.equal(
      store.ledgerRead({ ledger_id: ledger.ledger_id, include_archived: true }).items.length,
      1
    );

    // Updating archived item fails with item_archived
    assert.throws(
      () =>
        store.ledgerUpdateItem({
          ledger_id: ledger.ledger_id,
          actor: { type: 'node', id: 'planner' },
          idempotency_key: 'edit-archived',
          item_id: itemId,
          note: 'Should fail',
        }),
      (err) => err.code === ERROR_CODES.ITEM_ARCHIVED
    );

    // archive:false restores
    const restored = store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'unarch-ok',
      item_id: itemId,
      expected_version: 2,
      archive: false,
    });
    assert.equal(restored.item.archived_at, null);
    assert.equal(store.ledgerRead({ ledger_id: ledger.ledger_id }).items.length, 1);
  } finally {
    store.close();
  }
});

test('14. deterministic replay of ledger_event equals ledger_item across full lifecycle', () => {
  const { store, ledger } = setupStore();
  try {
    store.ledgerAddColumn({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'c-pr',
      key: 'pr_url',
      label: 'PR URL',
      type: 'url',
      description: 'Pull request link',
      required_for_done: true,
    });
    store.ledgerAddColumn({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'reviewer' },
      idempotency_key: 'c-rev',
      key: 'review_verdict',
      label: 'Review Verdict',
      type: 'enum',
      description: 'Reviewer sign-off',
      options: ['approve', 'changes_requested'],
      write_policy: 'owner',
    });

    const { items } = store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'add-r',
      items: [{ title: 'Ship v1', assignee_node_id: 'worker-1' }],
      run_context: { job_id: 'j1', node: 'planner' },
    });
    const itemId = items[0].item_id;

    store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'worker-1' },
      idempotency_key: 'u1',
      item_id: itemId,
      expected_version: 1,
      set: { status: 'doing', refs: { file: 'lib/store.js', line: 42 } },
      run_context: { job_id: 'j2', node: 'worker-1' },
    });

    // Missing required_for_done column blocks done
    assert.throws(
      () =>
        store.ledgerUpdateItem({
          ledger_id: ledger.ledger_id,
          actor: { type: 'node', id: 'worker-1' },
          idempotency_key: 'u-fail-done',
          item_id: itemId,
          expected_version: 2,
          set: { status: 'done' },
        }),
      (err) => err.code === ERROR_CODES.MISSING_REQUIRED_COLUMN
    );

    // Owner-only column rejects non-owner worker
    assert.throws(
      () =>
        store.ledgerUpdateItem({
          ledger_id: ledger.ledger_id,
          actor: { type: 'node', id: 'worker-1' },
          idempotency_key: 'u-fail-owner',
          item_id: itemId,
          expected_version: 2,
          set: { ext: { review_verdict: 'approve' } },
        }),
      (err) => err.code === ERROR_CODES.PERMISSION_DENIED
    );

    // Reviewer writes owner-only column
    store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'reviewer' },
      idempotency_key: 'u-rev',
      item_id: itemId,
      expected_version: 2,
      set: { ext: { review_verdict: 'approve' } },
      note: 'LGTM',
    });

    // Worker completes item with required pr_url
    store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'worker-1' },
      idempotency_key: 'u-done',
      item_id: itemId,
      expected_version: 3,
      set: { status: 'done', ext: { pr_url: 'https://example.com/pr/1' } },
    });

    // Archive and unarchive
    store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'u-arch',
      item_id: itemId,
      expected_version: 4,
      archive: true,
      note: 'Archiving temporarily',
    });
    store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'u-unarch',
      item_id: itemId,
      expected_version: 5,
      archive: false,
    });

    const report = store.replayLedger(ledger.ledger_id);
    assert.equal(report.ok, true, JSON.stringify(report.mismatches));
    assert.equal(report.item_count, 1);
    assert.equal(report.mismatches.length, 0);
  } finally {
    store.close();
  }
});

test('15. CLI end-to-end workflow (init, create, grant, add-column, add-items, update-item, read, replay)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-cli-'));
  const dbPath = path.join(tmpDir, 'ledger.db');
  const run = (args) =>
    JSON.parse(execFileSync(process.execPath, [BIN, ...args], { windowsHide: true, encoding: 'utf8' }));

  try {
    const initRes = run(['init', '--db', dbPath]);
    assert.equal(initRes.ok, true);

    const created = run(['create', '--db', dbPath, '--workflow', 'wf_cli', '--run', 'r1']);
    assert.ok(created.ledger_id.startsWith('lg_'));

    run([
      'grant',
      '--db', dbPath,
      '--ledger', created.ledger_id,
      '--node', 'planner',
      '--can-add-item',
      '--update-scope', 'all',
      '--can-add-column',
    ]);

    const added = run([
      'add-items',
      '--db', dbPath,
      '--ledger', created.ledger_id,
      '--actor', 'node:planner',
      '--key', 'k1',
      '--json', JSON.stringify([{ title: 'CLI item' }]),
    ]);
    assert.equal(added.items.length, 1);

    const updated = run([
      'update-item',
      '--db', dbPath,
      '--ledger', created.ledger_id,
      '--actor', 'node:planner',
      '--key', 'k2',
      '--item', added.items[0].item_id,
      '--json', JSON.stringify({ expected_version: 1, set: { status: 'doing' } }),
    ]);
    assert.equal(updated.item.status, 'doing');

    const replay = run(['replay', '--db', dbPath, '--ledger', created.ledger_id]);
    assert.equal(replay.ok, true);

    const mdPath = path.join(tmpDir, 'out.md');
    const csvPath = path.join(tmpDir, 'out.csv');
    const mdRes = run(['export', '--db', dbPath, '--ledger', created.ledger_id, '--format', 'markdown', '--out', mdPath]);
    assert.equal(mdRes.ok, true);
    assert.ok(fs.readFileSync(mdPath, 'utf8').includes('| ITEM-001 | CLI item | doing |'));

    const csvRes = run(['export', '--db', dbPath, '--ledger', created.ledger_id, '--format', 'csv', '--out', csvPath]);
    assert.equal(csvRes.ok, true);
    assert.ok(fs.readFileSync(csvPath, 'utf8').includes('ITEM-001,CLI item,doing,'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('16. exportLedger renders escaped Markdown and RFC 4180 CSV with custom columns and archived items', () => {
  const { store, ledger } = setupStore();
  try {
    store.ledgerAddColumn({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'exp-col',
      key: 'tags',
      label: 'Tags',
      type: 'multi_enum',
      description: 'Labels',
      options: ['db', 'cli'],
    });

    const { items } = store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'exp-items',
      items: [
        {
          title: 'Fix | pipe & <tag>, "quoted"',
          assignee_node_id: 'worker-1',
          ext: { tags: ['db', 'cli'] },
          note: 'Line 1\nLine 2',
        },
        { title: 'Old task' },
      ],
    });

    store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'exp-arch',
      item_id: items[1].item_id,
      expected_version: 1,
      archive: true,
    });

    const md = store.exportLedger({
      ledger_id: ledger.ledger_id,
      format: 'markdown',
      include_archived: true,
    });
    assert.ok(md.includes('# Ledger: main'));
    assert.ok(md.includes('| Code | Title | Status | Assignee | Version | Latest Note | Tags |'));
    assert.ok(md.includes('Fix \\| pipe &amp; &lt;tag&gt;, "quoted"'));
    assert.ok(md.includes('Line 1 Line 2'));
    assert.ok(md.includes('db, cli'));
    assert.ok(md.includes('## Archived Items'));
    assert.ok(md.includes('Old task'));

    const csv = store.exportLedger({
      ledger_id: ledger.ledger_id,
      format: 'csv',
      include_archived: false,
    });
    const lines = csv.trim().split('\n');
    assert.equal(lines[0], 'code,title,status,assignee_node_id,version,latest_note,refs,archived_at,tags');
    assert.ok(csv.includes('"Fix | pipe & <tag>, ""quoted"""'));
    assert.ok(csv.includes('"Line 1\nLine 2"'));
    assert.ok(csv.includes('"[""db"",""cli""]"'));
    assert.ok(!csv.includes('Old task'));

    assert.throws(
      () => store.exportLedger({ ledger_id: ledger.ledger_id, format: 'xml' }),
      (err) => err.code === ERROR_CODES.INVALID_INPUT
    );
  } finally {
    store.close();
  }
});

test('17. orchestrator room: first caller claims infinite leader seat, subsequent get TTL worker seats, leader/host release works', () => {
  const store = new LedgerStore(':memory:');
  try {
    const ledger = store.createLedger({
      workflow_id: 'wf_orch',
      run_id: 'r1',
      room_mode: 'orchestrator',
      max_seats: 2,
      max_ttl_sec: 600,
    });

    const first = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'agent-a' });
    assert.equal(first.seat.role, 'leader');
    assert.equal(first.seat.expires_at, null);
    assert.ok(first.seat_secret.startsWith('lsec_'));

    // Plaintext secret is never stored in SQLite
    const rawSeat = store.db
      .prepare('SELECT secret_hash FROM ledger_seat WHERE seat_id = ?')
      .get(first.seat.seat_id);
    assert.notEqual(rawSeat.secret_hash, first.seat_secret);
    assert.equal(rawSeat.secret_hash.length, 64);

    // Second caller automatically gets worker seat with TTL
    const second = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'agent-b', ttl_sec: 120 });
    assert.equal(second.seat.role, 'worker');
    assert.equal(second.seat.ttl_sec, 120);
    assert.ok(second.seat.expires_at);

    // Explicit leader request while leader active fails
    assert.throws(
      () => store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'agent-c', prefer_role: 'leader' }),
      (err) => err.code === ERROR_CODES.SEAT_ALREADY_TAKEN
    );

    // Worker cannot release another seat
    assert.throws(
      () =>
        store.releaseSeat({
          ledger_id: ledger.ledger_id,
          seat_secret: second.seat_secret,
          target_node_id: 'agent-a',
        }),
      (err) => err.code === ERROR_CODES.PERMISSION_DENIED
    );

    // Leader releases worker seat
    const releasedWorker = store.releaseSeat({
      ledger_id: ledger.ledger_id,
      seat_secret: first.seat_secret,
      target_node_id: 'agent-b',
    });
    assert.equal(releasedWorker.seat.released_by, 'leader:agent-a');

    // Host override can release leader seat (crash escape hatch)
    const releasedLeader = store.releaseSeat({
      ledger_id: ledger.ledger_id,
      target_node_id: 'agent-a',
      force_actor: { type: 'user', id: 'admin' },
    });
    assert.equal(releasedLeader.seat.released_by, 'user:admin');
    assert.equal(store.listSeats(ledger.ledger_id).length, 0);
  } finally {
    store.close();
  }
});

test('18. team room: equal peer seats, rejects leader role, enforces max_seats', () => {
  const store = new LedgerStore(':memory:');
  try {
    const ledger = store.createLedger({
      workflow_id: 'wf_team',
      run_id: 'r1',
      room_mode: 'team',
      max_seats: 2,
    });

    assert.throws(
      () => store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'p1', prefer_role: 'leader' }),
      (err) => err.code === ERROR_CODES.SEAT_ROLE_UNAVAILABLE
    );

    const p1 = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'p1', ttl_sec: 180 });
    const p2 = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'p2', ttl_sec: 180 });
    assert.equal(p1.seat.role, 'worker');
    assert.equal(p2.seat.role, 'worker');

    // Room full on 3rd peer
    assert.throws(
      () => store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'p3', ttl_sec: 180 }),
      (err) => err.code === ERROR_CODES.ROOM_FULL
    );

    // Both peers can add items in team mode
    const added = store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      seat_secret: p1.seat_secret,
      idempotency_key: 'peer-add',
      items: [{ title: 'Team task' }],
    });
    assert.equal(added.items[0].created_by_id, 'p1');
  } finally {
    store.close();
  }
});

test('19. seat-managed ledger enforces seat_secret and blocks actor spoofing', () => {
  const store = new LedgerStore(':memory:');
  try {
    const ledger = store.createLedger({ workflow_id: 'wf_sec', run_id: 'r1' });
    const leader = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'boss' });
    const worker = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'w1', ttl_sec: 120 });

    // Missing secret fails
    assert.throws(
      () =>
        store.ledgerAddItems({
          ledger_id: ledger.ledger_id,
          actor: { type: 'node', id: 'boss' },
          idempotency_key: 'no-sec',
          items: [{ title: 'Blocked' }],
        }),
      (err) => err.code === ERROR_CODES.INVALID_SEAT_SECRET
    );

    // Worker spoofing leader actor with worker secret fails
    assert.throws(
      () =>
        store.ledgerAddItems({
          ledger_id: ledger.ledger_id,
          actor: { type: 'node', id: 'boss' },
          seat_secret: worker.seat_secret,
          idempotency_key: 'spoof',
          items: [{ title: 'Spoofed' }],
        }),
      (err) => err.code === ERROR_CODES.PERMISSION_DENIED
    );

    // Leader succeeds with secret alone (actor derived automatically)
    const ok = store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      seat_secret: leader.seat_secret,
      idempotency_key: 'boss-add',
      items: [{ title: 'Authorized' }],
    });
    assert.equal(ok.items[0].created_by_id, 'boss');
  } finally {
    store.close();
  }
});

test('20. worker TTL expiration frees seat and invalidates secret; renew extends lease', () => {
  let fakeNow = Date.parse('2026-12-18T12:00:00.000Z');
  const store = new LedgerStore(':memory:', { now: () => fakeNow });
  try {
    const ledger = store.createLedger({
      workflow_id: 'wf_ttl',
      run_id: 'r1',
      room_mode: 'team',
      max_seats: 1,
      max_ttl_sec: 300,
    });

    // Out-of-bounds TTL rejected
    assert.throws(
      () => store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'w1', ttl_sec: 9999 }),
      (err) => err.code === ERROR_CODES.INVALID_TTL
    );

    const w1 = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'w1', ttl_sec: 60 });

    // Advance 30s and renew for 120s
    fakeNow += 30 * 1000;
    const renewed = store.renewSeat({
      ledger_id: ledger.ledger_id,
      seat_secret: w1.seat_secret,
      ttl_sec: 120,
    });
    assert.equal(renewed.seat.ttl_sec, 120);

    // Advance 121s -> seat expires
    fakeNow += 121 * 1000;
    assert.throws(
      () =>
        store.ledgerAddItems({
          ledger_id: ledger.ledger_id,
          seat_secret: w1.seat_secret,
          idempotency_key: 'after-exp',
          items: [{ title: 'Expired write' }],
        }),
      (err) => err.code === ERROR_CODES.SEAT_EXPIRED
    );

    // Newcomer can now take the freed seat
    const w2 = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'w2', ttl_sec: 60 });
    assert.equal(w2.seat.node_id, 'w2');
  } finally {
    store.close();
  }
});

test('21. atomic self-claim race between 2 workers + CLI seat commands', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-seat-cli-'));
  const dbPath = path.join(tmpDir, 'ledger.db');
  const run = (args, env = {}) =>
    JSON.parse(
      execFileSync(process.execPath, [BIN, ...args], {
        windowsHide: true, encoding: 'utf8',
        env: { ...process.env, ...env },
      })
    );

  try {
    const created = run([
      'create', '--db', dbPath, '--workflow', 'wf_race', '--run', 'r1', '--room-mode', 'orchestrator',
    ]);
    const leader = run(['join', '--db', dbPath, '--ledger', created.ledger_id, '--node', 'leader-1']);
    const w1 = run(['join', '--db', dbPath, '--ledger', created.ledger_id, '--node', 'w1', '--ttl', '120']);
    const w2 = run(['join', '--db', dbPath, '--ledger', created.ledger_id, '--node', 'w2', '--ttl', '120']);

    assert.equal(leader.seat.role, 'leader');
    assert.equal(w1.seat.role, 'worker');
    assert.equal(w2.seat.role, 'worker');

    // Leader adds unassigned item using LEDGER_SECRET env
    const added = run(
      [
        'add-items', '--db', dbPath, '--ledger', created.ledger_id, '--key', 'k-add',
        '--json', JSON.stringify([{ title: 'Unassigned task' }]),
      ],
      { LEDGER_SECRET: leader.seat_secret }
    );
    const itemId = added.items[0].item_id;

    // Worker 1 atomically self-claims and sets status=doing (even though can_add_item=0)
    const claimed = run(
      [
        'update-item', '--db', dbPath, '--ledger', created.ledger_id, '--key', 'k-claim-1',
        '--item', itemId,
        '--json', JSON.stringify({ expected_version: 1, set: { assignee_node_id: 'w1', status: 'doing' } }),
      ],
      { LEDGER_SECRET: w1.seat_secret }
    );
    assert.equal(claimed.item.assignee_node_id, 'w1');
    assert.equal(claimed.item.status, 'doing');
    assert.equal(claimed.item.version, 2);

    // Worker 2 racing with version 1 fails with version_conflict; even with version 2 fails with permission_denied
    const store = new LedgerStore(dbPath);
    try {
      assert.throws(
        () =>
          store.ledgerUpdateItem({
            ledger_id: created.ledger_id,
            seat_secret: w2.seat_secret,
            idempotency_key: 'k-claim-2a',
            item_id: itemId,
            expected_version: 1,
            set: { assignee_node_id: 'w2', status: 'doing' },
          }),
        (err) => err.code === ERROR_CODES.VERSION_CONFLICT
      );
      assert.throws(
        () =>
          store.ledgerUpdateItem({
            ledger_id: created.ledger_id,
            seat_secret: w2.seat_secret,
            idempotency_key: 'k-claim-2b',
            item_id: itemId,
            expected_version: 2,
            set: { status: 'done' },
          }),
        (err) => err.code === ERROR_CODES.PERMISSION_DENIED
      );
    } finally {
      store.close();
    }

    // List seats never leaks secret_hash
    const seatList = run(['seats', '--db', dbPath, '--ledger', created.ledger_id]);
    assert.equal(seatList.seats.length, 3);
    assert.equal(seatList.seats[0].secret_hash, undefined);

    // Renew & release via CLI
    run(['renew', '--db', dbPath, '--ledger', created.ledger_id, '--ttl', '240'], {
      LEDGER_SECRET: w1.seat_secret,
    });
    run(['release', '--db', dbPath, '--ledger', created.ledger_id, '--target', 'w2'], {
      LEDGER_SECRET: leader.seat_secret,
    });
    const afterRelease = run(['seats', '--db', dbPath, '--ledger', created.ledger_id]);
    assert.equal(afterRelease.seats.length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('22. blocked_by dependency gate prevents claiming or starting until dependency is done, and replays cleanly', () => {
  const store = new LedgerStore(':memory:');
  try {
    const ledger = store.createLedger({ workflow_id: 'wf_dep', run_id: 'r1', room_mode: 'team' });
    const p1 = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'p1', ttl_sec: 120 });
    const p2 = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'p2', ttl_sec: 120 });

    const added = store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      seat_secret: p1.seat_secret,
      idempotency_key: 'dep-add',
      items: [
        { title: 'Step 1: Define API schema' },
        { title: 'Step 2: Implement client', blocked_by: ['ITEM-001'] },
      ],
    });
    const item1 = added.items[0];
    const item2 = added.items[1];
    assert.deepEqual(item2.blocked_by, ['ITEM-001']);

    // p2 cannot self-claim item2 while ITEM-001 is still todo
    assert.throws(
      () =>
        store.ledgerUpdateItem({
          ledger_id: ledger.ledger_id,
          seat_secret: p2.seat_secret,
          idempotency_key: 'claim-blocked',
          item_id: item2.item_id,
          expected_version: 1,
          set: { assignee_node_id: 'p2', status: 'doing' },
        }),
      (err) => err.code === ERROR_CODES.ITEM_BLOCKED_BY_DEPENDENCY && err.details.unresolved.includes('ITEM-001')
    );

    // p1 completes ITEM-001
    store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      seat_secret: p1.seat_secret,
      idempotency_key: 'p1-start',
      item_id: item1.item_id,
      expected_version: 1,
      set: { assignee_node_id: 'p1', status: 'doing' },
    });
    store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      seat_secret: p1.seat_secret,
      idempotency_key: 'p1-done',
      item_id: item1.item_id,
      expected_version: 2,
      set: { status: 'done' },
    });

    // Now p2 can atomically self-claim and start ITEM-002
    const claimed = store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      seat_secret: p2.seat_secret,
      idempotency_key: 'p2-claim-ok',
      item_id: item2.item_id,
      expected_version: 1,
      set: { assignee_node_id: 'p2', status: 'doing' },
    });
    assert.equal(claimed.item.status, 'doing');
    assert.equal(claimed.item.assignee_node_id, 'p2');

    const replay = store.replayLedger(ledger.ledger_id);
    assert.equal(replay.ok, true, JSON.stringify(replay.mismatches));
  } finally {
    store.close();
  }
});

test('23. ledger_message is append-only, gates broadcast, supports per-node ack and piggyback unread_messages', () => {
  const store = new LedgerStore(':memory:');
  try {
    const ledger = store.createLedger({ workflow_id: 'wf_msg', run_id: 'r1', room_mode: 'orchestrator' });
    const leader = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'lead' });
    const w1 = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'w1', ttl_sec: 120 });
    const w2 = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'w2', ttl_sec: 120 });

    // Worker cannot broadcast in orchestrator mode
    assert.throws(
      () =>
        store.sendMessage({
          ledger_id: ledger.ledger_id,
          seat_secret: w1.seat_secret,
          to_node_id: '*',
          kind: 'info',
          body: 'Unauthorized broadcast',
        }),
      (err) => err.code === ERROR_CODES.PERMISSION_DENIED
    );

    // Leader broadcasts to room
    const bcast = store.sendMessage({
      ledger_id: ledger.ledger_id,
      seat_secret: leader.seat_secret,
      to_node_id: '*',
      kind: 'decision',
      body: 'Use REST v2 contract',
    });

    // Worker 1 sends conflict message directly to Worker 2
    const dm = store.sendMessage({
      ledger_id: ledger.ledger_id,
      seat_secret: w1.seat_secret,
      to_node_id: 'w2',
      kind: 'conflict',
      body: 'Both editing store.js',
      correlation_id: bcast.message.message_id,
    });

    // Immutability triggers on ledger_message
    assert.throws(
      () =>
        store.db
          .prepare("UPDATE ledger_message SET body = 'tamper' WHERE message_id = ?")
          .run(dm.message.message_id),
      /ledger_message is append-only/
    );
    assert.throws(
      () =>
        store.db
          .prepare('DELETE FROM ledger_message WHERE message_id = ?')
          .run(dm.message.message_id),
      /ledger_message is append-only/
    );

    // Worker 2 gets piggyback unread_messages = 2 on renewSeat
    const renewed = store.renewSeat({
      ledger_id: ledger.ledger_id,
      seat_secret: w2.seat_secret,
      ttl_sec: 180,
    });
    assert.equal(renewed.unread_messages, 2);

    // Read inbox & ack per-node (w2 acks broadcast; w1 still sees it unread!)
    const w2Inbox = store.readInbox({ ledger_id: ledger.ledger_id, seat_secret: w2.seat_secret });
    assert.equal(w2Inbox.messages.length, 2);

    const ackRes = store.ackMessages({
      ledger_id: ledger.ledger_id,
      seat_secret: w2.seat_secret,
      message_ids: [bcast.message.message_id, dm.message.message_id],
    });
    assert.equal(ackRes.acked, 2);
    assert.equal(ackRes.unread_messages, 0);

    const w1Inbox = store.readInbox({ ledger_id: ledger.ledger_id, seat_secret: w1.seat_secret });
    assert.equal(w1Inbox.messages.length, 1);
    assert.equal(w1Inbox.messages[0].message_id, bcast.message.message_id);
  } finally {
    store.close();
  }
});

test('24. CLI ledger watch --once wakes up and exits 0 as soon as a new message arrives', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-watch-'));
  const dbPath = path.join(tmpDir, 'ledger.db');
  const run = (args, env = {}) =>
    JSON.parse(
      execFileSync(process.execPath, [BIN, ...args], {
        windowsHide: true, encoding: 'utf8',
        env: { ...process.env, ...env },
      })
    );

  try {
    const created = run(['create', '--db', dbPath, '--workflow', 'wf_w', '--run', 'r1', '--room-mode', 'team']);
    const p1 = run(['join', '--db', dbPath, '--ledger', created.ledger_id, '--node', 'p1', '--ttl', '120']);
    const p2 = run(['join', '--db', dbPath, '--ledger', created.ledger_id, '--node', 'p2', '--ttl', '120']);

    const watchPromise = new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [BIN, 'watch', '--db', dbPath, '--ledger', created.ledger_id, '--since-seq', '0', '--once', '--interval', '100', '--timeout', '10'],
        { windowsHide: true, env: { ...process.env, LEDGER_SECRET: p2.seat_secret } }
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d.toString(); });
      child.stderr.on('data', (d) => { stderr += d.toString(); });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });

    // Send message from p1 after 150ms
    await new Promise((r) => setTimeout(r, 150));
    run(
      [
        'send', '--db', dbPath, '--ledger', created.ledger_id,
        '--to', 'p2', '--kind', 'question', '--body', 'Ready to integrate?',
      ],
      { LEDGER_SECRET: p1.seat_secret }
    );

    const { code, stdout } = await watchPromise;
    assert.equal(code, 0);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.timed_out, false);
    assert.equal(parsed.messages.length, 1);
    assert.equal(parsed.messages[0].body, 'Ready to integrate?');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('25. sendMessage rejects unknown recipients (e.g. file names) with unknown_recipient and known_nodes', () => {
  const store = new LedgerStore(':memory:');
  try {
    const ledger = store.createLedger({ workflow_id: 'wf_rcpt', run_id: 'r1', room_mode: 'team' });
    const p1 = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'peer-a', ttl_sec: 120 });
    store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'peer-b', ttl_sec: 120 });

    assert.throws(
      () =>
        store.sendMessage({
          ledger_id: ledger.ledger_id,
          seat_secret: p1.seat_secret,
          to_node_id: 'SPEC.md',
          kind: 'decision',
          body: 'Should bounce',
        }),
      (err) =>
        err.code === ERROR_CODES.UNKNOWN_RECIPIENT &&
        Array.isArray(err.details.known_nodes) &&
        err.details.known_nodes.includes('peer-b')
    );

    const ok = store.sendMessage({
      ledger_id: ledger.ledger_id,
      seat_secret: p1.seat_secret,
      to_node_id: 'peer-b',
      kind: 'decision',
      body: 'Valid recipient',
    });
    assert.equal(ok.message.to_node_id, 'peer-b');
  } finally {
    store.close();
  }
});

test('26. expired worker seat persists ttl_expired and rejects updateItem, sendMessage, and readInbox', () => {
  let fakeNow = Date.parse('2026-12-18T05:00:00.000Z');
  const store = new LedgerStore(':memory:', { now: () => fakeNow });
  try {
    const ledger = store.createLedger({ workflow_id: 'wf_exp', run_id: 'r1', room_mode: 'orchestrator' });
    const leader = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'lead' });
    const w1 = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'w1', ttl_sec: 1800 });

    const { items } = store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      seat_secret: leader.seat_secret,
      idempotency_key: 'add-exp',
      items: [{ title: 'Task', assignee_node_id: 'w1' }],
    });

    // Advance past TTL (1801s)
    fakeNow += 1801 * 1000;

    assert.throws(
      () =>
        store.ledgerUpdateItem({
          ledger_id: ledger.ledger_id,
          seat_secret: w1.seat_secret,
          idempotency_key: 'upd-exp',
          item_id: items[0].item_id,
          expected_version: 1,
          set: { status: 'doing' },
        }),
      (err) => err.code === ERROR_CODES.SEAT_EXPIRED
    );

    // Expiration persisted even though write rolled back
    const seatRow = store.db
      .prepare('SELECT released_at, released_by FROM ledger_seat WHERE seat_id = ?')
      .get(w1.seat.seat_id);
    assert.equal(seatRow.released_by, 'ttl_expired');
    assert.ok(seatRow.released_at);

    assert.throws(
      () =>
        store.sendMessage({
          ledger_id: ledger.ledger_id,
          seat_secret: w1.seat_secret,
          to_node_id: 'lead',
          kind: 'info',
          body: 'Should fail after TTL',
        }),
      (err) => err.code === ERROR_CODES.SEAT_EXPIRED
    );

    assert.throws(
      () =>
        store.readInbox({
          ledger_id: ledger.ledger_id,
          seat_secret: w1.seat_secret,
        }),
      (err) => err.code === ERROR_CODES.SEAT_EXPIRED
    );
  } finally {
    store.close();
  }
});

test('27. required_for_done rejects empty/whitespace strings and empty multi_enum arrays', () => {
  const { store, ledger } = setupStore();
  try {
    store.ledgerAddColumn({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'c-dod',
      key: 'dod_evidence',
      label: 'DoD Evidence',
      type: 'text',
      description: 'Verification output',
      required_for_done: true,
    });
    store.ledgerAddColumn({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'c-checks',
      key: 'checks',
      label: 'Checks',
      type: 'multi_enum',
      description: 'Passed checks',
      options: ['unit', 'lint'],
      required_for_done: true,
    });

    const { items } = store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'planner' },
      idempotency_key: 'add-dod',
      items: [{ title: 'Feature', assignee_node_id: 'worker-1' }],
    });
    const itemId = items[0].item_id;

    store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'worker-1' },
      idempotency_key: 'start-dod',
      item_id: itemId,
      expected_version: 1,
      set: { status: 'doing' },
    });

    // Whitespace-only dod_evidence rejected
    assert.throws(
      () =>
        store.ledgerUpdateItem({
          ledger_id: ledger.ledger_id,
          actor: { type: 'node', id: 'worker-1' },
          idempotency_key: 'done-blank',
          item_id: itemId,
          expected_version: 2,
          set: { status: 'done', ext: { dod_evidence: '   ', checks: ['unit'] } },
        }),
      (err) => err.code === ERROR_CODES.MISSING_REQUIRED_COLUMN
    );

    // Empty multi_enum array rejected
    assert.throws(
      () =>
        store.ledgerUpdateItem({
          ledger_id: ledger.ledger_id,
          actor: { type: 'node', id: 'worker-1' },
          idempotency_key: 'done-empty-arr',
          item_id: itemId,
          expected_version: 2,
          set: { status: 'done', ext: { dod_evidence: '23 passed', checks: [] } },
        }),
      (err) => err.code === ERROR_CODES.MISSING_REQUIRED_COLUMN
    );

    // Non-empty values succeed
    const ok = store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      actor: { type: 'node', id: 'worker-1' },
      idempotency_key: 'done-valid',
      item_id: itemId,
      expected_version: 2,
      set: { status: 'done', ext: { dod_evidence: '23 passed', checks: ['unit'] } },
    });
    assert.equal(ok.item.status, 'done');
  } finally {
    store.close();
  }
});

test('28. createLedger pre-seeds required_for_done columns in team mode before any peer joins', () => {
  const store = new LedgerStore(':memory:');
  try {
    const ledger = store.createLedger({
      workflow_id: 'wf_preseed',
      run_id: 'r1',
      room_mode: 'team',
      columns: [
        {
          key: 'dod_evidence',
          label: 'DoD Evidence',
          type: 'text',
          description: 'Test command and result',
          required_for_done: true,
        },
      ],
    });

    const p1 = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'peer-a', ttl_sec: 120 });
    const { items } = store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      seat_secret: p1.seat_secret,
      idempotency_key: 'add-1',
      items: [{ title: 'Implement refund', assignee_node_id: 'peer-a' }],
    });

    store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      seat_secret: p1.seat_secret,
      idempotency_key: 'u-doing',
      item_id: items[0].item_id,
      expected_version: 1,
      set: { status: 'doing' },
    });

    // Peer cannot mark done without pre-seeded dod_evidence
    assert.throws(
      () =>
        store.ledgerUpdateItem({
          ledger_id: ledger.ledger_id,
          seat_secret: p1.seat_secret,
          idempotency_key: 'u-done-fail',
          item_id: items[0].item_id,
          expected_version: 2,
          set: { status: 'done' },
        }),
      (err) => err.code === ERROR_CODES.MISSING_REQUIRED_COLUMN
    );

    // Succeeds once dod_evidence is provided
    const done = store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      seat_secret: p1.seat_secret,
      idempotency_key: 'u-done-ok',
      item_id: items[0].item_id,
      expected_version: 2,
      set: { status: 'done', ext: { dod_evidence: 'pytest 23 passed' } },
    });
    assert.equal(done.item.status, 'done');
    assert.equal(store.replayLedger(ledger.ledger_id).ok, true);
  } finally {
    store.close();
  }
});

test('29. closeLedger enforces leader-only in orchestrator mode and all-done gate for team peers', () => {
  const store = new LedgerStore(':memory:');
  try {
    // Orchestrator mode: worker cannot close; leader can
    const orch = store.createLedger({ workflow_id: 'wf_c1', run_id: 'r1', room_mode: 'orchestrator' });
    const lead = store.joinSeat({ ledger_id: orch.ledger_id, node_id: 'lead' });
    const w1 = store.joinSeat({ ledger_id: orch.ledger_id, node_id: 'w1', ttl_sec: 120 });

    assert.throws(
      () => store.closeLedger(orch.ledger_id, { seat_secret: w1.seat_secret }),
      (err) => err.code === ERROR_CODES.PERMISSION_DENIED
    );
    const closedOrch = store.closeLedger(orch.ledger_id, { seat_secret: lead.seat_secret });
    assert.equal(closedOrch.status, 'closed');

    // Team mode: peer cannot close while unfinished; can close once all active items are done
    const team = store.createLedger({ workflow_id: 'wf_c2', run_id: 'r2', room_mode: 'team' });
    const p1 = store.joinSeat({ ledger_id: team.ledger_id, node_id: 'peer-a', ttl_sec: 120 });

    assert.throws(
      () => store.closeLedger(team.ledger_id, { seat_secret: p1.seat_secret }),
      (err) => err.code === ERROR_CODES.LEDGER_NOT_READY_TO_CLOSE
    );

    const { items } = store.ledgerAddItems({
      ledger_id: team.ledger_id,
      seat_secret: p1.seat_secret,
      idempotency_key: 't-add',
      items: [{ title: 'Ship feature', assignee_node_id: 'peer-a' }],
    });

    assert.throws(
      () => store.closeLedger(team.ledger_id, { seat_secret: p1.seat_secret }),
      (err) =>
        err.code === ERROR_CODES.LEDGER_NOT_READY_TO_CLOSE &&
        err.details.unfinished.includes('ITEM-001')
    );

    store.ledgerUpdateItem({
      ledger_id: team.ledger_id,
      seat_secret: p1.seat_secret,
      idempotency_key: 't-doing',
      item_id: items[0].item_id,
      expected_version: 1,
      set: { status: 'doing' },
    });
    store.ledgerUpdateItem({
      ledger_id: team.ledger_id,
      seat_secret: p1.seat_secret,
      idempotency_key: 't-done',
      item_id: items[0].item_id,
      expected_version: 2,
      set: { status: 'done' },
    });

    const closedTeam = store.closeLedger(team.ledger_id, { seat_secret: p1.seat_secret });
    assert.equal(closedTeam.status, 'closed');
  } finally {
    store.close();
  }
});

test('30. council room enforces separation of powers across planner, auditor, steward, and worker', () => {
  const store = new LedgerStore(':memory:');
  try {
    const ledger = store.createLedger({
      workflow_id: 'wf_council',
      run_id: 'r1',
      room_mode: 'council',
      role_limits: { planner: 1, auditor: 1, steward: 1, worker: 2 },
    });

    // Leader role unavailable in council mode
    assert.throws(
      () => store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'x', prefer_role: 'leader' }),
      (err) => err.code === ERROR_CODES.SEAT_ROLE_UNAVAILABLE
    );

    const planner = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'plan-1', prefer_role: 'planner' });
    const auditor = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'audit-1', prefer_role: 'auditor' });
    const steward = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'stew-1', prefer_role: 'steward' });
    const w1 = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'w-1', prefer_role: 'worker', ttl_sec: 120 });

    // Second planner blocked by role_limits.planner = 1
    assert.throws(
      () => store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'plan-2', prefer_role: 'planner' }),
      (err) => err.code === ERROR_CODES.ROOM_FULL
    );

    // Auditor cannot add items
    assert.throws(
      () =>
        store.ledgerAddItems({
          ledger_id: ledger.ledger_id,
          seat_secret: auditor.seat_secret,
          idempotency_key: 'aud-add',
          items: [{ title: 'Illegal' }],
        }),
      (err) => err.code === ERROR_CODES.PERMISSION_DENIED
    );

    // Steward cannot add items or release auditor
    assert.throws(
      () =>
        store.ledgerAddItems({
          ledger_id: ledger.ledger_id,
          seat_secret: steward.seat_secret,
          idempotency_key: 'stew-add',
          items: [{ title: 'Illegal' }],
        }),
      (err) => err.code === ERROR_CODES.PERMISSION_DENIED
    );
    assert.throws(
      () =>
        store.releaseSeat({
          ledger_id: ledger.ledger_id,
          seat_secret: steward.seat_secret,
          target_node_id: 'audit-1',
        }),
      (err) => err.code === ERROR_CODES.PERMISSION_DENIED
    );

    // Auditor declares owner-only verdict column; planner cannot write it
    store.ledgerAddColumn({
      ledger_id: ledger.ledger_id,
      seat_secret: auditor.seat_secret,
      idempotency_key: 'col-verdict',
      key: 'spec_verdict',
      label: 'Spec Verdict',
      type: 'enum',
      description: 'SPEC compliance check',
      options: ['pass', 'fail'],
      write_policy: 'owner',
    });

    // Planner adds item
    const { items } = store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      seat_secret: planner.seat_secret,
      idempotency_key: 'p-add',
      items: [{ title: 'Implement refund' }],
    });
    const itemId = items[0].item_id;

    // Planner cannot write auditor's owner column
    assert.throws(
      () =>
        store.ledgerUpdateItem({
          ledger_id: ledger.ledger_id,
          seat_secret: planner.seat_secret,
          idempotency_key: 'p-tamper-aud',
          item_id: itemId,
          expected_version: 1,
          set: { ext: { spec_verdict: 'pass' } },
        }),
      (err) => err.code === ERROR_CODES.PERMISSION_DENIED
    );

    // Worker self-claims and completes item
    store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      seat_secret: w1.seat_secret,
      idempotency_key: 'w1-claim',
      item_id: itemId,
      expected_version: 1,
      set: { assignee_node_id: 'w-1', status: 'doing' },
    });
    store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      seat_secret: w1.seat_secret,
      idempotency_key: 'w1-done',
      item_id: itemId,
      expected_version: 2,
      set: { status: 'done' },
    });

    // Auditor detects SPEC drift: writes spec_verdict='fail' and reopens done -> doing
    const reopened = store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      seat_secret: auditor.seat_secret,
      idempotency_key: 'aud-reopen',
      item_id: itemId,
      expected_version: 3,
      set: { status: 'doing', ext: { spec_verdict: 'fail' } },
      note: 'Signature diverges from SPEC.md',
    });
    assert.equal(reopened.item.status, 'doing');
    assert.equal(reopened.item.ext.spec_verdict, 'fail');

    // Steward releases stalled worker and resets item to unassigned todo
    const rel = store.releaseSeat({
      ledger_id: ledger.ledger_id,
      seat_secret: steward.seat_secret,
      target_node_id: 'w-1',
    });
    assert.equal(rel.seat.released_by, 'steward:stew-1');

    const reset = store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      seat_secret: steward.seat_secret,
      idempotency_key: 'stew-reset',
      item_id: itemId,
      expected_version: 4,
      set: { assignee_node_id: null, status: 'todo' },
    });
    assert.equal(reset.item.assignee_node_id, null);
    assert.equal(reset.item.status, 'todo');
    assert.equal(store.replayLedger(ledger.ledger_id).ok, true);
  } finally {
    store.close();
  }
});

test('31. council close_vote enforces quorum, veto blocking, and append-only vote triggers', () => {
  const store = new LedgerStore(':memory:');
  try {
    const ledger = store.createLedger({
      workflow_id: 'wf_vote',
      run_id: 'r1',
      room_mode: 'council',
      close_quorum: ['planner', 'auditor'],
    });
    const planner = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'plan-1', prefer_role: 'planner' });
    const auditor = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'audit-1', prefer_role: 'auditor' });
    const steward = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'stew-1', prefer_role: 'steward' });
    const w1 = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'w-1', prefer_role: 'worker', ttl_sec: 120 });

    const { items } = store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      seat_secret: planner.seat_secret,
      idempotency_key: 'v-add',
      items: [{ title: 'Feature', assignee_node_id: 'w-1' }],
    });
    store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      seat_secret: w1.seat_secret,
      idempotency_key: 'v-doing',
      item_id: items[0].item_id,
      expected_version: 1,
      set: { status: 'doing' },
    });
    store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      seat_secret: w1.seat_secret,
      idempotency_key: 'v-done',
      item_id: items[0].item_id,
      expected_version: 2,
      set: { status: 'done' },
    });

    // Worker cannot vote
    assert.throws(
      () => store.closeVote({ ledger_id: ledger.ledger_id, seat_secret: w1.seat_secret, vote: 'approve' }),
      (err) => err.code === ERROR_CODES.PERMISSION_DENIED
    );

    // Planner approves alone -> close still fails with close_quorum_not_met
    store.closeVote({ ledger_id: ledger.ledger_id, seat_secret: planner.seat_secret, vote: 'approve' });
    assert.throws(
      () => store.closeLedger(ledger.ledger_id, { seat_secret: planner.seat_secret }),
      (err) => err.code === ERROR_CODES.CLOSE_QUORUM_NOT_MET && err.details.missing_roles.includes('auditor')
    );

    // Auditor vetoes -> veto requires reason, and blocks close with close_vetoed
    assert.throws(
      () => store.closeVote({ ledger_id: ledger.ledger_id, seat_secret: auditor.seat_secret, vote: 'veto' }),
      (err) => err.code === ERROR_CODES.NOTE_REQUIRED
    );
    const vetoRes = store.closeVote({
      ledger_id: ledger.ledger_id,
      seat_secret: auditor.seat_secret,
      vote: 'veto',
      reason: 'Missing edge case test',
    });
    assert.equal(vetoRes.quorum.satisfied, false);

    assert.throws(
      () => store.closeLedger(ledger.ledger_id, { seat_secret: steward.seat_secret }),
      (err) => err.code === ERROR_CODES.CLOSE_VETOED
    );

    // ledger_close_vote is append-only
    assert.throws(
      () =>
        store.db
          .prepare("UPDATE ledger_close_vote SET vote = 'approve' WHERE vote_id = ?")
          .run(vetoRes.vote.vote_id),
      /ledger_close_vote is append-only/
    );

    // Auditor approves after fix -> quorum satisfied -> steward closes
    const approveRes = store.closeVote({
      ledger_id: ledger.ledger_id,
      seat_secret: auditor.seat_secret,
      vote: 'approve',
      reason: 'Edge case verified',
    });
    assert.equal(approveRes.quorum.satisfied, true);

    const closed = store.closeLedger(ledger.ledger_id, { seat_secret: steward.seat_secret });
    assert.equal(closed.status, 'closed');
  } finally {
    store.close();
  }
});

test('32. CLI end-to-end council workflow (create, join roles, close-vote, close)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-council-cli-'));
  const dbPath = path.join(tmpDir, 'ledger.db');
  const run = (args, env = {}) =>
    JSON.parse(
      execFileSync(process.execPath, [BIN, ...args], {
        windowsHide: true, encoding: 'utf8',
        env: { ...process.env, ...env },
      })
    );

  try {
    const created = run([
      'create', '--db', dbPath, '--workflow', 'wf_c', '--run', 'r1',
      '--room-mode', 'council',
      '--columns-json', JSON.stringify([{ key: 'dod_evidence', label: 'DoD', type: 'text', description: 'Evidence', required_for_done: true }]),
    ]);
    const planner = run(['join', '--db', dbPath, '--ledger', created.ledger_id, '--node', 'p1', '--role', 'planner']);
    const auditor = run(['join', '--db', dbPath, '--ledger', created.ledger_id, '--node', 'a1', '--role', 'auditor']);
    const worker = run(['join', '--db', dbPath, '--ledger', created.ledger_id, '--node', 'w1', '--role', 'worker', '--ttl', '120']);

    const added = run(
      ['add-items', '--db', dbPath, '--ledger', created.ledger_id, '--key', 'k1', '--json', JSON.stringify([{ title: 'Ship council' }])],
      { LEDGER_SECRET: planner.seat_secret }
    );
    const itemId = added.items[0].item_id;

    run(
      ['update-item', '--db', dbPath, '--ledger', created.ledger_id, '--key', 'k2', '--item', itemId, '--json', JSON.stringify({ expected_version: 1, set: { assignee_node_id: 'w1', status: 'doing' } })],
      { LEDGER_SECRET: worker.seat_secret }
    );
    run(
      ['update-item', '--db', dbPath, '--ledger', created.ledger_id, '--key', 'k3', '--item', itemId, '--json', JSON.stringify({ expected_version: 2, set: { status: 'done', ext: { dod_evidence: '32 passed' } } })],
      { LEDGER_SECRET: worker.seat_secret }
    );

    run(['close-vote', '--db', dbPath, '--ledger', created.ledger_id, '--vote', 'approve'], { LEDGER_SECRET: planner.seat_secret });
    const v2 = run(['close-vote', '--db', dbPath, '--ledger', created.ledger_id, '--vote', 'approve'], { LEDGER_SECRET: auditor.seat_secret });
    assert.equal(v2.quorum.satisfied, true);

    const closed = run(['close', '--db', dbPath, '--ledger', created.ledger_id], { LEDGER_SECRET: auditor.seat_secret });
    assert.equal(closed.status, 'closed');

    const replay = run(['replay', '--db', dbPath, '--ledger', created.ledger_id]);
    assert.equal(replay.ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('33. council custom capability roles (architect, security, coder) enforce caps and custom quorum', () => {
  const store = new LedgerStore(':memory:');
  try {
    const ledger = store.createLedger({
      workflow_id: 'wf_custom_roles',
      run_id: 'r1',
      room_mode: 'council',
      role_limits: {
        architect: { max: 1, ttl: 'infinite', caps: ['add_item', 'add_column', 'broadcast', 'close_vote'] },
        security: { max: 1, ttl: 'infinite', caps: ['owner_column', 'reopen', 'note_any', 'broadcast', 'close_vote'] },
        coder: { max: 3, ttl: 'bounded', caps: ['self_claim', 'update_assigned'] },
      },
      close_quorum: ['architect', 'security'],
    });

    const arch = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'arch-1', prefer_role: 'architect' });
    const sec = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'sec-1', prefer_role: 'security' });
    const coder = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'dev-1', prefer_role: 'coder', ttl_sec: 120 });

    assert.equal(arch.seat.role, 'architect');
    assert.equal(arch.seat.expires_at, null);
    assert.equal(coder.seat.role, 'coder');
    assert.ok(coder.seat.expires_at);

    // security has owner_column only -> cannot declare write_policy='row'
    assert.throws(
      () =>
        store.ledgerAddColumn({
          ledger_id: ledger.ledger_id,
          seat_secret: sec.seat_secret,
          idempotency_key: 'sec-row-col',
          key: 'notes_row',
          label: 'Notes',
          type: 'text',
          description: 'Row col',
          write_policy: 'row',
        }),
      (err) => err.code === ERROR_CODES.PERMISSION_DENIED
    );

    // security can declare write_policy='owner'
    store.ledgerAddColumn({
      ledger_id: ledger.ledger_id,
      seat_secret: sec.seat_secret,
      idempotency_key: 'sec-owner-col',
      key: 'sec_signoff',
      label: 'Security Signoff',
      type: 'enum',
      description: 'Security audit verdict',
      options: ['pass', 'fail'],
      write_policy: 'owner',
    });

    const { items } = store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      seat_secret: arch.seat_secret,
      idempotency_key: 'arch-add',
      items: [{ title: 'Auth middleware' }],
    });
    const itemId = items[0].item_id;

    store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      seat_secret: coder.seat_secret,
      idempotency_key: 'dev-claim',
      item_id: itemId,
      expected_version: 1,
      set: { assignee_node_id: 'dev-1', status: 'doing' },
    });
    store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      seat_secret: coder.seat_secret,
      idempotency_key: 'dev-done',
      item_id: itemId,
      expected_version: 2,
      set: { status: 'done' },
    });

    // security stamps owner column and approves; architect approves -> closes
    store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      seat_secret: sec.seat_secret,
      idempotency_key: 'sec-pass',
      item_id: itemId,
      expected_version: 3,
      set: { ext: { sec_signoff: 'pass' } },
    });
    store.closeVote({ ledger_id: ledger.ledger_id, seat_secret: arch.seat_secret, vote: 'approve' });
    const v2 = store.closeVote({ ledger_id: ledger.ledger_id, seat_secret: sec.seat_secret, vote: 'approve' });
    assert.equal(v2.quorum.satisfied, true);

    const closed = store.closeLedger(ledger.ledger_id, { seat_secret: arch.seat_secret });
    assert.equal(closed.status, 'closed');
  } finally {
    store.close();
  }
});

test('34. CLI --version / -v and 6-group help output', () => {
  const pkg = require('../package.json');
  const binPath = path.join(__dirname, '..', 'bin', 'ledger.js');

  const v1 = execFileSync(process.execPath, [binPath, '--version'], { windowsHide: true, encoding: 'utf8' });
  assert.equal(v1.trim(), pkg.version);

  const v2 = execFileSync(process.execPath, [binPath, '-v'], { windowsHide: true, encoding: 'utf8' });
  assert.equal(v2.trim(), pkg.version);

  const help = execFileSync(process.execPath, [binPath, '--help'], { windowsHide: true, encoding: 'utf8' });
  for (const grp of ['room', 'seat', 'item', 'col', 'msg', 'watch']) {
    assert.ok(help.includes(`  ${grp}`), `help should list group "${grp}"`);
  }

  const roomHelp = execFileSync(process.execPath, [binPath, 'room', '--help'], { windowsHide: true, encoding: 'utf8' });
  assert.ok(roomHelp.includes('room create'));
  assert.ok(roomHelp.includes('room vote'));
});

test('35. CLI 6-group end-to-end flow with --file UTF-8 payload and usage hint on missing --json', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-6grp-'));
  const dbPath = path.join(tmpDir, 'ledger.db');
  const binPath = path.join(__dirname, '..', 'bin', 'ledger.js');
  const run = (args) =>
    JSON.parse(execFileSync(process.execPath, [binPath, ...args, '--db', dbPath], { windowsHide: true, encoding: 'utf8' }));

  try {
    assert.equal(run(['room', 'init']).ok, true);
    const created = run([
      'room', 'create',
      '--workflow', 'wf_6grp',
      '--run', 'r1',
      '--room-mode', 'council',
      '--columns-json',
      JSON.stringify([
        { key: 'dod_evidence', label: 'DoD', type: 'text', description: 'Proof', required_for_done: true },
      ]),
    ]);
    const lid = created.ledger_id;

    const planner = run(['seat', 'join', '--ledger', lid, '--node', 'planner-1', '--role', 'planner']);
    const auditor = run(['seat', 'join', '--ledger', lid, '--node', 'auditor-1', '--role', 'auditor']);
    const worker = run(['seat', 'join', '--ledger', lid, '--node', 'worker-1', '--role', 'worker', '--ttl', '120']);
    assert.equal(run(['seat', 'list', '--ledger', lid]).seats.length, 3);

    // Missing --json prints usage hint
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [binPath, 'item', 'add', '--db', dbPath, '--ledger', lid, '--secret', planner.seat_secret, '--key', 'bad1'],
          { windowsHide: true, encoding: 'utf8', stdio: 'pipe' }
        ),
      (err) => err.stderr && err.stderr.includes('ledger item add')
    );

    // Auditor declares owner column via `col add`
    run([
      'col', 'add',
      '--ledger', lid,
      '--secret', auditor.seat_secret,
      '--key', 'col-1',
      '--json',
      JSON.stringify({ key: 'verdict', label: 'Verdict', type: 'text', description: 'Audit', write_policy: 'owner' }),
    ]);

    // Planner adds item with Vietnamese diacritics via --file
    const payloadFile = path.join(tmpDir, 'items.json');
    fs.writeFileSync(
      payloadFile,
      JSON.stringify([{ code: 'DOC-1', title: 'Kiểm định tài liệu tiếng Việt có dấu', assignee_node_id: 'worker-1' }]),
      'utf8'
    );
    const added = run([
      'item', 'add',
      '--ledger', lid,
      '--secret', planner.seat_secret,
      '--key', 'add-1',
      '--file', payloadFile,
    ]);
    const itemId = added.items[0].item_id;
    assert.equal(added.items[0].title, 'Kiểm định tài liệu tiếng Việt có dấu');

    // Worker updates via `item update` and sends via `msg send`
    run([
      'item', 'update',
      '--ledger', lid,
      '--secret', worker.seat_secret,
      '--key', 'u-1',
      '--item', itemId,
      '--json',
      JSON.stringify({ expected_version: 1, set: { status: 'doing' } }),
    ]);
    run([
      'item', 'update',
      '--ledger', lid,
      '--secret', worker.seat_secret,
      '--key', 'u-2',
      '--item', itemId,
      '--json',
      JSON.stringify({ expected_version: 2, set: { status: 'done', ext: { dod_evidence: 'Tất cả 100% đạt' } } }),
    ]);

    const sent = run([
      'msg', 'send',
      '--ledger', lid,
      '--secret', worker.seat_secret,
      '--to', 'auditor-1',
      '--kind', 'decision',
      '--body', 'Sẵn sàng kiểm duyệt',
    ]);
    const inbox = run(['msg', 'inbox', '--ledger', lid, '--secret', auditor.seat_secret, '--since-seq', '0']);
    assert.equal(inbox.messages.length, 1);
    run(['msg', 'ack', '--ledger', lid, '--secret', auditor.seat_secret, '--ids', sent.message.message_id]);

    // Quorum vote + close + replay via `room`
    run(['room', 'vote', '--ledger', lid, '--secret', planner.seat_secret, '--vote', 'approve']);
    run(['room', 'vote', '--ledger', lid, '--secret', auditor.seat_secret, '--vote', 'approve']);
    const closed = run(['room', 'close', '--ledger', lid, '--secret', planner.seat_secret]);
    assert.equal(closed.status, 'closed');
    assert.equal(run(['room', 'replay', '--ledger', lid]).ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('36. CLI watch --until-items-done wakes on items_done and on ledger_closed', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-watch-items-'));
  const dbPath = path.join(tmpDir, 'ledger.db');
  const binPath = path.join(__dirname, '..', 'bin', 'ledger.js');
  const run = (args) =>
    JSON.parse(execFileSync(process.execPath, [binPath, ...args, '--db', dbPath], { windowsHide: true, encoding: 'utf8' }));

  try {
    const created = run(['room', 'create', '--workflow', 'wf_w', '--run', 'r1', '--room-mode', 'team']);
    const lid = created.ledger_id;
    const peer = run(['seat', 'join', '--ledger', lid, '--node', 'peer-1', '--ttl', '120']);
    const added = run([
      'item', 'add',
      '--ledger', lid,
      '--secret', peer.seat_secret,
      '--key', 'a1',
      '--json',
      JSON.stringify([{ code: 'W1', title: 'Task 1', assignee_node_id: 'peer-1' }]),
    ]);
    const itemId = added.items[0].item_id;

    // Not done yet -> times out quickly
    const timedOut = run([
      'watch',
      '--ledger', lid,
      '--until-items-done', 'W1',
      '--once',
      '--interval', '100',
      '--timeout', '0.2',
    ]);
    assert.equal(timedOut.timed_out, true);
    assert.equal(timedOut.reason, 'timeout');

    // Mark W1 done -> wakes immediately with reason=items_done
    run([
      'item', 'update',
      '--ledger', lid,
      '--secret', peer.seat_secret,
      '--key', 'u1',
      '--item', itemId,
      '--json',
      JSON.stringify({ expected_version: 1, set: { status: 'doing' } }),
    ]);
    run([
      'item', 'update',
      '--ledger', lid,
      '--secret', peer.seat_secret,
      '--key', 'u2',
      '--item', itemId,
      '--json',
      JSON.stringify({ expected_version: 2, set: { status: 'done' } }),
    ]);

    const woke = run([
      'watch',
      '--ledger', lid,
      '--until-items-done', '*',
      '--once',
      '--timeout', '2',
    ]);
    assert.equal(woke.timed_out, false);
    assert.equal(woke.reason, 'items_done');
    assert.equal(woke.items_summary.length, 1);
    assert.equal(woke.items_summary[0].code, 'W1');

    // Close ledger -> watch wakes immediately with reason=ledger_closed
    run(['room', 'close', '--ledger', lid, '--secret', peer.seat_secret]);
    const closedWake = run([
      'watch',
      '--ledger', lid,
      '--until-closed',
      '--once',
      '--timeout', '2',
    ]);
    assert.equal(closedWake.timed_out, false);
    assert.equal(closedWake.reason, 'ledger_closed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('37. CLI ledger skill prints bundled SKILL.md & principles offline and installs to .agents/skills and .claude/skills', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-skill-cli-'));
  const binPath = path.join(__dirname, '..', 'bin', 'ledger.js');
  try {
    // --help advertises `ledger skill` for AI agents
    const help = execFileSync(process.execPath, [binPath, '--help'], { windowsHide: true, encoding: 'utf8', cwd: tmpDir });
    assert.ok(help.includes('For AI agents:'));
    assert.ok(help.includes('ledger skill'));

    // `ledger skill` prints SKILL.md without creating .ledger/ledger.db
    const skillOut = execFileSync(process.execPath, [binPath, 'skill'], { windowsHide: true, encoding: 'utf8', cwd: tmpDir });
    assert.ok(skillOut.includes('name: ledger'));
    assert.equal(fs.existsSync(path.join(tmpDir, '.ledger')), false);

    // `ledger skill --principles` prints adversarial-evolution.md
    const prinOut = execFileSync(process.execPath, [binPath, 'skill', '--principles'], { windowsHide: true, encoding: 'utf8', cwd: tmpDir });
    assert.ok(prinOut.includes('Principles of Adversarial Self-Evolution'));

    // Create .claude dir so --agents auto mirrors into both .agents and .claude
    fs.mkdirSync(path.join(tmpDir, '.claude'), { recursive: true });
    const installed = JSON.parse(
      execFileSync(process.execPath, [binPath, 'skill', 'install'], { windowsHide: true, encoding: 'utf8', cwd: tmpDir })
    );
    assert.equal(installed.ok, true);
    assert.equal(installed.installed_dirs.length, 2);
    assert.equal(fs.existsSync(path.join(tmpDir, '.agents', 'skills', 'ledger', 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(tmpDir, '.agents', 'skills', 'ledger', 'references', 'adversarial-evolution.md')), true);
    assert.equal(fs.existsSync(path.join(tmpDir, '.claude', 'skills', 'ledger', 'SKILL.md')), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('38. skill update verifies SHA-256 fail-closed and follows migratedTo pointer', async () => {
  const { installSkill, updateSkill, sha256Hex } = require('../lib/skill');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-skill-upd-'));
  try {
    await installSkill({ cwd: tmpDir, agents: 'agents', source: 'bundled' });

    const newSkill = '---\nname: ledger\ndescription: Updated remote skill\n---\n# Updated\n';
    const newPrin = '# Updated Principles\n';
    const goodIndexUrl = 'https://new-host.example/.well-known/agent-skills/index.json';
    const oldIndexUrl = 'https://old-host.example/.well-known/agent-skills/index.json';

    const routes = {
      [oldIndexUrl]: JSON.stringify({
        schema: 'agent-skills-discovery/0.2.0',
        migratedTo: goodIndexUrl,
        skills: [],
      }),
      [goodIndexUrl]: JSON.stringify({
        schema: 'agent-skills-discovery/0.2.0',
        migratedTo: null,
        skills: [
          {
            name: 'ledger',
            url: 'https://new-host.example/SKILL.md',
            digest: `sha256:${sha256Hex(newSkill)}`,
            references: [
              {
                path: 'references/adversarial-evolution.md',
                url: 'https://new-host.example/adversarial-evolution.md',
                digest: `sha256:${sha256Hex(newPrin)}`,
              },
            ],
          },
        ],
      }),
      'https://new-host.example/SKILL.md': newSkill,
      'https://new-host.example/adversarial-evolution.md': newPrin,
      'https://bad-host.example/index.json': JSON.stringify({
        skills: [
          {
            name: 'ledger',
            url: 'https://new-host.example/SKILL.md',
            digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
          },
        ],
      }),
    };

    const mockFetch = async (url) => {
      if (!Object.prototype.hasOwnProperty.call(routes, url)) {
        return { ok: false, status: 404, text: async () => 'not found' };
      }
      return { ok: true, status: 200, text: async () => routes[url] };
    };

    // Tampered digest must fail closed
    await assert.rejects(
      () => updateSkill({ cwd: tmpDir, agents: 'agents', indexUrl: 'https://bad-host.example/index.json', fetchImpl: mockFetch }),
      (err) => err.code === ERROR_CODES.INVALID_INPUT && /digest mismatch/i.test(err.message)
    );

    // Follow migratedTo and update cleanly
    const res1 = await updateSkill({ cwd: tmpDir, agents: 'agents', indexUrl: oldIndexUrl, fetchImpl: mockFetch });
    assert.equal(res1.updated, true);
    assert.equal(res1.migrated, true);
    assert.equal(res1.index_url, goodIndexUrl);
    assert.equal(
      fs.readFileSync(path.join(tmpDir, '.agents', 'skills', 'ledger', 'SKILL.md'), 'utf8'),
      newSkill
    );

    // Second update uses persisted migrated source_index and reports up_to_date
    const res2 = await updateSkill({ cwd: tmpDir, agents: 'agents', fetchImpl: mockFetch });
    assert.equal(res2.updated, false);
    assert.equal(res2.reason, 'up_to_date');
    assert.equal(res2.index_url, goodIndexUrl);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('39. skill check uses ETag 304, 24h TTL throttling, CI/env opt-out, and detects bundled/remote drift', async () => {
  const { installSkill, checkSkillUpdate, CHECK_TTL_MS, sha256Hex } = require('../lib/skill');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-skill-chk-'));
  try {
    // Verify repo index.json conforms to RFC v0.2.0 ($schema + type: skill-md)
    const repoIndex = JSON.parse(
      fs.readFileSync(path.join(__dirname, '..', '..', '..', '.well-known', 'agent-skills', 'index.json'), 'utf8')
    );
    assert.equal(repoIndex.$schema, 'https://schemas.agentskills.io/discovery/0.2.0/schema.json');
    assert.equal(repoIndex.skills[0].type, 'skill-md');

    await installSkill({ cwd: tmpDir, agents: 'agents', source: 'bundled' });

    let fetchCount = 0;
    let lastIfNoneMatch = null;
    const remoteSkill = '---\nname: ledger\n---\n# Newer on GitHub\n';
    const remoteIndexUrl = 'https://raw.example/index.json';

    const mockFetch = async (url, opts = {}) => {
      fetchCount += 1;
      lastIfNoneMatch = opts.headers ? opts.headers['If-None-Match'] || null : null;
      if (lastIfNoneMatch === '"etag-v1"') {
        return { ok: false, status: 304, headers: { get: () => '"etag-v1"' }, text: async () => '' };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'etag' ? '"etag-v1"' : null) },
        text: async () =>
          JSON.stringify({
            $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json',
            skills: [{ name: 'ledger', type: 'skill-md', url: 'https://raw.example/SKILL.md', digest: `sha256:${sha256Hex(remoteSkill)}` }],
          }),
      };
    };

    // 1. Within 24h TTL (just installed) -> passive check skips network
    const cached = await checkSkillUpdate({ cwd: tmpDir, indexUrl: remoteIndexUrl, force: false, fetchImpl: mockFetch, env: {} });
    assert.equal(cached.status, 'cached_fresh');
    assert.equal(fetchCount, 0);

    // 2. Opt-out via LEDGER_NO_UPDATE_CHECK=1 even after 24h -> skips network
    const futureMs = Date.now() + CHECK_TTL_MS + 5000;
    const optedOut = await checkSkillUpdate({
      cwd: tmpDir,
      indexUrl: remoteIndexUrl,
      force: false,
      nowMs: futureMs,
      fetchImpl: mockFetch,
      env: { LEDGER_NO_UPDATE_CHECK: '1' },
    });
    assert.equal(optedOut.status, 'skipped');
    assert.equal(fetchCount, 0);

    // 3. Past 24h TTL -> fetches remote, detects outdated_remote, caches ETag
    const stale = await checkSkillUpdate({
      cwd: tmpDir,
      indexUrl: remoteIndexUrl,
      force: false,
      nowMs: futureMs,
      fetchImpl: mockFetch,
      env: {},
    });
    assert.equal(stale.status, 'outdated_remote');
    assert.ok(stale.notice && stale.notice.includes('ledger skill update'));
    assert.equal(fetchCount, 1);

    // 4. Next check after another 24h sends If-None-Match: "etag-v1" and handles 304 Not Modified
    const notMod = await checkSkillUpdate({
      cwd: tmpDir,
      indexUrl: remoteIndexUrl,
      force: false,
      nowMs: futureMs + CHECK_TTL_MS + 5000,
      fetchImpl: mockFetch,
      env: {},
    });
    assert.equal(lastIfNoneMatch, '"etag-v1"');
    assert.equal(notMod.not_modified, true);
    assert.equal(fetchCount, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('40. ledgerGetItem (by code/id) and sweepSeats (append-only soft-release, zero rows deleted)', () => {
  let fakeNow = Date.parse('2026-12-20T00:00:00.000Z');
  const store = new LedgerStore(':memory:', { now: () => fakeNow });
  try {
    const ledger = store.createLedger({ workflow_id: 'wf_sweep', run_id: 'r1', room_mode: 'team' });
    const p1 = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'peer-1', ttl_sec: 30 });
    const { items } = store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      seat_secret: p1.seat_secret,
      idempotency_key: 'add-1',
      items: [{ code: 'TASK-9', title: 'Single item lookup' }],
    });

    const byCode = store.ledgerGetItem({ ledger_id: ledger.ledger_id, item: 'TASK-9', include_events: true });
    assert.equal(byCode.item.item_id, items[0].item_id);
    assert.equal(byCode.events.length, 1);

    const byId = store.ledgerGetItem({ ledger_id: ledger.ledger_id, item: items[0].item_id });
    assert.equal(byId.item.code, 'TASK-9');
    assert.equal(byId.events, undefined);

    // Advance clock past TTL -> sweepSeats soft-releases without deleting history
    fakeNow += 60_000;
    const swept = store.sweepSeats(ledger.ledger_id);
    assert.equal(swept.swept_count, 1);
    assert.equal(swept.active_seats.length, 0);
    assert.equal(swept.released_count, 1);

    // Full history preserved in ledger_seat
    const allSeats = store.listSeats(ledger.ledger_id, { include_released: true });
    assert.equal(allSeats.length, 1);
    assert.ok(allSeats[0].released_at);
  } finally {
    store.close();
  }
});

test('41. engine enforces max_wip_per_node (Backpressure) and max_reopens (Stop trigger)', () => {
  const store = new LedgerStore(':memory:');
  try {
    const ledger = store.createLedger({
      workflow_id: 'wf_loop',
      run_id: 'r1',
      room_mode: 'council',
      max_wip_per_node: 1,
      max_reopens: 1,
    });
    const planner = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'planner', prefer_role: 'planner' });
    const auditor = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'auditor', prefer_role: 'auditor' });
    const worker = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'w1', prefer_role: 'worker', ttl_sec: 120 });

    const { items } = store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      seat_secret: planner.seat_secret,
      idempotency_key: 'add-2',
      items: [
        { code: 'T1', title: 'Task 1', assignee_node_id: 'w1' },
        { code: 'T2', title: 'Task 2', assignee_node_id: 'w1' },
      ],
    });

    // T1 -> doing succeeds
    store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      seat_secret: worker.seat_secret,
      idempotency_key: 't1-doing',
      item_id: items[0].item_id,
      expected_version: 1,
      set: { status: 'doing' },
    });

    // T2 -> doing blocked by max_wip_per_node = 1
    assert.throws(
      () =>
        store.ledgerUpdateItem({
          ledger_id: ledger.ledger_id,
          seat_secret: worker.seat_secret,
          idempotency_key: 't2-doing',
          item_id: items[1].item_id,
          expected_version: 1,
          set: { status: 'doing' },
        }),
      (err) => err.code === ERROR_CODES.WIP_LIMIT_REACHED
    );

    // T1 -> done -> reopen #1 succeeds -> done -> reopen #2 blocked by max_reopens = 1
    store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      seat_secret: worker.seat_secret,
      idempotency_key: 't1-done-1',
      item_id: items[0].item_id,
      expected_version: 2,
      set: { status: 'done' },
    });
    store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      seat_secret: auditor.seat_secret,
      idempotency_key: 't1-reopen-1',
      item_id: items[0].item_id,
      expected_version: 3,
      set: { status: 'doing' },
      note: 'Round 1 citation failure',
    });
    store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      seat_secret: worker.seat_secret,
      idempotency_key: 't1-done-2',
      item_id: items[0].item_id,
      expected_version: 4,
      set: { status: 'done' },
    });
    assert.throws(
      () =>
        store.ledgerUpdateItem({
          ledger_id: ledger.ledger_id,
          seat_secret: auditor.seat_secret,
          idempotency_key: 't1-reopen-2',
          item_id: items[0].item_id,
          expected_version: 5,
          set: { status: 'doing' },
          note: 'Round 2 failure should hit max_reopens',
        }),
      (err) => err.code === ERROR_CODES.REOPEN_LIMIT_REACHED
    );
  } finally {
    store.close();
  }
});

test('42. owned_paths blocks overlapping multi-writer assignments and replays with 0 mismatches', () => {
  const store = new LedgerStore(':memory:');
  try {
    const ledger = store.createLedger({ workflow_id: 'wf_own', run_id: 'r1', room_mode: 'council' });
    const planner = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'planner', prefer_role: 'planner' });

    const { items } = store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      seat_secret: planner.seat_secret,
      idempotency_key: 'add-own-1',
      items: [
        { code: 'C1', title: 'Core crate', assignee_node_id: 'w-core', owned_paths: ['crates/edge-core/**'] },
        { code: 'C2', title: 'Sync crate', assignee_node_id: 'w-sync', owned_paths: ['crates/edge-sync/**'] },
      ],
    });
    assert.deepEqual(items[0].owned_paths, ['crates/edge-core/**']);

    // Overlapping path for a different writer must fail with OWNERSHIP_CONFLICT
    assert.throws(
      () =>
        store.ledgerAddItems({
          ledger_id: ledger.ledger_id,
          seat_secret: planner.seat_secret,
          idempotency_key: 'add-own-conflict',
          items: [
            { code: 'C3', title: 'Overlap', assignee_node_id: 'w-authz', owned_paths: ['crates/edge-core/src/lib.rs'] },
          ],
        }),
      (err) => err.code === ERROR_CODES.OWNERSHIP_CONFLICT
    );

    const replay = store.replayLedger(ledger.ledger_id);
    assert.equal(replay.ok, true);
    assert.equal(replay.mismatches.length, 0);
  } finally {
    store.close();
  }
});

test('43. item review verdict bound to commit SHA gates done transition and room summary flags stalled items', () => {
  let fakeNow = Date.parse('2026-12-20T00:00:00.000Z');
  const store = new LedgerStore(':memory:', { now: () => fakeNow });
  try {
    const ledger = store.createLedger({ workflow_id: 'wf_rev', run_id: 'r1', room_mode: 'council' });
    const planner = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'planner-1', prefer_role: 'planner' });
    const auditor = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'auditor-1', prefer_role: 'auditor' });
    const worker = store.joinSeat({ ledger_id: ledger.ledger_id, node_id: 'worker-1', prefer_role: 'worker', ttl_sec: 600 });

    const { items } = store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      seat_secret: planner.seat_secret,
      idempotency_key: 'add-rev-1',
      items: [
        { code: 'S1', title: 'Auth crate', assignee_node_id: 'worker-1', requires_review: true },
        { code: 'S2', title: 'Wiring', blocked_by: ['S1'] },
      ],
    });
    assert.equal(items[0].requires_review, true);

    // Move S1 to doing
    const doing = store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      seat_secret: worker.seat_secret,
      idempotency_key: 's1-doing',
      item_id: items[0].item_id,
      expected_version: 1,
      set: { status: 'doing' },
    });

    // Attempting to mark done without an independent approve verdict must fail
    assert.throws(
      () =>
        store.ledgerUpdateItem({
          ledger_id: ledger.ledger_id,
          seat_secret: worker.seat_secret,
          idempotency_key: 's1-done-early',
          item_id: items[0].item_id,
          expected_version: doing.item.version,
          set: { status: 'done' },
        }),
      (err) => err.code === ERROR_CODES.ITEM_REVIEW_REQUIRED
    );

    // Worker cannot review their own assigned item
    assert.throws(
      () =>
        store.reviewItem({
          ledger_id: ledger.ledger_id,
          item_id: 'S1',
          seat_secret: worker.seat_secret,
          verdict: 'approve',
          sha: 'abc1234',
        }),
      (err) => err.code === ERROR_CODES.PERMISSION_DENIED
    );

    // Auditor rejects first (still blocks done)
    store.reviewItem({
      ledger_id: ledger.ledger_id,
      item_id: 'S1',
      seat_secret: auditor.seat_secret,
      verdict: 'reject',
      sha: 'abc1234',
      reason: 'clippy failed',
    });
    assert.throws(
      () =>
        store.ledgerUpdateItem({
          ledger_id: ledger.ledger_id,
          seat_secret: worker.seat_secret,
          idempotency_key: 's1-done-after-reject',
          item_id: items[0].item_id,
          expected_version: doing.item.version,
          set: { status: 'done' },
        }),
      (err) => err.code === ERROR_CODES.ITEM_REVIEW_REQUIRED
    );

    // Room summary flags S1 as STALLED when stalled_mins=0
    const summaryBefore = store.summarizeRoom({ ledger_id: ledger.ledger_id, stalled_mins: 0 });
    assert.equal(summaryBefore.counts.stalled, 1);
    assert.match(summaryBefore.markdown, /STALLED/);
    assert.match(summaryBefore.markdown, /reject@abc1234/);

    // Auditor approves on new commit SHA -> now done succeeds
    const approved = store.reviewItem({
      ledger_id: ledger.ledger_id,
      item_id: 'S1',
      seat_secret: auditor.seat_secret,
      verdict: 'approve',
      sha: 'def5678',
      reason: 'tests green',
    });
    assert.equal(approved.review.commit_sha, 'def5678');

    const doneRes = store.ledgerUpdateItem({
      ledger_id: ledger.ledger_id,
      seat_secret: worker.seat_secret,
      idempotency_key: 's1-done-ok',
      item_id: items[0].item_id,
      expected_version: doing.item.version,
      set: { status: 'done' },
    });
    assert.equal(doneRes.item.status, 'done');

    const summaryAfter = store.summarizeRoom({ ledger_id: ledger.ledger_id, stalled_mins: 30 });
    assert.equal(summaryAfter.counts.done, 1);
    assert.equal(summaryAfter.counts.unblocked, 1);
    assert.match(summaryAfter.markdown, /approve@def5678/);
  } finally {
    store.close();
  }
});

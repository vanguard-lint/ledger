'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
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
    JSON.parse(execFileSync(process.execPath, [BIN, ...args], { encoding: 'utf8' }));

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

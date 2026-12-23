'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { LedgerStore, squadSpawn, squadStatus, squadReport } = require('../lib');
const { getRunner } = require('../lib/runners');

const BIN_PATH = path.resolve(__dirname, '..', 'bin', 'ledger.js');
const JOURNAL = path.resolve(__dirname, '..', 'lib', 'log-search', 'journal.js');

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-reliab-'));
  const dbPath = path.join(tmp, '.ledger', 'ledger.db');
  const ws = path.join(tmp, 'ws');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const store = new LedgerStore(dbPath);
  const { ledger_id: ledgerId } = store.createLedger({
    workflow_id: 'wf', run_id: 'r', name: 'main', room_mode: 'orchestrator', max_ttl_sec: 3600,
    columns: [{ key: 'dod_evidence', label: 'DoD', type: 'text', description: 'proof', required_for_done: true }],
  });
  const lead = store.joinSeat({ ledger_id: ledgerId, node_id: 'lead', prefer_role: 'leader', ttl_sec: 1800 });
  const { items } = store.ledgerAddItems({ ledger_id: ledgerId, seat_secret: lead.seat_secret, idempotency_key: 'a', items: [{ code: 'ITEM-1', title: 'T' }] });
  return { tmp, dbPath, ws, home, store, ledgerId, lead, item: items[0] };
}

async function runMock(ctx, source) {
  if (source === null) delete process.env.LEDGER_MOCK_RUNNER_SCRIPT;
  else {
    const script = path.join(ctx.tmp, 'mock.js');
    fs.writeFileSync(script, source);
    process.env.LEDGER_MOCK_RUNNER_SCRIPT = script;
  }
  await squadSpawn({ dbPath: ctx.dbPath, ledgerId: ctx.ledgerId, seat: 'w1', worktree: ctx.ws, model: 'mock/v1', runnerName: 'mock', role: 'worker', itemRef: 'ITEM-1', brief: 'B', maxRearms: 0, ensureSkill: 'off', allowNonGit: true, homeDir: ctx.home, binPath: BIN_PATH });
  const deadline = Date.now() + 25000;
  let row;
  do {
    await new Promise((r) => setTimeout(r, 150));
    row = squadStatus({ dbPath: ctx.dbPath, ledgerId: ctx.ledgerId, seat: 'w1', format: 'json' }).seats[0];
  } while (['RUNNING', 'IDLE_WARN', 'REARMING'].includes(row.state) && Date.now() < deadline);
  return row;
}

test('concurrent supervisors can open and append to the shared event log without lock errors', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-journal-'));
  const code = `const {openLogJournal}=require(${JSON.stringify(JOURNAL)});const end=Date.now()+2500;while(Date.now()<end){const j=openLogJournal(${JSON.stringify(path.join(tmp, 'e.sqlite'))});j.append({type:'T'},{recordedAt:1});j.close()}`;
  const exits = await Promise.all(
    Array.from({ length: 4 }, () => new Promise((resolve) => {
      let err = '';
      const c = spawn(process.execPath, ['--no-warnings', '-e', code], { windowsHide: true });
      c.stderr.on('data', (d) => (err += d));
      c.on('close', (status) => resolve(status === 0 ? 'ok' : err.slice(-300)));
    }))
  );
  assert.deepEqual(exits, ['ok', 'ok', 'ok', 'ok']);
});

test('a finished worker closes an item with required columns, even when they sit beside ext', async () => {
  const ctx = setup();
  // Emits the event in 7-byte writes so multi-byte characters straddle chunk boundaries.
  const row = await runMock(ctx, `
    const verdict = '\`\`\`json\\n' + JSON.stringify({ status: 'DONE', commit_sha: null, summary: 'Đã đọc xong bản ghi', evidence: ['ok'], dod_evidence: '3 bài, 12 trích dẫn' }) + '\\n\`\`\`';
    const buf = Buffer.from(JSON.stringify({ type: 'text', part: { type: 'text', text: '# Báo cáo\\n' + verdict } }) + '\\n');
    let i = 0;
    (function next() { if (i >= buf.length) return; process.stdout.write(buf.subarray(i, i += 7), () => setImmediate(next)); })();
  `);
  assert.equal(row.state, 'DONE');
  assert.equal(squadReport({ dbPath: ctx.dbPath, seat: 'w1' }).verdict.summary, 'Đã đọc xong bản ghi');
  const { item } = ctx.store.ledgerGetItem({ ledger_id: ctx.ledgerId, item: ctx.item.item_id });
  assert.equal(item.status, 'done');
  assert.equal(item.ext.dod_evidence, '3 bài, 12 trích dẫn');
  ctx.store.close();
});

test('status explains why a worker gave up', async () => {
  const ctx = setup();
  const row = await runMock(ctx, `
    const t = '\`\`\`json\\n{"status":"DONE","summary":"finished but no proof"}\\n\`\`\`';
    console.log(JSON.stringify({ type: 'text', part: { type: 'text', text: t } }));
  `);
  assert.equal(row.state, 'GIVEUP_NO_REPORT');
  assert.match(row.reason, /missing required_for_done columns: dod_evidence/);
  ctx.store.close();
});

test('a supervisor error ends the run with a recorded reason instead of vanishing', async () => {
  const ctx = setup();
  const row = await runMock(ctx, null); // the mock runner throws without a script
  assert.equal(row.state, 'STOPPED');
  assert.match(row.reason, /supervisor error: .*LEDGER_MOCK_RUNNER_SCRIPT/);
  ctx.store.close();
});

test('opencode workers avoid the shared service that keeps MCP servers alive per worktree', () => {
  const { serverArgs } = getRunner('opencode');
  const v2 = { hasServer: true, hasStandalone: true };
  assert.deepEqual(serverArgs(v2, {}), ['--standalone']);
  assert.deepEqual(serverArgs(v2, { LEDGER_OPENCODE_SERVER: 'http://127.0.0.1:49555' }), ['--server', 'http://127.0.0.1:49555']);
  assert.deepEqual(serverArgs(v2, { LEDGER_OPENCODE_SERVER: 'service' }), []);
  assert.deepEqual(serverArgs({}, {}), []); // opencode 1.x has neither flag
});

test('opencode failure classes ignore digits and words inside event payloads', () => {
  const { classifyFailure } = getRunner('opencode');
  const noise = JSON.stringify({ type: 'tool_use', timestamp: 1797995401429, part: { id: 'prt-401-429', text: 'HTTP 401, rate limit' } });
  assert.equal(classifyFailure(`${noise}\n`, 1, null), 'CRASH');
  assert.equal(classifyFailure(`cut 401 429"}}\n${noise}\n`, 1, null), 'CRASH');
  assert.equal(classifyFailure(`${noise}\n${JSON.stringify({ type: 'error', error: { statusCode: 429 } })}`, 1, null), 'RATE_LIMITED');
  assert.equal(classifyFailure(`${noise}\nError: 401 Unauthorized`, 1, null), 'AUTH_ERROR');
  assert.equal(classifyFailure('HTTP 429 rate limit exceeded', 1, null), 'RATE_LIMITED');
});

test('updating a custom column at the wrong level names the right one', () => {
  const ctx = setup();
  assert.throws(
    () => ctx.store.ledgerUpdateItem({ ledger_id: ctx.ledgerId, seat_secret: ctx.lead.seat_secret, idempotency_key: 'x', item_id: ctx.item.item_id, expected_version: ctx.item.version, set: { dod_evidence: 'x' } }),
    /pass it as set\.ext\.dod_evidence/
  );
  ctx.store.close();
});

test('an item left by a dead worker can be retried on the same seat or reassigned as the error says', async () => {
  const ctx = setup();
  const empty = "console.log(JSON.stringify({ type: 'step_finish', part: { type: 'step-finish', tokens: { output: 0 } } }));";
  assert.equal((await runMock(ctx, empty)).state, 'GIVEUP_NO_REPORT');
  const opts = { dbPath: ctx.dbPath, ledgerId: ctx.ledgerId, seat: 'w2', worktree: ctx.ws, model: 'mock/v1', runnerName: 'mock', role: 'worker', itemRef: 'ITEM-1', brief: 'B', maxRearms: 0, ensureSkill: 'off', allowNonGit: true, homeDir: ctx.home, binPath: BIN_PATH };
  await assert.rejects(async () => squadSpawn(opts), /retry with --seat w1, or have the leader set\.assignee_node_id/);

  assert.equal((await runMock(ctx, empty)).state, 'GIVEUP_NO_REPORT'); // same seat is accepted again

  const { item } = ctx.store.ledgerGetItem({ ledger_id: ctx.ledgerId, item: ctx.item.item_id });
  ctx.store.ledgerUpdateItem({ ledger_id: ctx.ledgerId, seat_secret: ctx.lead.seat_secret, idempotency_key: 're', item_id: item.item_id, expected_version: item.version, set: { assignee_node_id: 'w2' } });
  await squadSpawn(opts);
  const deadline = Date.now() + 25000;
  let row;
  do {
    await new Promise((r) => setTimeout(r, 150));
    row = squadStatus({ dbPath: ctx.dbPath, ledgerId: ctx.ledgerId, seat: 'w2', format: 'json' }).seats[0];
  } while (['RUNNING', 'IDLE_WARN', 'REARMING'].includes(row.state) && Date.now() < deadline);
  assert.equal(row.state, 'GIVEUP_NO_REPORT');
  ctx.store.close();
});

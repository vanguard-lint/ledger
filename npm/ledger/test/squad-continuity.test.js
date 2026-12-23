'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { LedgerStore, squadSpawn, squadStatus, squadReport, squadResume, squadLogAppend, squadLogQuery } = require('../lib');
const { getRunner } = require('../lib/runners');

const BIN_PATH = path.resolve(__dirname, '..', 'bin', 'ledger.js');
const LIB = path.resolve(__dirname, '..', 'lib');

function git(dir, ...args) {
  const res = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-cont-'));
  const dbPath = path.join(tmp, '.ledger', 'ledger.db');
  const wt = path.join(tmp, 'wt');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(wt, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  git(wt, 'init');
  git(wt, 'config', 'user.email', 'test@example.com');
  git(wt, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(wt, 'a.txt'), 'v1\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-m', 'init');
  const store = new LedgerStore(dbPath);
  const { ledger_id: ledgerId } = store.createLedger({ workflow_id: 'wf', run_id: 'r', name: 'main', room_mode: 'orchestrator', max_ttl_sec: 3600 });
  const lead = store.joinSeat({ ledger_id: ledgerId, node_id: 'lead', prefer_role: 'leader', ttl_sec: 1800 });
  store.ledgerAddItems({ ledger_id: ledgerId, seat_secret: lead.seat_secret, idempotency_key: 'a', items: [{ code: 'ITEM-1', title: 'T' }] });
  store.close();
  return { tmp, dbPath, wt, home, ledgerId };
}

// Every mock turn records its prompt and session argument in calls.json, then runs the body for its turn number.
function mockTurns(ctx, turns) {
  const calls = path.join(ctx.tmp, 'calls.json');
  const script = path.join(ctx.tmp, 'mock.js');
  fs.writeFileSync(script, `
    const fs = require('node:fs');
    const calls = fs.existsSync(${JSON.stringify(calls)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(calls)}, 'utf8')) : [];
    calls.push({ prompt: fs.readFileSync(process.argv[3], 'utf8'), session: process.argv[4] || null });
    fs.writeFileSync(${JSON.stringify(calls)}, JSON.stringify(calls));
    const say = (text, sessionID = 'ses_A') => console.log(JSON.stringify({ type: 'text', sessionID, part: { type: 'text', text } }));
    const done = (summary) => say('\`\`\`json\\n' + JSON.stringify({ status: 'DONE', summary }) + '\\n\`\`\`');
    const hang = () => setInterval(() => {}, 1000);
    [${turns.map((t) => `() => { ${t} }`).join(',')}][calls.length - 1]();
  `);
  process.env.LEDGER_MOCK_RUNNER_SCRIPT = script;
  process.env.LEDGER_SQUAD_HEARTBEAT_MS = '200';
  return () => JSON.parse(fs.readFileSync(calls, 'utf8'));
}

const spawnOpts = (ctx, extra) => ({ dbPath: ctx.dbPath, ledgerId: ctx.ledgerId, seat: 'w1', worktree: ctx.wt, model: 'mock/v1', runnerName: 'mock', role: 'writer', itemRef: 'ITEM-1', brief: 'KEEP-BRIEF-9', ensureSkill: 'off', homeDir: ctx.home, binPath: BIN_PATH, ...extra });

async function finish(ctx) {
  const deadline = Date.now() + 30000;
  let row;
  do {
    await new Promise((r) => setTimeout(r, 150));
    [row] = squadStatus({ dbPath: ctx.dbPath, ledgerId: ctx.ledgerId, seat: 'w1', format: 'json' }).seats;
  } while (['RUNNING', 'IDLE_WARN', 'REARMING'].includes(row.state) && Date.now() < deadline);
  return row;
}

test('a timed-out worker continues its session with a full new time budget', async () => {
  const ctx = setup();
  const calls = mockTurns(ctx, [
    "say('FOUND-CAUSE-X'); hang();",
    "say('continuing'); setTimeout(() => done('finished after resume'), 2000);", // longer than what the first turn left
  ]);
  await squadSpawn(spawnOpts(ctx, { maxRuntimeSec: 4, maxRearms: 1 }));
  const row = await finish(ctx);
  assert.equal(row.state, 'DONE', row.reason);
  assert.equal(row.rearms, '1/1');
  assert.equal(row.session_id, 'ses_A');
  const [first, second] = calls();
  assert.equal(first.session, null);
  assert.equal(second.session, 'ses_A');
  // The runner may have lost the session, so the prompt must also stand on its own.
  assert.match(second.prompt, /KEEP-BRIEF-9/);
  assert.match(second.prompt, /FOUND-CAUSE-X/);
  assert.match(second.prompt, /4s time limit/);
  const exits = squadLogQuery({ dbPath: ctx.dbPath, sql: "SELECT json_extract(event, '$.attempt') AS attempt, json_extract(event, '$.session_id') AS session FROM events WHERE type = 'TurnExited' ORDER BY position" });
  assert.equal((JSON.stringify(exits).match(/ses_A/g) || []).length, 2);
});

test('wind-down lets the worker commit and hand over before the limit without using a re-arm', async () => {
  const ctx = setup();
  const calls = mockTurns(ctx, [
    "fs.writeFileSync('a.txt', 'v2'); say('working'); hang();",
    "const cp = require('node:child_process'); cp.execFileSync('git', ['commit', '-am', 'wip: half'], { windowsHide: true, stdio: 'ignore' }); say('NEXT-STEP-7 try the other parser');",
    "done('landed');",
  ]);
  await squadSpawn(spawnOpts(ctx, { maxRuntimeSec: 10, windDownSec: 5, maxRearms: 1 }));
  squadLogAppend({ dbPath: ctx.dbPath, type: 'MemoryNote', data: '{"text":"NOTE-MINE"}', ledgerId: ctx.ledgerId, seat: 'w1', itemCode: 'ITEM-1' });
  squadLogAppend({ dbPath: ctx.dbPath, type: 'MemoryNote', data: '{"text":"NOTE-OTHER-ITEM"}', ledgerId: ctx.ledgerId, seat: 'w1', itemCode: 'ITEM-2' });
  const row = await finish(ctx);
  assert.equal(row.state, 'DONE', row.reason);
  assert.equal(row.rearms, '1/1');
  assert.equal(row.dirty, 0);
  const [, windDown, rearm] = calls();
  assert.match(windDown.prompt, /\[WIND-DOWN\]/);
  assert.equal(windDown.session, 'ses_A');
  assert.equal(rearm.session, 'ses_A');
  assert.match(rearm.prompt, /NEXT-STEP-7/);
  assert.match(rearm.prompt, /wip: half/);
  assert.match(rearm.prompt, /NOTE-MINE/);
  assert.doesNotMatch(rearm.prompt, /NOTE-OTHER-ITEM/);
});

test('a task finished during wind-down is accepted without another turn', async () => {
  const ctx = setup();
  const calls = mockTurns(ctx, ["say('nearly there'); hang();", "done('complete');"]);
  await squadSpawn(spawnOpts(ctx, { maxRuntimeSec: 6, windDownSec: 3, maxRearms: 0 }));
  const row = await finish(ctx);
  assert.equal(row.state, 'DONE', row.reason);
  assert.equal(calls().length, 2);
});

test('a lost session falls back to a fresh one without using another re-arm', async () => {
  const ctx = setup();
  const calls = mockTurns(ctx, [
    "say('stopping early');",
    "console.error('Error: Session not found'); process.exit(1);",
    "done('recovered');",
  ]);
  await squadSpawn(spawnOpts(ctx, { maxRearms: 1 }));
  const row = await finish(ctx);
  assert.equal(row.state, 'DONE', row.reason);
  assert.equal(row.rearms, '1/1');
  assert.deepEqual(calls().map((c) => c.session), [null, 'ses_A', null]);
  assert.match(calls()[2].prompt, /KEEP-BRIEF-9/);
});

test('squad resume continues the session unless a new one or a clean reset is requested', async () => {
  const ctx = setup();
  const calls = mockTurns(ctx, ["say('one');", "say('two');", "say('three');", "done('four');"]);
  await squadSpawn(spawnOpts(ctx, { maxRearms: 0 }));
  assert.equal((await finish(ctx)).state, 'GIVEUP_NO_REPORT');
  const base = { dbPath: ctx.dbPath, ledgerId: ctx.ledgerId, seat: 'w1', homeDir: ctx.home, binPath: BIN_PATH };
  for (const extra of [{}, { newSession: true }, { cleanReset: true }]) {
    await squadResume({ ...base, ...extra });
    await finish(ctx);
  }
  assert.deepEqual(calls().map((c) => c.session), [null, 'ses_A', null, null]);
  assert.equal(squadReport({ dbPath: ctx.dbPath, seat: 'w1' }).verdict.summary, 'four');
});

test('runners read their session ID and continue it', () => {
  const claude = getRunner('claude');
  const args = claude.buildArgs({ model: 'sonnet', sessionId: 'abc-1' });
  assert.equal(args[args.indexOf('--resume') + 1], 'abc-1');
  assert.ok(!claude.buildArgs({ model: 'sonnet' }).includes('--resume'));
  assert.equal(claude.parseSessionId('{"type":"system","subtype":"init","session_id":"abc-1"}'), 'abc-1');
  assert.equal(claude.parseSessionId('plain'), null);
  assert.equal(claude.classifyFailure('No conversation found with session ID: abc-1', 1, null), 'SESSION_LOST');
  const opencode = getRunner('opencode');
  assert.equal(opencode.parseSessionId('{"type":"step_start","timestamp":1,"sessionID":"ses_d5ddf","part":{}}'), 'ses_d5ddf');
  assert.equal(opencode.parseSessionId('{"type":"x"}'), null);
});

test('long tool results keep their start and end in the event log', () => {
  const output = `HEAD-MARK\n${'line\n'.repeat(3000)}TAIL-ERROR`;
  // Shape captured from opencode 2.0.28, which repeats the output inside metadata.
  const state = { status: 'completed', input: { command: 'cargo test' }, output, metadata: { metadata: { exit: 3 }, content: [{ type: 'text', text: output }] } };
  const oc = getRunner('opencode').parseLine(JSON.stringify({ type: 'tool_use', part: { type: 'tool', tool: 'shell', state } }));
  assert.equal(oc.kind, 'tool:shell');
  const parsed = JSON.parse(oc.text);
  assert.equal(parsed.exit, 3);
  assert.match(parsed.input, /cargo test/);
  const [cl] = getRunner('claude').parseLine(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: output }] } }));
  for (const text of [oc.text, cl.text]) {
    assert.match(text, /HEAD-MARK/);
    assert.match(text, /TAIL-ERROR/);
    assert.match(text, /chars omitted/);
    assert.ok(text.length < 6000, `${text.length} chars`);
  }
  const failed = getRunner('opencode').parseLine(JSON.stringify({ type: 'tool_use', part: { tool: 'shell', state: { status: 'error', input: {}, error: 'BOOM' } } }));
  assert.match(failed.text, /BOOM/);
});

test('an invalid --wind-down is rejected before a worker starts', async () => {
  const ctx = setup();
  await assert.rejects(squadSpawn(spawnOpts(ctx, { windDownSec: -1 })), /--wind-down must be/);
});

test('every helper process hides its console window on Windows', () => {
  const files = fs.readdirSync(LIB, { recursive: true }).map(String).filter((f) => f.endsWith('.js'));
  for (const file of files) {
    const source = fs.readFileSync(path.join(LIB, file), 'utf8');
    for (const m of source.matchAll(/\b(?:spawn|spawnSync|execFile|execFileSync|execSync)\(/g)) {
      const call = source.slice(m.index, source.indexOf(');', m.index));
      assert.match(call, /windowsHide: true/, `${file}: ${call.slice(0, 80)}`);
    }
  }
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { LedgerStore, squadSpawn, squadStatus, squadReport, squadLogSearch } = require('../lib');
const { getRunner, listRunners } = require('../lib/runners');

const claude = getRunner('claude');
const BIN_PATH = path.resolve(__dirname, '..', 'bin', 'ledger.js');
const line = (o) => JSON.stringify(o);
const assistant = (content, extra = {}) => line({ type: 'assistant', message: { content }, parent_tool_use_id: null, ...extra });

test('claude runner is registered and never bypasses permissions by default', () => {
  assert.ok(listRunners().includes('claude'));
  delete process.env.LEDGER_CLAUDE_PERMISSION_MODE;
  process.env.LEDGER_CLAUDE_ALLOWED_TOOLS = 'Bash(npm test *), ';
  const args = claude.buildArgs({ model: 'sonnet', promptText: 'SECRET BRIEF' });
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'acceptEdits');
  assert.equal(args[args.indexOf('--model') + 1], 'sonnet');
  const allowed = args[args.indexOf('--allowedTools') + 1].split(',');
  assert.ok(allowed.includes('Bash(ledger *)') && allowed.includes('Bash(npm test *)'));
  assert.ok(!allowed.includes(''));
  assert.ok(!args.join(' ').includes('SECRET BRIEF'));
  assert.ok(!args.some((a) => /skip-permissions/.test(a)));
  process.env.LEDGER_CLAUDE_PERMISSION_MODE = 'yolo';
  assert.throws(() => claude.buildArgs({ model: 'sonnet' }), /invalid LEDGER_CLAUDE_PERMISSION_MODE/);
  delete process.env.LEDGER_CLAUDE_PERMISSION_MODE;
  delete process.env.LEDGER_CLAUDE_ALLOWED_TOOLS;
});

test('claude runner maps stream-json without harvesting subagent or tool text as the report', () => {
  const both = claude.parseLine(assistant([{ type: 'text', text: 'hi' }, { type: 'tool_use', name: 'Read', input: { a: 1 } }]));
  assert.deepEqual(both.map((e) => e.kind), ['text', 'tool:Read']);
  const nested = claude.parseLine(assistant([{ type: 'text', text: 'sub' }], { parent_tool_use_id: 'toolu_1' }));
  assert.deepEqual(nested.map((e) => e.kind), ['context']);
  const user = claude.parseLine(line({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x', is_error: true }] } }));
  assert.deepEqual(user.map((e) => e.kind), ['tool_error']);
  assert.deepEqual(claude.parseLine(line({ type: 'system', subtype: 'status' })), []);
  assert.equal(claude.parseLine('plain text'), null);
  assert.equal(claude.parseLine('{broken}'), null);
});

test('claude runner classifies named failures and ignores digits inside UUIDs', () => {
  // Shape captured from Claude Code 2.1.341 when signed out.
  const signedOut = line({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login', api_error_status: null, num_turns: 1 });
  assert.equal(claude.parseLine(signedOut)[0].kind, 'error');
  assert.equal(claude.classifyFailure(signedOut, 1, null), 'AUTH_ERROR');
  assert.equal(claude.classifyFailure('"uuid":"ac624297-0a36-4304-a429-8f0c401c64fc"', 1, null), 'CRASH');
  assert.equal(claude.classifyFailure('"api_error_status":429', 1, null), 'RATE_LIMITED');
  assert.equal(claude.classifyFailure("You've hit your session limit", 1, null), 'RATE_LIMITED');
  assert.equal(claude.classifyFailure('"api_error_status":404', 1, null), 'MODEL_UNAVAILABLE');
  assert.equal(claude.classifyFailure('Prompt is too long', 1, null), 'CONTEXT_LIMIT');
  assert.equal(claude.classifyFailure('', null, 'SIGTERM'), 'KILLED');
  assert.equal(claude.classifyFailure('rate_limit', 0, null), 'CLEAN_EXIT');
});

test('supervisor feeds the prompt over stdin and harvests the report from claude stream-json', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-claude-'));
  const dbPath = path.join(tmp, '.ledger', 'ledger.db');
  const ws = path.join(tmp, 'ws');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const store = new LedgerStore(dbPath);
  const { ledger_id: ledgerId } = store.createLedger({ workflow_id: 'wf', run_id: 'r', name: 'main', room_mode: 'orchestrator', max_ttl_sec: 3600 });
  const lead = store.joinSeat({ ledger_id: ledgerId, node_id: 'lead', prefer_role: 'leader', ttl_sec: 1800 });
  store.ledgerAddItems({ ledger_id: ledgerId, seat_secret: lead.seat_secret, idempotency_key: 'a', items: [{ code: 'ITEM-1', title: 'T' }] });
  store.close();

  const script = path.join(tmp, 'fake-claude.js');
  fs.writeFileSync(script, `
    let input = '';
    process.stdin.on('data', (c) => { input += c; }).on('end', () => {
      const verdict = (summary) => '\`\`\`json\\n' + JSON.stringify({ status: 'DONE', commit_sha: null, summary, evidence: ['ok'] }) + '\\n\`\`\`';
      const say = (text, parent) => console.log(JSON.stringify({ type: 'assistant', parent_tool_use_id: parent, message: { content: [{ type: 'text', text }] } }));
      say('# Report\\n' + verdict(input.includes('UNIQUE-BRIEF-77') ? 'prompt received' : 'prompt missing'), null);
      say('# Nested\\n' + verdict('subagent verdict'), 'toolu_1');
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 2, total_cost_usd: 0.01 }));
    });
  `);
  process.env.LEDGER_MOCK_RUNNER_SCRIPT = script;
  process.env.LEDGER_MOCK_RUNNER_PROTOCOL = 'claude';
  try {
    await squadSpawn({ dbPath, ledgerId, seat: 'w1', worktree: ws, model: 'mock/v1', runnerName: 'mock', role: 'worker', itemRef: 'ITEM-1', brief: 'UNIQUE-BRIEF-77', maxRearms: 0, ensureSkill: 'off', allowNonGit: true, homeDir: home, binPath: BIN_PATH });
    const deadline = Date.now() + 30000;
    let row;
    do {
      await new Promise((r) => setTimeout(r, 200));
      row = squadStatus({ dbPath, ledgerId, seat: 'w1', format: 'json' }).seats.find((s) => s.seat === 'w1');
    } while (['RUNNING', 'IDLE_WARN', 'REARMING'].includes(row.state) && Date.now() < deadline);
    assert.equal(row.state, 'DONE');
    assert.equal(squadReport({ dbPath, seat: 'w1' }).verdict.summary, 'prompt received');
    assert.ok(squadLogSearch({ dbPath, query: 'cost_usd', type: 'TurnOutput' }).hits.length >= 1);
  } finally {
    delete process.env.LEDGER_MOCK_RUNNER_PROTOCOL;
    delete process.env.LEDGER_MOCK_RUNNER_SCRIPT;
  }
});

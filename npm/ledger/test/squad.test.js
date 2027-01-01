'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  LedgerStore,
  squadSpawn,
  squadStatus,
  squadLogs,
  squadReport,
  squadStop,
  squadResume,
  squadLogDescribe,
  squadLogSearch,
  squadLogQuery,
  squadLogAppend,
} = require('../lib');
const { parseReportVerdict } = require('../lib/squad-report');

const BIN_PATH = path.resolve(__dirname, '..', 'bin', 'ledger.js');

function mkTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const run = (args) => {
    const res = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true });
    if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout.trim();
  };
  run(['init']);
  run(['config', 'user.email', 'test@example.com']);
  run(['config', 'user.name', 'Test']);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'other'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.txt'), 'v1\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'other', 'keep.txt'), 'keep\n', 'utf8');
  run(['add', '.']);
  run(['commit', '-m', 'init']);
  return run(['rev-parse', '--short', 'HEAD']);
}

function writeMockRunner(dir, code) {
  const scriptPath = path.join(dir, 'mock-runner.js');
  fs.writeFileSync(scriptPath, code, 'utf8');
  return scriptPath;
}

async function waitForTerminal(dbPath, ledgerId, seat, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = squadStatus({ dbPath, ledgerId, seat, format: 'json' });
    const row = st.seats.find((s) => s.seat === seat);
    if (row && !['RUNNING', 'IDLE_WARN', 'REARMING'].includes(row.state)) {
      return row;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for seat ${seat} to finish`);
}

function createRoomWithItems(dbPath, extraOpts = {}) {
  const store = new LedgerStore(dbPath);
  try {
    const ledger = store.createLedger({
      workflow_id: 'wf_squad',
      run_id: `run_${Date.now()}_${Math.random().toString(16).slice(2)}`,
      name: 'main',
      room_mode: 'orchestrator',
      max_seats: 6,
      max_ttl_sec: 3600,
      max_wip_per_node: extraOpts.max_wip_per_node ?? 2,
      columns: extraOpts.columns || [],
    });
    const leader = store.joinSeat({
      ledger_id: ledger.ledger_id,
      node_id: 'lead',
      prefer_role: 'leader',
      ttl_sec: 1800,
    });
    const added = store.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      seat_secret: leader.seat_secret,
      idempotency_key: 'add-1',
      items: extraOpts.items || [
        {
          code: 'ITEM-1',
          title: 'Build feature A',
          owned_paths: ['src/'],
          requires_review: extraOpts.requires_review || false,
        },
        {
          code: 'ITEM-2',
          title: 'Blocked task',
          blocked_by: ['ITEM-1'],
          owned_paths: ['other/'],
        },
      ],
    });
    return { ledger, leader, items: added.items };
  } finally {
    store.close();
  }
}

test('verdict parser handles JSON fence and markdown-decorated fallback', () => {
  const okJson = parseReportVerdict(
    '# Report\nAll green.\n```json\n{"status":"DONE","commit_sha":"abc1234","summary":"ok","evidence":["npm test"]}\n```\n'
  );
  assert.equal(okJson.valid, true);
  assert.equal(okJson.format, 'json_fence');
  assert.equal(okJson.status, 'DONE');
  assert.equal(okJson.verdict.commit_sha, 'abc1234');

  const okFallback = parseReportVerdict('# Report\n- **STATUS:** DONE_WITH_CONCERNS\nDetails here.\n');
  assert.equal(okFallback.valid, true);
  assert.equal(okFallback.format, 'fallback_header');
  assert.equal(okFallback.status, 'DONE_WITH_CONCERNS');

  const missing = parseReportVerdict('# Report\nI tried my best.\n');
  assert.equal(missing.valid, false);
});

test('squad spawn enforces ledger bindings, leader room scope, skill preflight, and zero repo pollution', async () => {
  const tmp = mkTmpDir('ledger-squad-bind-');
  const dbPath = path.join(tmp, '.ledger', 'ledger.db');
  const wt = path.join(tmp, 'wt1');
  const fakeHome = path.join(tmp, 'home');
  fs.mkdirSync(fakeHome, { recursive: true });
  initGitRepo(wt);

  const { ledger } = createRoomWithItems(dbPath);

  const mockScript = writeMockRunner(
    tmp,
    `
    const fs = require('node:fs');
    const reportPath = process.env.LEDGER_REPORT_PATH;
    console.log(JSON.stringify({ type: 'text', text: 'Working with token sk-supersecret1234567890' }));
    fs.writeFileSync(reportPath, '# Done\\n\\n\`\`\`json\\n{"status":"DONE","commit_sha":null,"summary":"completed cleanly","evidence":["ok"]}\\n\`\`\`\\n');
    `
  );
  process.env.LEDGER_MOCK_RUNNER_SCRIPT = mockScript;
  process.env.LEDGER_SQUAD_RETRY_BACKOFF_MS = '50';

  // 1. Execution role without --item is rejected
  await assert.rejects(
    () =>
      squadSpawn({
        dbPath,
        ledgerId: ledger.ledger_id,
        seat: 'w1',
        worktree: wt,
        model: 'mock/v1',
        runnerName: 'mock',
        role: 'writer',
        homeDir: fakeHome,
        binPath: BIN_PATH,
      }),
    /--item is required/
  );

  // 2. Blocked item is rejected
  await assert.rejects(
    () =>
      squadSpawn({
        dbPath,
        ledgerId: ledger.ledger_id,
        seat: 'w1',
        worktree: wt,
        model: 'mock/v1',
        runnerName: 'mock',
        role: 'writer',
        itemRef: 'ITEM-2',
        homeDir: fakeHome,
        binPath: BIN_PATH,
      }),
    /blocked by unfinished/
  );

  // 3. Room-scoped observer spawns WITHOUT --item, auto-installs skill in fakeHome, leaves repo clean
  const obs = await squadSpawn({
    dbPath,
    ledgerId: ledger.ledger_id,
    seat: 'obs1',
    worktree: wt,
    model: 'mock/v1',
    runnerName: 'mock',
    role: 'observer',
    brief: 'Observe room state',
    homeDir: fakeHome,
    binPath: BIN_PATH,
  });
  assert.equal(obs.skill_source, 'user_installed');
  assert.equal(fs.existsSync(path.join(fakeHome, '.agents', 'skills', 'ledger', 'SKILL.md')), true);

  // Verify initial prompt includes required log-tools instruction
  const stateObj = JSON.parse(fs.readFileSync(obs.state_path, 'utf8'));
  const promptText = fs.readFileSync(stateObj.prompt_path, 'utf8');
  assert.match(promptText, /Use the log tools to find relevant information in your event history/);

  const finalObs = await waitForTerminal(dbPath, ledger.ledger_id, 'obs1');
  assert.equal(finalObs.state, 'DONE');
  assert.equal(finalObs.dirty, 0);

  // Verify secret redaction in logs AND log-search events.sqlite
  const logs = squadLogs({ dbPath, seat: 'obs1', tail: 20 });
  assert.doesNotMatch(logs.text, /sk-supersecret1234567890/);
  assert.match(logs.text, /\[REDACTED\]/);

  const searchRes = squadLogSearch({ dbPath, query: 'completed' });
  assert.ok(searchRes.hits.length >= 1);
  const allEvents = squadLogQuery({
    dbPath,
    sql: 'SELECT type, event FROM events',
  });
  assert.doesNotMatch(allEvents.text, /sk-supersecret1234567890/);

  // Verify read-only SQL guard rejects PRAGMA and UPDATE
  assert.throws(() => squadLogQuery({ dbPath, sql: 'PRAGMA table_info(events)' }), /rejected/i);
  assert.throws(() => squadLogQuery({ dbPath, sql: 'DELETE FROM events' }), /rejected/i);

  // Verify log append + describe + ledger sync
  const appRes = squadLogAppend({
    dbPath,
    type: 'BugPattern',
    data: { note: 'SurrealDB lock retry needed' },
    ledgerId: ledger.ledger_id,
    seat: 'obs1',
  });
  assert.equal(appRes.ok, true);
  const desc = squadLogDescribe({ dbPath });
  const typeNames = desc.types.map((t) => t.type);
  assert.ok(typeNames.includes('SquadSpawned'));
  assert.ok(typeNames.includes('ReportRecorded'));
  assert.ok(typeNames.includes('LedgerEvent'));
  assert.ok(typeNames.includes('BugPattern'));

  const rep = squadReport({ dbPath, seat: 'obs1' });
  assert.equal(rep.status, 'DONE');
});

test('anti-giveup re-arm loop wakes up worker and fails closed on exhaustion', async () => {
  const tmp = mkTmpDir('ledger-squad-rearm-');
  const dbPath = path.join(tmp, '.ledger', 'ledger.db');
  const wt = path.join(tmp, 'wt');
  const fakeHome = path.join(tmp, 'home');
  fs.mkdirSync(fakeHome, { recursive: true });
  initGitRepo(wt);

  const { ledger } = createRoomWithItems(dbPath, {
    items: [
      { code: 'ITEM-1', title: 'Recoverable giveup', owned_paths: ['src/'] },
      { code: 'ITEM-2', title: 'Persistent giveup', owned_paths: ['other/'] },
    ],
  });

  // 1. Exits 0 without report on attempt 1, succeeds on re-arm attempt 2
  const counterFile = path.join(tmp, 'count.txt');
  const recoverScript = writeMockRunner(
    tmp,
    `
    const fs = require('node:fs');
    const c = fs.existsSync(${JSON.stringify(counterFile)}) ? Number(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8')) : 0;
    fs.writeFileSync(${JSON.stringify(counterFile)}, String(c + 1));
    if (c === 0) {
      console.log('Stopping early without report');
      process.exit(0);
    }
    const prompt = fs.readFileSync(process.argv[3], 'utf8');
    if (!prompt.includes('WAKE-UP') || !prompt.includes('KEEP-THIS-BRIEF-42')) {
      console.log('re-arm prompt lost the original brief');
      process.exit(0);
    }
    fs.writeFileSync(process.env.LEDGER_REPORT_PATH, '# Fixed\\n\`\`\`json\\n{"status":"DONE","summary":"finished on rearm"}\\n\`\`\`\\n');
    `
  );
  process.env.LEDGER_MOCK_RUNNER_SCRIPT = recoverScript;

  await squadSpawn({
    dbPath,
    ledgerId: ledger.ledger_id,
    seat: 'w-recover',
    worktree: wt,
    model: 'mock/v1',
    runnerName: 'mock',
    role: 'writer',
    itemRef: 'ITEM-1',
    brief: 'KEEP-THIS-BRIEF-42',
    maxRearms: 2,
    ensureSkill: 'prompt',
    homeDir: fakeHome,
    binPath: BIN_PATH,
  });

  const recRes = await waitForTerminal(dbPath, ledger.ledger_id, 'w-recover');
  assert.equal(recRes.state, 'DONE');
  assert.equal(recRes.rearms, '1/2');

  // 2. Always exits 0 without report -> GIVEUP_NO_REPORT
  const giveupScript = writeMockRunner(tmp, `console.log('no report ever'); process.exit(0);`);
  process.env.LEDGER_MOCK_RUNNER_SCRIPT = giveupScript;

  await squadSpawn({
    dbPath,
    ledgerId: ledger.ledger_id,
    seat: 'w-giveup',
    worktree: wt,
    model: 'mock/v1',
    runnerName: 'mock',
    role: 'writer',
    itemRef: 'ITEM-2',
    maxRearms: 1,
    ensureSkill: 'off',
    homeDir: fakeHome,
    binPath: BIN_PATH,
  });

  const giveupRes = await waitForTerminal(dbPath, ledger.ledger_id, 'w-giveup');
  assert.equal(giveupRes.state, 'GIVEUP_NO_REPORT');
  assert.equal(giveupRes.rearms, '1/1');
});

test('owned_paths scope violation, requires_review handoff, and reviewer self-review guard', async () => {
  const tmp = mkTmpDir('ledger-squad-scope-');
  const dbPath = path.join(tmp, '.ledger', 'ledger.db');
  const wt = path.join(tmp, 'wt');
  const fakeHome = path.join(tmp, 'home');
  fs.mkdirSync(fakeHome, { recursive: true });
  initGitRepo(wt);

  // Create a council room so an independent auditor seat can record reviews
  const storeSetup = new LedgerStore(dbPath);
  let ledger;
  try {
    ledger = storeSetup.createLedger({
      workflow_id: 'wf_council',
      run_id: `run_council_${Date.now()}`,
      name: 'main',
      room_mode: 'council',
      max_seats: 6,
      max_ttl_sec: 3600,
    });
    const planner = storeSetup.joinSeat({
      ledger_id: ledger.ledger_id,
      node_id: 'plan1',
      prefer_role: 'planner',
      ttl_sec: 1800,
    });
    storeSetup.ledgerAddItems({
      ledger_id: ledger.ledger_id,
      seat_secret: planner.seat_secret,
      idempotency_key: 'add-scoped-1',
      items: [
        { code: 'ITEM-1', title: 'Scoped feature', owned_paths: ['src/'], requires_review: true },
      ],
    });
  } finally {
    storeSetup.close();
  }

  // 1. Writer touches out-of-scope file `other/keep.txt` -> SCOPE_VIOLATION
  const badScopeScript = writeMockRunner(
    tmp,
    `
    const fs = require('node:fs');
    const path = require('node:path');
    fs.writeFileSync(path.join(process.cwd(), 'other', 'keep.txt'), 'hacked\\n');
    fs.writeFileSync(process.env.LEDGER_REPORT_PATH, '# Done\\n\`\`\`json\\n{"status":"DONE","summary":"edited other"}\\n\`\`\`\\n');
    `
  );
  process.env.LEDGER_MOCK_RUNNER_SCRIPT = badScopeScript;

  await squadSpawn({
    dbPath,
    ledgerId: ledger.ledger_id,
    seat: 'w-scope',
    worktree: wt,
    model: 'mock/v1',
    runnerName: 'mock',
    role: 'worker',
    itemRef: 'ITEM-1',
    maxRearms: 0,
    ensureSkill: 'off',
    homeDir: fakeHome,
    binPath: BIN_PATH,
  });

  const badRes = await waitForTerminal(dbPath, ledger.ledger_id, 'w-scope');
  assert.equal(badRes.state, 'SCOPE_VIOLATION');

  // 2. Resume with --clean-reset and edit inside src/ + commit cleanly
  const goodScript = writeMockRunner(
    tmp,
    `
    const fs = require('node:fs');
    const path = require('node:path');
    const { spawnSync } = require('node:child_process');
    fs.writeFileSync(path.join(process.cwd(), 'src', 'app.txt'), 'v2\\n');
    spawnSync('git', ['add', 'src/app.txt'], { windowsHide: true, cwd: process.cwd() });
    spawnSync('git', ['commit', '-m', 'update src'], { windowsHide: true, cwd: process.cwd() });
    const sha = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { windowsHide: true, cwd: process.cwd(), encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(process.env.LEDGER_REPORT_PATH, '# Done\\n\`\`\`json\\n' + JSON.stringify({ status: 'DONE', commit_sha: sha, summary: 'updated src' }) + '\\n\`\`\`\\n');
    `
  );
  process.env.LEDGER_MOCK_RUNNER_SCRIPT = goodScript;

  await squadResume({
    dbPath,
    ledgerId: ledger.ledger_id,
    seat: 'w-scope',
    brief: 'Stay inside src/',
    cleanReset: true,
    homeDir: fakeHome,
    binPath: BIN_PATH,
  });

  const goodRes = await waitForTerminal(dbPath, ledger.ledger_id, 'w-scope');
  assert.equal(goodRes.state, 'DONE');
  assert.equal(goodRes.dirty, 0);

  // Item must stay in `doing` with pending_review_sha because requires_review = true
  const store = new LedgerStore(dbPath);
  let pendingSha;
  try {
    const snap = store.ledgerRead({ ledger_id: ledger.ledger_id });
    const item = snap.items.find((it) => it.code === 'ITEM-1');
    assert.equal(item.status, 'doing');
    assert.ok(item.refs && item.refs.pending_review_sha);
    pendingSha = item.refs.pending_review_sha;
  } finally {
    store.close();
  }

  // 3. Self-review by w-scope is forbidden
  await assert.rejects(
    () =>
      squadSpawn({
        dbPath,
        ledgerId: ledger.ledger_id,
        seat: 'w-scope',
        worktree: wt,
        model: 'mock/v1',
        runnerName: 'mock',
        role: 'auditor',
        itemRef: 'ITEM-1',
        ensureSkill: 'off',
        homeDir: fakeHome,
        binPath: BIN_PATH,
      }),
    /self-review forbidden/
  );

  // 4. Separate auditor records approve into ledger_item_review
  const revScript = writeMockRunner(
    tmp,
    `
    const fs = require('node:fs');
    fs.writeFileSync(process.env.LEDGER_REPORT_PATH, '# Review\\n\`\`\`json\\n' + JSON.stringify({ status: 'DONE', commit_sha: ${JSON.stringify(pendingSha)}, review_verdict: 'approve', summary: 'LGTM' }) + '\\n\`\`\`\\n');
    `
  );
  process.env.LEDGER_MOCK_RUNNER_SCRIPT = revScript;

  await squadSpawn({
    dbPath,
    ledgerId: ledger.ledger_id,
    seat: 'rev1',
    worktree: wt,
    model: 'mock/v1',
    runnerName: 'mock',
    role: 'auditor',
    itemRef: 'ITEM-1',
    ensureSkill: 'off',
    homeDir: fakeHome,
    binPath: BIN_PATH,
  });

  const revRes = await waitForTerminal(dbPath, ledger.ledger_id, 'rev1');
  assert.equal(revRes.state, 'DONE');

  // Confirm review synced into log-search as LedgerReview
  const revSearch = squadLogSearch({ dbPath, query: 'LGTM', type: 'LedgerReview' });
  assert.ok(revSearch.hits.length >= 1);
});

test('fallback model retry on 429, fail-fast AUTH_ERROR, and clean squad stop', async () => {
  const tmp = mkTmpDir('ledger-squad-retry-');
  const dbPath = path.join(tmp, '.ledger', 'ledger.db');
  const wt = path.join(tmp, 'wt');
  const fakeHome = path.join(tmp, 'home');
  fs.mkdirSync(fakeHome, { recursive: true });
  initGitRepo(wt);

  const { ledger } = createRoomWithItems(dbPath, {
    items: [
      { code: 'ITEM-1', title: 'Retry 429', owned_paths: ['src/'] },
      { code: 'ITEM-2', title: 'Auth fail', owned_paths: ['other/'] },
    ],
  });

  // 1. 429 on primary model -> retries on fallback model and succeeds
  const retryScript = writeMockRunner(
    tmp,
    `
    const fs = require('node:fs');
    const model = process.argv[2];
    if (model === 'mock/primary') {
      console.error('HTTP 429 rate limit exceeded');
      process.exit(1);
    }
    fs.writeFileSync(process.env.LEDGER_REPORT_PATH, '# OK\\n\`\`\`json\\n{"status":"DONE","summary":"succeeded on fallback"}\\n\`\`\`\\n');
    `
  );
  process.env.LEDGER_MOCK_RUNNER_SCRIPT = retryScript;
  process.env.LEDGER_SQUAD_RETRY_BACKOFF_MS = '30';

  await squadSpawn({
    dbPath,
    ledgerId: ledger.ledger_id,
    seat: 'w-retry',
    worktree: wt,
    model: 'mock/primary',
    fallbackModels: ['mock/fallback'],
    maxRetries: 1,
    runnerName: 'mock',
    role: 'writer',
    itemRef: 'ITEM-1',
    ensureSkill: 'off',
    homeDir: fakeHome,
    binPath: BIN_PATH,
  });
  const retryRes = await waitForTerminal(dbPath, ledger.ledger_id, 'w-retry');
  assert.equal(retryRes.state, 'DONE');

  // 2. 401 AUTH_ERROR fails fast without retry
  const authScript = writeMockRunner(
    tmp,
    `console.error('401 Unauthorized invalid api key'); process.exit(1);`
  );
  process.env.LEDGER_MOCK_RUNNER_SCRIPT = authScript;

  await squadSpawn({
    dbPath,
    ledgerId: ledger.ledger_id,
    seat: 'w-auth',
    worktree: wt,
    model: 'mock/primary',
    fallbackModels: ['mock/fallback'],
    maxRetries: 2,
    runnerName: 'mock',
    role: 'writer',
    itemRef: 'ITEM-2',
    ensureSkill: 'off',
    homeDir: fakeHome,
    binPath: BIN_PATH,
  });
  const authRes = await waitForTerminal(dbPath, ledger.ledger_id, 'w-auth');
  assert.equal(authRes.state, 'FAILED_AUTH');

  // 3. Long-running observer stopped cleanly via squadStop
  const sleepScript = writeMockRunner(
    tmp,
    `setInterval(() => console.log('tick'), 1000);`
  );
  process.env.LEDGER_MOCK_RUNNER_SCRIPT = sleepScript;

  await squadSpawn({
    dbPath,
    ledgerId: ledger.ledger_id,
    seat: 'obs-sleep',
    worktree: wt,
    model: 'mock/primary',
    runnerName: 'mock',
    role: 'observer',
    ensureSkill: 'off',
    homeDir: fakeHome,
    binPath: BIN_PATH,
  });
  const stopped = await squadStop({
    dbPath,
    ledgerId: ledger.ledger_id,
    seat: 'obs-sleep',
    graceSec: 1,
    releaseSeat: true,
  });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.state, 'STOPPED');
});

test('non-git workspace fails without --allow-non-git and succeeds with --allow-non-git', async () => {
  const tmp = mkTmpDir('ledger-squad-nongit-');
  const dbPath = path.join(tmp, '.ledger', 'ledger.db');
  const ws = path.join(tmp, 'research-notes');
  const fakeHome = path.join(tmp, 'home');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });

  const { ledger } = createRoomWithItems(dbPath, {
    items: [{ code: 'ITEM-1', title: 'Write chapter 1' }],
  });

  const mockScript = writeMockRunner(
    tmp,
    `
    const fs = require('node:fs');
    const path = require('node:path');
    fs.writeFileSync(path.join(process.cwd(), 'ch01.md'), '# Chapter 1\\nContent\\n');
    fs.writeFileSync(process.env.LEDGER_REPORT_PATH, '# Chapter 1 Report\\n\`\`\`json\\n{"status":"DONE","summary":"wrote ch01.md"}\\n\`\`\`\\n');
    `
  );
  process.env.LEDGER_MOCK_RUNNER_SCRIPT = mockScript;

  // Without allowNonGit -> rejected
  await assert.rejects(
    () =>
      squadSpawn({
        dbPath,
        ledgerId: ledger.ledger_id,
        seat: 'researcher-1',
        worktree: ws,
        model: 'mock/v1',
        runnerName: 'mock',
        role: 'worker',
        itemRef: 'ITEM-1',
        ensureSkill: 'off',
        homeDir: fakeHome,
        binPath: BIN_PATH,
      }),
    /not a git worktree/
  );

  // With allowNonGit -> succeeds, updates item to done, indexes report in log-search
  await squadSpawn({
    dbPath,
    ledgerId: ledger.ledger_id,
    seat: 'researcher-1',
    worktree: ws,
    model: 'mock/v1',
    runnerName: 'mock',
    role: 'worker',
    itemRef: 'ITEM-1',
    allowNonGit: true,
    ensureSkill: 'off',
    homeDir: fakeHome,
    binPath: BIN_PATH,
  });

  const res = await waitForTerminal(dbPath, ledger.ledger_id, 'researcher-1');
  assert.equal(res.state, 'DONE');
  assert.equal(fs.existsSync(path.join(ws, 'ch01.md')), true);

  const search = squadLogSearch({ dbPath, query: 'ch01' });
  assert.ok(search.hits.length >= 1);
});

test('supervisor auto-harvests report and verdict from final NDJSON assistant message without out-of-worktree writes', async () => {
  const tmp = mkTmpDir('ledger-squad-harvest-');
  const dbPath = path.join(tmp, '.ledger', 'ledger.db');
  const wt = path.join(tmp, 'wt');
  const fakeHome = path.join(tmp, 'home');
  fs.mkdirSync(fakeHome, { recursive: true });
  initGitRepo(wt);

  const { ledger } = createRoomWithItems(dbPath, {
    items: [{ code: 'ITEM-1', title: 'Emit report in final message', owned_paths: ['src/'] }],
  });

  // Worker writes ZERO report files; emits markdown + JSON verdict in NDJSON text event
  const harvestScript = writeMockRunner(
    tmp,
    `
    const finalMsg = '# Final Report\\n\\nAll checks verified.\\n\\n\`\`\`json\\n{"status":"DONE","commit_sha":null,"summary":"harvested from stdout NDJSON","evidence":["cargo test ok"]}\\n\`\`\`';
    console.log(JSON.stringify({ type: 'text', part: { type: 'text', text: finalMsg } }));
    `
  );
  process.env.LEDGER_MOCK_RUNNER_SCRIPT = harvestScript;

  await squadSpawn({
    dbPath,
    ledgerId: ledger.ledger_id,
    seat: 'w-harvest',
    worktree: wt,
    model: 'mock/v1',
    runnerName: 'mock',
    role: 'writer',
    itemRef: 'ITEM-1',
    maxRearms: 0,
    ensureSkill: 'off',
    homeDir: fakeHome,
    binPath: BIN_PATH,
  });

  const res = await waitForTerminal(dbPath, ledger.ledger_id, 'w-harvest');
  assert.equal(res.state, 'DONE');
  assert.equal(res.dirty, 0);

  const rep = squadReport({ dbPath, seat: 'w-harvest' });
  assert.equal(rep.status, 'DONE');
  assert.equal(rep.verdict.summary, 'harvested from stdout NDJSON');

  const search = squadLogSearch({ dbPath, query: 'harvested', type: 'ReportRecorded' });
  assert.ok(search.hits.length >= 1);
});

test('multi-item --items batch assigns all items under strict assigned scope, guards premature DONE, supports resume after anchor done and --add-items', async () => {
  const tmp = mkTmpDir('ledger-squad-multi-');
  const dbPath = path.join(tmp, '.ledger', 'ledger.db');
  const ws = path.join(tmp, 'research-batch');
  const fakeHome = path.join(tmp, 'home');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });

  const { ledger } = createRoomWithItems(dbPath, {
    items: [
      { title: 'Author 1' },
      { title: 'Author 2' },
      { title: 'Author 3' },
      { title: 'Author 4 (unassigned)' },
    ],
  });

  // Attempt 1: finishes only ITEM-001 (using env vars LEDGER_DB/LEDGER_ID/LEDGER_SEAT_SECRET without --db/--ledger/--secret)
  // and tries to mutate unassigned ITEM-004 (must be denied!) then prematurely declares DONE.
  // Attempt 2 (re-arm): finishes ITEM-002 and ITEM-003 and declares DONE.
  const counterFile = path.join(tmp, 'attempt.txt');
  const multiScript = writeMockRunner(
    tmp,
    `
    const fs = require('node:fs');
    const { spawnSync } = require('node:child_process');
    const counterPath = ${JSON.stringify(counterFile)};
    const binPath = ${JSON.stringify(BIN_PATH)};
    const attempt = fs.existsSync(counterPath) ? Number(fs.readFileSync(counterPath, 'utf8')) + 1 : 1;
    fs.writeFileSync(counterPath, String(attempt));

    const runLedger = (args) =>
      spawnSync(process.execPath, [binPath, ...args], {
        env: process.env,
        encoding: 'utf8',
        windowsHide: true,
      });

    const markDone = (code, keyPrefix) => {
      const got = JSON.parse(runLedger(['item', 'get', '--item', code]).stdout).item;
      let ver = got.version;
      if (got.status === 'todo') {
        const r1 = runLedger([
          'item', 'update', '--item', got.item_id, '--key', keyPrefix + '-doing',
          '--json', JSON.stringify({ expected_version: ver, set: { status: 'doing' } }),
        ]);
        if (r1.status !== 0) throw new Error('doing failed ' + code + ': ' + r1.stderr);
        ver = JSON.parse(r1.stdout).item.version;
      }
      const r2 = runLedger([
        'item', 'update', '--item', got.item_id, '--key', keyPrefix + '-done',
        '--json', JSON.stringify({ expected_version: ver, set: { status: 'done' } }),
      ]);
      if (r2.status !== 0) throw new Error('done failed ' + code + ': ' + r2.stderr);
    };

    if (attempt === 1) {
      // Verify strict assigned scope: unassigned ITEM-004 must be rejected with permission_denied
      const item4 = JSON.parse(runLedger(['item', 'get', '--item', 'ITEM-004']).stdout).item;
      const bad = runLedger([
        'item', 'update', '--item', item4.item_id, '--key', 'forbidden-4',
        '--json', JSON.stringify({ expected_version: item4.version, set: { status: 'doing' } }),
      ]);
      if (bad.status === 0 || !bad.stderr.includes('permission_denied')) {
        throw new Error('expected ITEM-004 permission_denied, got status=' + bad.status + ' stderr=' + bad.stderr);
      }
      markDone('ITEM-001', 'a1-i1');
      console.log(JSON.stringify({ type: 'text', part: { type: 'text', text: '# Premature\\n\\n\`\`\`json\\n{"status":"DONE","summary":"only finished ITEM-001"}\\n\`\`\`' } }));
    } else if (attempt === 2) {
      markDone('ITEM-002', 'a2-i2');
      markDone('ITEM-003', 'a2-i3');
      console.log(JSON.stringify({ type: 'text', part: { type: 'text', text: '# Complete\\n\\n\`\`\`json\\n{"status":"DONE","summary":"finished ITEM-001..ITEM-003"}\\n\`\`\`' } }));
    } else {
      markDone('ITEM-004', 'a3-i4');
      console.log(JSON.stringify({ type: 'text', part: { type: 'text', text: '# Extended\\n\\n\`\`\`json\\n{"status":"DONE","summary":"finished added ITEM-004"}\\n\`\`\`' } }));
    }
    `
  );
  process.env.LEDGER_MOCK_RUNNER_SCRIPT = multiScript;

  const spawned = await squadSpawn({
    dbPath,
    ledgerId: ledger.ledger_id,
    seat: 'w-batch',
    worktree: ws,
    model: 'mock/v1',
    runnerName: 'mock',
    role: 'worker',
    itemsRef: 'ITEM-001..ITEM-003',
    allowNonGit: true,
    maxRearms: 2,
    ensureSkill: 'off',
    homeDir: fakeHome,
    binPath: BIN_PATH,
  });
  assert.deepEqual(spawned.items, ['ITEM-001', 'ITEM-002', 'ITEM-003']);

  const res = await waitForTerminal(dbPath, ledger.ledger_id, 'w-batch', 20000);
  assert.equal(res.state, 'DONE');
  assert.equal(res.rearms, '1/2');
  assert.equal(res.items_done, 3);
  assert.equal(res.items_total, 3);
  assert.match(res.item, /^3\/3 done/);

  // Resuming when all 3 items are done must be rejected
  await assert.rejects(
    () =>
      squadResume({
        dbPath,
        ledgerId: ledger.ledger_id,
        seat: 'w-batch',
        homeDir: fakeHome,
        binPath: BIN_PATH,
      }),
    /all 3 bound items are already done/
  );

  // Resuming with --add-items ITEM-004 extends the assigned batch and completes it
  const resumed = await squadResume({
    dbPath,
    ledgerId: ledger.ledger_id,
    seat: 'w-batch',
    addItemsRef: 'ITEM-004',
    homeDir: fakeHome,
    binPath: BIN_PATH,
  });
  assert.deepEqual(resumed.items, ['ITEM-001', 'ITEM-002', 'ITEM-003', 'ITEM-004']);
  const res2 = await waitForTerminal(dbPath, ledger.ledger_id, 'w-batch', 20000);
  assert.equal(res2.state, 'DONE');
  assert.equal(res2.items_done, 4);
  assert.equal(res2.items_total, 4);
});

test('CLI strips UTF-8 BOM from JSON files and runs --help without creating .ledger', () => {
  const tmp = mkTmpDir('ledger-cli-bom-');
  const dbPath = path.join(tmp, 'sub', 'ledger.db');
  const emptyCwd = path.join(tmp, 'clean-cwd');
  fs.mkdirSync(emptyCwd, { recursive: true });

  // --help with unknown group or leading flags must not create .ledger in cwd
  const helpRes = spawnSync(process.execPath, [BIN_PATH, '--db', dbPath, '--help'], {
    cwd: emptyCwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(helpRes.status, 0);
  assert.equal(fs.existsSync(path.join(emptyCwd, '.ledger')), false);
  assert.equal(fs.existsSync(dbPath), false);

  // UTF-8 BOM in --columns-file is accepted cleanly
  const bomColsPath = path.join(tmp, 'cols-bom.json');
  fs.writeFileSync(
    bomColsPath,
    '\uFEFF[{"key":"author","label":"Author","type":"text","description":"Author name"}]',
    'utf8'
  );
  const createRes = spawnSync(
    process.execPath,
    [
      BIN_PATH,
      'room',
      'create',
      '--db',
      dbPath,
      '--workflow',
      'wf-bom',
      '--run',
      'r1',
      '--columns-file',
      bomColsPath,
    ],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(createRes.status, 0, createRes.stderr);
  const created = JSON.parse(createRes.stdout);
  assert.ok(created.ledger_id);
});




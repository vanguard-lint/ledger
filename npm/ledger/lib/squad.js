'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { spawn, spawnSync } = require('node:child_process');
const { LedgerStore } = require('./store');
const { generateUlid } = require('./ulid');
const { ERROR_CODES, LedgerError } = require('./validation');
const { getBundledSkillPayload, installSkill, readLocalMeta } = require('./skill');
const { getRunner } = require('./runners');
const {
  openLogJournal,
  createLogSearch,
  redactSecrets,
  redactDeep,
  syncLedgerToJournal,
  toolDescriptions,
} = require('./log-search');
const {
  stripAnsi,
  validateReportPath,
  parseReportVerdict,
  readReportFile,
  composePrompt,
  composeRearmPrompt,
  composeWindDownPrompt,
} = require('./squad-report');

const ROOM_SCOPED_ROLES = new Set(['leader', 'observer', 'planner']);
const REVIEW_ROLES = new Set(['reviewer', 'auditor', 'judge']);

function squadDirs(dbPath) {
  const absDb = path.resolve(dbPath);
  const ledgerDir = path.dirname(absDb);
  const root = path.join(ledgerDir, 'squad');
  return {
    dbPath: absDb,
    root,
    eventsDbPath: path.join(root, 'events.sqlite'),
    stateDir: path.join(root, 'state'),
    secretsDir: path.join(root, 'secrets'),
    promptsDir: path.join(root, 'prompts'),
    reportsDir: path.join(root, 'reports'),
    logsDir: path.join(root, 'logs'),
  };
}

function ensureSquadDirs(dirs) {
  for (const d of [
    dirs.root,
    dirs.stateDir,
    dirs.secretsDir,
    dirs.promptsDir,
    dirs.reportsDir,
    dirs.logsDir,
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const payload = JSON.stringify(data, null, 2) + '\n';
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, payload, 'utf8');
  for (let i = 0; i < 6; i++) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') && i < 5) {
        const until = Date.now() + 15 * (i + 1);
        while (Date.now() < until) {
          // brief sync wait for Windows file lock release
        }
        continue;
      }
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
      fs.writeFileSync(filePath, payload, 'utf8');
      return;
    }
  }
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function killProcessTree(pid, pgid, graceMs = 5000) {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false;
  if (!isPidAlive(pid)) return false;

  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return true;
  }

  const target = Number.isInteger(pgid) && pgid > 1 && pgid !== process.pid ? -pgid : pid;
  try {
    process.kill(target, 'SIGTERM');
  } catch {
    // ignore if already exited
  }
  const deadline = Date.now() + Math.max(100, graceMs);
  while (Date.now() < deadline && isPidAlive(pid)) {
    await sleep(100);
  }
  if (isPidAlive(pid)) {
    try {
      process.kill(target, 'SIGKILL');
    } catch {
      // ignore
    }
  }
  return true;
}

function runGit(worktree, args) {
  const res = spawnSync('git', ['-C', worktree, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  return {
    ok: res.status === 0,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
  };
}

function getGitInfo(worktree) {
  if (!fs.existsSync(path.join(worktree, '.git'))) {
    return { isRepo: false, branch: null, headSha: null, dirtyFiles: [] };
  }
  const inside = runGit(worktree, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout !== 'true') {
    return { isRepo: false, branch: null, headSha: null, dirtyFiles: [] };
  }
  const branch = runGit(worktree, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout || null;
  const headSha = runGit(worktree, ['rev-parse', '--short', 'HEAD']).stdout || null;
  const statusOut = runGit(worktree, ['status', '--porcelain']).stdout;
  const dirtyFiles = statusOut
    ? statusOut
        .split(/\r?\n/)
        .map((l) => l.slice(3).trim())
        .filter(Boolean)
    : [];
  return { isRepo: true, branch, headSha, dirtyFiles };
}

function getChangedFilesSince(worktree, baseSha) {
  const changed = new Set();
  if (baseSha) {
    const diff = runGit(worktree, ['diff', '--name-only', `${baseSha}..HEAD`]);
    if (diff.ok && diff.stdout) {
      for (const f of diff.stdout.split(/\r?\n/).filter(Boolean)) changed.add(f.trim());
    }
  }
  const wt = getGitInfo(worktree);
  for (const f of wt.dirtyFiles) changed.add(f);
  return [...changed];
}

function normRelPath(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/\*\*$/, '')
    .replace(/\/+$/, '');
}

function pathMatchesOwned(filePath, ownedPaths) {
  if (!ownedPaths || ownedPaths.length === 0) return true;
  const f = normRelPath(filePath);
  for (const raw of ownedPaths) {
    const o = normRelPath(raw);
    if (!o) continue;
    if (f === o || f.startsWith(`${o}/`)) return true;
  }
  return false;
}

function ownedPathsOverlap(pathsA, pathsB) {
  if (!pathsA || !pathsA.length || !pathsB || !pathsB.length) return false;
  for (const a of pathsA) {
    for (const b of pathsB) {
      if (pathMatchesOwned(a, [b]) || pathMatchesOwned(b, [a])) return true;
    }
  }
  return false;
}

function parseEnvFile(envFilePath) {
  if (!envFilePath) return {};
  const abs = path.resolve(envFilePath);
  if (!fs.existsSync(abs)) {
    throw new LedgerError(ERROR_CODES.NOT_FOUND, `env file not found: ${abs}`);
  }
  const out = {};
  const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function checkBinaryAvailable(binary) {
  if (path.isAbsolute(binary)) return fs.existsSync(binary);
  const cmd = process.platform === 'win32' ? 'where' : 'which';
  const res = spawnSync(cmd, [binary], { stdio: 'ignore', windowsHide: true });
  return res.status === 0;
}

async function ensureLedgerSkill({ worktree, mode = 'auto', homeDir = os.homedir() }) {
  const m = String(mode || 'auto').toLowerCase();
  if (m === 'off') return { source: 'off', fallbackText: null };

  const projectSkill = path.join(worktree, '.agents', 'skills', 'ledger', 'SKILL.md');
  if (fs.existsSync(projectSkill)) {
    return { source: 'project', fallbackText: null };
  }

  const bundled = getBundledSkillPayload();
  if (m !== 'prompt') {
    const userDir = path.join(homeDir, '.agents', 'skills', 'ledger');
    const userSkill = path.join(userDir, 'SKILL.md');
    const meta = readLocalMeta(userDir);
    if (fs.existsSync(userSkill) && meta && meta.skill_digest === bundled.skill_digest) {
      return { source: 'user_existing', fallbackText: null };
    }
    try {
      await installSkill({
        globalScope: true,
        agents: 'agents',
        source: 'bundled',
        homeDir,
      });
      return { source: 'user_installed', fallbackText: null };
    } catch {
      // Fallback to Layer 5 prompt injection if $HOME is read-only
    }
  }

  const compact = [
    'Key `ledger` CLI commands:',
    '- `ledger room summary --ledger <id>`',
    '- `ledger item get --ledger <id> --item <code>`',
    '- `ledger item update --ledger <id> --secret "$LEDGER_SEAT_SECRET" --key <idem> --item <code> --json \'{"status":"doing","note":"..."}\'`',
    '- `ledger msg send --ledger <id> --secret "$LEDGER_SEAT_SECRET" --to leader --kind decision --item <code> --body "..."`',
    '- `ledger squad log search --query "<FTS5>"` / `describe` / `query` / `append`',
  ].join('\n');
  return { source: 'prompt_injected', fallbackText: compact };
}

function appendJournalEvent(dirs, event) {
  const journal = openLogJournal(dirs.eventsDbPath);
  try {
    return journal.append(redactDeep(event), { recordedAt: Date.now() });
  } finally {
    journal.close();
  }
}

/** Supervisor-side journaling: a busy or failing event log must never take the worker down. */
function tryJournal(dirs, st, event) {
  try {
    return appendJournalEvent(dirs, event);
  } catch (err) {
    st.journal_errors = (st.journal_errors || 0) + 1;
    st.last_journal_error = err.message;
    return null;
  }
}

/** Required columns are accepted from `ext` or, since models often flatten it, from the verdict's top level. */
function verdictExt(verdict, requiredColumns) {
  const ext = {};
  for (const key of requiredColumns || []) {
    if (verdict && verdict.raw && verdict.raw[key] !== undefined) ext[key] = verdict.raw[key];
  }
  return { ...ext, ...((verdict && verdict.ext) || {}) };
}

const clipText = (text, max) => {
  const t = String(text || '').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
};

const canCommit = (st) => st.is_git_repo && !['reviewer', 'auditor', 'judge', 'observer'].includes(st.role);

const turnLimits = (st) => ({
  maxRuntimeSec: st.max_runtime_sec,
  idleMaxSec: st.idle_max_sec,
  canCommit: canCommit(st),
});

/** Default: 3 min, or none when turns are too short to spare it. An explicit value may use at most half the turn. */
function resolveWindDownSec(value, maxRuntimeSec) {
  if (value === null || value === undefined) return maxRuntimeSec >= 900 ? 180 : 0;
  const sec = Number(value);
  if (!Number.isFinite(sec) || sec < 0) {
    throw new LedgerError(ERROR_CODES.INVALID_INPUT, '--wind-down must be a number of seconds >= 0');
  }
  return Math.min(sec, Math.floor(maxRuntimeSec / 2));
}

/** What the next turn needs if the model session is gone: commits, the worker's own handoff, and its notes. */
function buildHandoff(dirs, st) {
  const parts = [];
  if (st.is_git_repo && st.base_sha) {
    const log = runGit(st.worktree, ['log', '--oneline', '-n', '10', `${st.base_sha}..HEAD`]);
    if (log.ok && log.stdout) parts.push(`Commits so far:\n${log.stdout}`);
  }
  if (st.handoff) parts.push(`Handoff note:\n${st.handoff}`);
  else if (st.last_messages && st.last_messages.length) {
    parts.push(`Last messages before the turn ended:\n${st.last_messages.join('\n---\n')}`);
  }
  try {
    const journal = openLogJournal(dirs.eventsDbPath);
    try {
      // Notes without an item code count only when written during this run: a seat may serve several items.
      const rows = journal.db
        .prepare(
          `SELECT event FROM events
           WHERE type = 'MemoryNote'
             AND json_extract(event, '$.ledger_id') = ? AND json_extract(event, '$.seat') = ?
             AND (json_extract(event, '$.item_code') = ?
                  OR (json_extract(event, '$.item_code') IS NULL AND recorded_at >= ?))
           ORDER BY position DESC LIMIT 5`
        )
        .all(st.ledger_id, st.seat, st.item_code || '', Date.parse(st.started_at) || 0);
      const notes = rows.reverse().map((row) => {
        const { type: _t, ledger_id: _l, seat: _s, item_code: _i, ...data } = JSON.parse(row.event);
        return `- ${clipText(typeof data.text === 'string' ? data.text : JSON.stringify(data), 800)}`;
      });
      if (notes.length) parts.push(`Your recent notes:\n${notes.join('\n')}`);
    } finally {
      journal.close();
    }
  } catch {
    // Notes are optional; an unreadable event log must not block the next turn.
  }
  return redactSecrets(parts.join('\n\n'));
}

function syncMemoryFromLedger(dirs) {
  const journal = openLogJournal(dirs.eventsDbPath);
  try {
    return syncLedgerToJournal(journal, dirs.dbPath);
  } finally {
    journal.close();
  }
}

function listAllStates(dirs, ledgerId) {
  if (!fs.existsSync(dirs.stateDir)) return [];
  const files = fs.readdirSync(dirs.stateDir).filter((f) => f.endsWith('.json'));
  const states = [];
  for (const f of files) {
    const st = readJsonSafe(path.join(dirs.stateDir, f));
    if (!st) continue;
    if (ledgerId && st.ledger_id !== ledgerId) continue;
    states.push(st);
  }
  return states;
}

function isStateLive(st) {
  if (!st) return false;
  if (st.state !== 'RUNNING' && st.state !== 'IDLE_WARN' && st.state !== 'REARMING') {
    return false;
  }
  return isPidAlive(st.worker_pid) || isPidAlive(st.supervisor_pid);
}

function resolveItem(store, ledgerId, itemRef) {
  const snap = store.ledgerRead({ ledger_id: ledgerId, include_archived: false });
  const item = snap.items.find((it) => it.code === itemRef || it.item_id === itemRef);
  if (!item) {
    throw new LedgerError(ERROR_CODES.NOT_FOUND, `item not found in ledger ${ledgerId}: ${itemRef}`);
  }
  return { snap, item };
}

function resolveItemRefs(snap, ledgerId, itemRef, itemsRef) {
  const rawTokens = [];
  const pushTokens = (val) => {
    if (!val) return;
    if (Array.isArray(val)) {
      for (const entry of val) pushTokens(entry);
      return;
    }
    for (const tok of String(val).split(',')) {
      const trimmed = tok.trim();
      if (trimmed) rawTokens.push(trimmed);
    }
  };
  pushTokens(itemRef);
  pushTokens(itemsRef);
  if (rawTokens.length === 0) return [];

  const resolved = [];
  const seen = new Set();
  const addItem = (it) => {
    if (!seen.has(it.item_id)) {
      seen.add(it.item_id);
      resolved.push(it);
    }
  };

  for (const token of rawTokens) {
    const rangeMatch = token.match(/^([A-Za-z][A-Za-z0-9_-]*?)-(\d+)\.\.(?:([A-Za-z][A-Za-z0-9_-]*?)-)?(\d+)$/);
    if (rangeMatch) {
      const prefix = rangeMatch[1];
      const endPrefix = rangeMatch[3] || prefix;
      if (endPrefix !== prefix) {
        throw new LedgerError(
          ERROR_CODES.INVALID_INPUT,
          `mismatched item range prefixes in "${token}"`
        );
      }
      const start = Number(rangeMatch[2]);
      const end = Number(rangeMatch[4]);
      if (end < start) {
        throw new LedgerError(
          ERROR_CODES.INVALID_INPUT,
          `invalid item range "${token}": end must be >= start`
        );
      }
      const prefixRe = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d+)$`);
      const matched = [];
      for (const it of snap.items) {
        const m = String(it.code || '').match(prefixRe);
        if (!m) continue;
        const num = Number(m[1]);
        if (num >= start && num <= end) matched.push({ num, item: it });
      }
      if (matched.length === 0) {
        throw new LedgerError(
          ERROR_CODES.NOT_FOUND,
          `no items matched range "${token}" in ledger ${ledgerId}`
        );
      }
      matched.sort((a, b) => a.num - b.num);
      for (const entry of matched) addItem(entry.item);
      continue;
    }

    const item = snap.items.find((it) => it.code === token || it.item_id === token);
    if (!item) {
      throw new LedgerError(ERROR_CODES.NOT_FOUND, `item not found in ledger ${ledgerId}: ${token}`);
    }
    addItem(item);
  }
  return resolved;
}

async function squadSpawn(opts) {
  const {
    dbPath,
    ledgerId,
    seat,
    worktree,
    model,
    runnerName = 'opencode',
    role = 'worker',
    ttlSec = 1800,
    itemRef = null,
    itemsRef = null,
    brief = '',
    promptFile = null,
    envFile = null,
    requireEnv = [],
    fallbackModels = [],
    maxRetries = 2,
    maxRearms = 2,
    ensureSkill = 'auto',
    idleMaxSec = 900,
    maxRuntimeSec = 3600,
    windDownSec = null,
    allowNonGit = false,
    isolatedTarget = false,
    releaseSeatOnExit = false,
    outputFormat = 'json',
    homeDir = os.homedir(),
    binPath = path.resolve(__dirname, '..', 'bin', 'ledger.js'),
  } = opts;

  if (!ledgerId) throw new LedgerError(ERROR_CODES.INVALID_INPUT, '--ledger is required');
  if (!seat) throw new LedgerError(ERROR_CODES.INVALID_INPUT, '--seat is required');
  if (!worktree) throw new LedgerError(ERROR_CODES.INVALID_INPUT, '--worktree is required');
  if (!model) throw new LedgerError(ERROR_CODES.INVALID_INPUT, '--model is required');

  const maxRuntime = Number(maxRuntimeSec) || 3600;
  const idleMax = Number(idleMaxSec) || 900;
  const windDown = resolveWindDownSec(windDownSec, maxRuntime);

  const absWorktree = path.resolve(worktree);
  if (!fs.existsSync(absWorktree)) {
    throw new LedgerError(ERROR_CODES.NOT_FOUND, `worktree does not exist: ${absWorktree}`);
  }
  const git = getGitInfo(absWorktree);
  if (!git.isRepo && !allowNonGit) {
    throw new LedgerError(
      ERROR_CODES.INVALID_INPUT,
      `not a git worktree: ${absWorktree} (pass --allow-non-git for non-git research/writing workspaces)`
    );
  }

  const runner = getRunner(runnerName);
  if (!checkBinaryAvailable(runner.binary)) {
    throw new LedgerError(
      ERROR_CODES.INVALID_INPUT,
      `runner binary "${runner.binary}" is not executable in PATH`
    );
  }

  // Validate --env-file & --require-env fail-closed
  const envFromFile = parseEnvFile(envFile);
  for (const key of requireEnv) {
    const val = envFromFile[key] ?? process.env[key];
    if (!val || !String(val).trim()) {
      throw new LedgerError(
        ERROR_CODES.INVALID_INPUT,
        `required environment variable missing or empty: ${key}`
      );
    }
  }

  const dirs = squadDirs(dbPath);
  ensureSquadDirs(dirs);

  // Check worktree exclusivity
  const existingStates = listAllStates(dirs, ledgerId);
  for (const st of existingStates) {
    if (st.seat !== seat && isStateLive(st) && path.resolve(st.worktree) === absWorktree) {
      throw new LedgerError(
        ERROR_CODES.CONFLICT,
        `worktree ${absWorktree} is already owned by live seat "${st.seat}"`
      );
    }
    if (st.seat === seat && isStateLive(st)) {
      throw new LedgerError(
        ERROR_CODES.CONFLICT,
        `seat "${seat}" already has a live worker (pid=${st.worker_pid || st.supervisor_pid})`
      );
    }
  }

  // Open LedgerStore & enforce 6 ledger.db bindings
  const store = new LedgerStore(dirs.dbPath);
  let seatSecret;
  let seatRecord;
  let boundItem = null;
  let boundItems = [];
  let allOwnedPaths = [];
  let requiredColumns = [];
  let unreadMessages = [];
  let roomSummaryText = '';

  try {
    const snap = store.ledgerRead({ ledger_id: ledgerId, include_archived: false });
    if (snap.ledger.status !== 'open') {
      throw new LedgerError(
        ERROR_CODES.LEDGER_CLOSED,
        `cannot spawn squad seat: ledger ${ledgerId} is closed`
      );
    }

    const isRoomScoped = ROOM_SCOPED_ROLES.has(role);
    boundItems = resolveItemRefs(snap, ledgerId, itemRef, itemsRef);
    if (!isRoomScoped && boundItems.length === 0) {
      throw new LedgerError(
        ERROR_CODES.INVALID_INPUT,
        `--item is required (or --items) for execution role "${role}" (only leader/observer may spawn at room scope)`
      );
    }

    let unfinishedItems = [];
    if (boundItems.length > 0) {
      unfinishedItems = boundItems.filter((it) => it.status !== 'done');
      if (unfinishedItems.length === 0) {
        throw new LedgerError(
          ERROR_CODES.CONFLICT,
          boundItems.length === 1
            ? `item ${boundItems[0].code} is already done; cannot spawn worker`
            : `all ${boundItems.length} bound items are already done; cannot spawn worker`
        );
      }
      boundItem = unfinishedItems[0];

      const ownedSet = new Set();
      for (const it of unfinishedItems) {
        // Check blocked_by
        const blockers = Array.isArray(it.blocked_by) ? it.blocked_by : [];
        const unmet = [];
        for (const b of blockers) {
          const target = snap.items.find((x) => x.code === b || x.item_id === b);
          if (!target || target.status !== 'done') unmet.push(b);
        }
        if (unmet.length > 0) {
          throw new LedgerError(
            ERROR_CODES.CONFLICT,
            `item ${it.code} is blocked by unfinished item(s): ${unmet.join(', ')}`
          );
        }

        if (REVIEW_ROLES.has(role)) {
          if (it.assignee_node_id && it.assignee_node_id === seat) {
            throw new LedgerError(
              ERROR_CODES.FORBIDDEN,
              `self-review forbidden: seat "${seat}" is the assignee of ${it.code}`
            );
          }
        } else {
          if (it.assignee_node_id && it.assignee_node_id !== seat) {
            throw new LedgerError(
              ERROR_CODES.CONFLICT,
              `item ${it.code} is assigned to "${it.assignee_node_id}", not "${seat}"; retry with --seat ${it.assignee_node_id}, or have the leader set.assignee_node_id with "ledger item update"`
            );
          }
          for (const p of Array.isArray(it.owned_paths) ? it.owned_paths : []) {
            ownedSet.add(p);
          }
        }
      }

      allOwnedPaths = [...ownedSet];
      if (!REVIEW_ROLES.has(role)) {
        // Check max_wip_per_node
        if (snap.ledger.max_wip_per_node) {
          const doingCount = snap.items.filter(
            (it) =>
              it.assignee_node_id === seat &&
              it.status === 'doing' &&
              it.item_id !== boundItem.item_id
          ).length;
          if (doingCount >= snap.ledger.max_wip_per_node) {
            throw new LedgerError(
              ERROR_CODES.CONFLICT,
              `seat "${seat}" reached max_wip_per_node (${snap.ledger.max_wip_per_node})`
            );
          }
        }
        // Check owned_paths overlap with other RUNNING seats
        if (allOwnedPaths.length > 0) {
          for (const st of existingStates) {
            if (st.seat === seat || !isStateLive(st)) continue;
            if (ownedPathsOverlap(allOwnedPaths, st.owned_paths || [])) {
              throw new LedgerError(
                ERROR_CODES.CONFLICT,
                `owned_paths overlap between ${boundItem.code} and live seat "${st.seat}"`
              );
            }
          }
        }
      }

      requiredColumns = (snap.columns || [])
        .filter((c) => !c.deprecated_at && c.required_for_done)
        .map((c) => c.key);
    }

    // Seat join or reuse (map squad role -> ledger room_mode role cleanly)
    const seatPreferRole =
      snap.ledger.room_mode === 'council'
        ? role
        : snap.ledger.room_mode === 'team'
          ? 'worker'
          : role === 'leader'
            ? 'leader'
            : 'worker';
    const secretFile = path.join(dirs.secretsDir, `${seat}.secret`);
    const activeSeats = store.listSeats(ledgerId, { include_released: false });
    const activeSeat = activeSeats.find((s) => s.node_id === seat);
    if (activeSeat && fs.existsSync(secretFile)) {
      seatSecret = fs.readFileSync(secretFile, 'utf8').trim();
      seatRecord = activeSeat;
      try {
        store.renewSeat({ ledger_id: ledgerId, seat_secret: seatSecret, ttl_sec: ttlSec });
      } catch {
        const joined = store.joinSeat({
          ledger_id: ledgerId,
          node_id: seat,
          prefer_role: seatPreferRole,
          ttl_sec: ttlSec,
        });
        seatSecret = joined.seat_secret;
        seatRecord = joined;
        fs.writeFileSync(secretFile, seatSecret, { mode: 0o600 });
      }
    } else {
      const joined = store.joinSeat({
        ledger_id: ledgerId,
        node_id: seat,
        prefer_role: seatPreferRole,
        ttl_sec: ttlSec,
      });
      seatSecret = joined.seat_secret;
      seatRecord = joined;
      fs.writeFileSync(secretFile, seatSecret, { mode: 0o600 });
    }

    // Auto-assign all unfinished bound items to seat (so strict update_scope: assigned works
    // for multi-item batches), and move the first unfinished item todo -> doing.
    if (boundItems.length > 0 && !REVIEW_ROLES.has(role)) {
      const updatedById = new Map();
      for (const it of unfinishedItems) {
        const isFirst = boundItem && it.item_id === boundItem.item_id;
        const setObj = {};
        if (!it.assignee_node_id) setObj.assignee_node_id = seat;
        if (isFirst && it.status === 'todo') setObj.status = 'doing';
        if (Object.keys(setObj).length > 0) {
          const updated = store.ledgerUpdateItem({
            ledger_id: ledgerId,
            actor: { type: 'system', id: 'squad' },
            idempotency_key: `squad-claim-${seat}-${it.code}-${Date.now()}`,
            item_id: it.item_id,
            expected_version: it.version,
            set: setObj,
            note: `claimed by squad spawn (${seat})`,
          });
          updatedById.set(it.item_id, updated.item);
        }
      }
      if (updatedById.size > 0) {
        boundItems = boundItems.map((it) => updatedById.get(it.item_id) || it);
        if (boundItem && updatedById.has(boundItem.item_id)) {
          boundItem = updatedById.get(boundItem.item_id);
        }
      }
    }

    // Unread inbox messages for this seat or any bound item
    const boundItemIds = new Set(boundItems.map((it) => it.item_id));
    const inbox = store.readInbox({
      ledger_id: ledgerId,
      node_id: seat,
      include_acked: false,
      limit: 20,
    });
    unreadMessages = (inbox.messages || []).filter(
      (m) =>
        m.to_node_id === seat ||
        m.to_node_id === '*' ||
        (m.item_id && boundItemIds.has(m.item_id))
    );

    const summary = store.summarizeRoom({ ledger_id: ledgerId, stalled_mins: 30 });
    roomSummaryText = `Items: ${JSON.stringify(summary.counts || {})} | Active seats: ${(summary.seats || []).length}`;
  } finally {
    store.close();
  }

  // Skill preflight (zero repo pollution)
  const skillPreflight = await ensureLedgerSkill({ worktree: absWorktree, mode: ensureSkill, homeDir });

  // Compose prompt
  let briefText = brief;
  if (promptFile) {
    briefText = fs.readFileSync(path.resolve(promptFile), 'utf8');
  }

  const runId = `r_${generateUlid()}`;
  const reportPath = validateReportPath(
    path.join(dirs.reportsDir, `${seat}--${runId}.md`),
    dirs.reportsDir
  );
  const promptPath = path.join(dirs.promptsDir, `${seat}--${runId}-a1.md`);
  const logPath = path.join(dirs.logsDir, `${seat}.log`);
  const statePath = path.join(dirs.stateDir, `${seat}.json`);

  const promptContent = composePrompt({
    ledgerId,
    seat,
    role,
    runId,
    worktree: absWorktree,
    branch: git.branch,
    headSha: git.headSha,
    dbPath: dirs.dbPath,
    eventsDbPath: dirs.eventsDbPath,
    reportPath,
    brief: briefText,
    item: boundItem,
    items: boundItems,
    requiredColumns,
    ownedPaths: allOwnedPaths,
    unreadMessages,
    roomSummary: roomSummaryText,
    resumeHandoff: opts.resumeHandoff || null,
    skillFallbackText: skillPreflight.fallbackText,
    limits: turnLimits({ max_runtime_sec: maxRuntime, idle_max_sec: idleMax, is_git_repo: git.isRepo, role }),
  });
  fs.writeFileSync(promptPath, promptContent, 'utf8');

  // Sync ledger.db -> events.sqlite + record SquadSpawned
  syncMemoryFromLedger(dirs);
  appendJournalEvent(dirs, {
    type: 'SquadSpawned',
    ledger_id: ledgerId,
    seat,
    role,
    run_id: runId,
    model,
    runner: runner.name,
    worktree: absWorktree,
    branch: git.branch,
    head_sha: git.headSha,
    item_code: boundItem ? boundItem.code : null,
    item_id: boundItem ? boundItem.item_id : null,
    item_codes: boundItems.map((it) => it.code),
    skill_source: skillPreflight.source,
  });

  const initialState = {
    ledger_id: ledgerId,
    seat,
    seat_id: seatRecord ? seatRecord.seat_id : null,
    role,
    run_id: runId,
    runner: runner.name,
    output_format: outputFormat,
    model,
    fallback_models: fallbackModels,
    max_retries: Number(maxRetries) || 0,
    max_rearms: Number(maxRearms) || 0,
    ttl_sec: Number(ttlSec) || 1800,
    idle_max_sec: idleMax,
    max_runtime_sec: maxRuntime,
    wind_down_sec: windDown,
    session_id: opts.resumeSessionId || null,
    resume_session_id: opts.resumeSessionId || null,
    handoff: null,
    last_messages: [],
    allow_non_git: Boolean(allowNonGit),
    is_git_repo: Boolean(git.isRepo),
    isolated_target: Boolean(isolatedTarget),
    release_seat_on_exit: Boolean(releaseSeatOnExit),
    env_file: envFile ? path.resolve(envFile) : null,
    worktree: absWorktree,
    branch: git.branch,
    base_sha: git.headSha,
    head_sha: git.headSha,
    item_id: boundItem ? boundItem.item_id : null,
    item_code: boundItem ? boundItem.code : null,
    item_ids: boundItems.map((it) => it.item_id),
    item_codes: boundItems.map((it) => it.code),
    owned_paths: allOwnedPaths,
    requires_review: boundItems.some((it) => Boolean(it.requires_review)),
    required_columns: requiredColumns,
    db_path: dirs.dbPath,
    events_db_path: dirs.eventsDbPath,
    prompt_path: promptPath,
    brief_text: briefText,
    report_path: reportPath,
    log_path: logPath,
    state_path: statePath,
    skill_source: skillPreflight.source,
    state: 'RUNNING',
    supervisor_pid: null,
    worker_pid: null,
    worker_pgid: null,
    attempt: 0,
    rearm_count: 0,
    rearms: [],
    started_at: new Date().toISOString(),
    last_output_at: new Date().toISOString(),
    ended_at: null,
    exit_code: null,
    signal: null,
    failure_class: null,
    report_status: null,
    report_verdict: null,
    report_sha256: null,
    dirty_files: git.dirtyFiles,
    out_of_scope_files: [],
  };
  writeJsonAtomic(statePath, initialState);

  // Launch detached supervisor `_run`
  const child = spawn(process.execPath, [binPath, 'squad', '_run', '--state', statePath], {
    detached: true,
    stdio: 'ignore',
    env: process.env,
    windowsHide: true,
  });
  child.unref();

  // Wait up to 2s for supervisor to record PID or finish fast mock run
  const deadline = Date.now() + 2000;
  let latest = initialState;
  while (Date.now() < deadline) {
    latest = readJsonSafe(statePath) || latest;
    if (latest.worker_pid || latest.ended_at) break;
    await sleep(25);
  }

  return {
    ok: true,
    seat,
    role,
    run_id: runId,
    item: boundItem ? boundItem.code : null,
    items: boundItems.map((it) => it.code),
    supervisor_pid: latest.supervisor_pid || child.pid,
    pid: latest.worker_pid,
    pgid: latest.worker_pgid,
    state: latest.state,
    skill_source: skillPreflight.source,
    log_path: logPath,
    report_path: reportPath,
    state_path: statePath,
  };
}

/**
 * Internal detached supervisor (`ledger squad _run --state <path>`).
 * Streams stdout/stderr through an in-process pipe collector (zero shell
 * redirection), renews seat TTL while active, retries transient model errors,
 * verifies report + owned_paths + required_for_done, and runs bounded re-arms.
 */
async function squadRunSupervisor(statePath) {
  // The supervisor is detached with no stdio, so an escaped error would otherwise vanish without a trace.
  const onFatal = async (err) => {
    try {
      const st = readJsonSafe(statePath);
      if (st && !st.ended_at) {
        st.reason = `supervisor error: ${(err && err.message) || err}`;
        st.failure_class = 'SUPERVISOR_ERROR';
        if (st.worker_pid) await killProcessTree(st.worker_pid, st.worker_pgid, 2000);
        const dirty = getGitInfo(st.worktree).dirtyFiles.length > 0;
        const secretFile = path.join(squadDirs(st.db_path).secretsDir, `${st.seat}.secret`);
        const secret = fs.existsSync(secretFile) ? fs.readFileSync(secretFile, 'utf8').trim() : '';
        finalizeState(squadDirs(st.db_path), statePath, st, dirty ? 'DEAD_DIRTY' : 'STOPPED', secret);
      }
    } finally {
      process.exit(1);
    }
  };
  process.once('uncaughtException', onFatal);
  process.once('unhandledRejection', onFatal);
  try {
    await runSupervisorLoop(statePath);
  } catch (err) {
    await onFatal(err);
  } finally {
    process.removeListener('uncaughtException', onFatal);
    process.removeListener('unhandledRejection', onFatal);
  }
}

async function runSupervisorLoop(statePath) {
  let st = readJsonSafe(statePath);
  if (!st) throw new Error(`squad state not found: ${statePath}`);
  const dirs = squadDirs(st.db_path);
  const runner = getRunner(st.runner);
  const secretFile = path.join(dirs.secretsDir, `${st.seat}.secret`);
  const seatSecret = fs.existsSync(secretFile) ? fs.readFileSync(secretFile, 'utf8').trim() : '';
  const envFromFile = st.env_file ? parseEnvFile(st.env_file) : {};

  st.supervisor_pid = process.pid;
  writeJsonAtomic(statePath, st);

  const modelsToTry = [st.model, ...(st.fallback_models || [])];
  let modelIdx = 0;
  let retryCount = 0;
  let currentPromptPath = st.prompt_path;
  let chunkSeq = 0;
  const heartbeatIntervalMs = Number(process.env.LEDGER_SQUAD_HEARTBEAT_MS) ||
    Math.min(Math.max(1000, Math.floor((st.ttl_sec * 1000) / 2)), 300000);
  // Limits are checked more often than the seat is renewed, so turns end close to their deadline.
  const guardIntervalMs = Math.min(heartbeatIntervalMs, 10000);
  // Session to continue; null starts a fresh one. Retries keep the value of the turn they repeat.
  let resumeId = st.resume_session_id || null;
  let landing = false;
  let lastRenewMs = Date.now();
  const retryBackoffBaseMs = Number(process.env.LEDGER_SQUAD_RETRY_BACKOFF_MS) || 15000;

  while (true) {
    st.attempt += 1;
    const activeModel = modelsToTry[Math.min(modelIdx, modelsToTry.length - 1)];
    const promptText = fs.readFileSync(currentPromptPath, 'utf8');
    const args = runner.buildArgs({
      model: activeModel,
      promptText,
      promptFile: currentPromptPath,
      outputFormat: st.output_format,
      sessionId: resumeId,
    });

    const childEnv = {
      ...process.env,
      ...envFromFile,
      PWD: st.worktree,
      LEDGER_SEAT_SECRET: seatSecret,
      LEDGER_REPORT_PATH: st.report_path,
      LEDGER_EVENTS_DB: st.events_db_path,
      LEDGER_DB: st.db_path,
      LEDGER_ID: st.ledger_id,
      LEDGER_SEAT: st.seat,
      LEDGER_ITEM: st.item_code || '',
    };
    if (st.isolated_target) {
      childEnv.CARGO_TARGET_DIR = path.join(dirs.root, 'targets', st.seat);
    }

    const logStream = fs.createWriteStream(st.log_path, { flags: 'a' });
    // Per turn: a re-armed worker gets its full time instead of inheriting an expired clock.
    const turnStartMs = Date.now();
    let turnSessionId = null;
    let lastOutputMs = turnStartMs;
    let tailBuf = '';
    let plainBuf = '';
    let plainStdoutAll = '';
    const assistantTexts = [];
    let killedByGuard = null;

    const flushPlainChunk = (streamName) => {
      if (!plainBuf) return;
      const clean = redactSecrets(stripAnsi(plainBuf)).slice(0, 16384);
      plainBuf = '';
      if (!clean.trim()) return;
      chunkSeq += 1;
      tryJournal(dirs, st, {
        type: 'TurnOutput',
        ledger_id: st.ledger_id,
        seat: st.seat,
        item_code: st.item_code,
        run_id: st.run_id,
        attempt: st.attempt,
        stream: streamName,
        chunk_seq: chunkSeq,
        text: clean,
      });
    };

    const resolvedBinary = runner.resolveBinary ? runner.resolveBinary() : runner.binary;
    const promptFd = runner.promptViaStdin ? fs.openSync(currentPromptPath, 'r') : null;
    const child = spawn(resolvedBinary, args, {
      cwd: st.worktree,
      detached: process.platform !== 'win32',
      stdio: [promptFd ?? 'ignore', 'pipe', 'pipe'],
      env: childEnv,
      windowsHide: true,
    });
    if (promptFd !== null) fs.closeSync(promptFd);

    st.worker_pid = child.pid;
    st.worker_pgid = child.pid;
    st.model = activeModel;
    st.state = st.rearm_count > 0 ? 'REARMING' : 'RUNNING';
    st.last_output_at = new Date(lastOutputMs).toISOString();
    writeJsonAtomic(statePath, st);

    // Per-stream decoding: chunks may split a UTF-8 character or interleave stdout with stderr.
    const lineRemainder = { stdout: '', stderr: '' };
    const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
    const handleChunk = (streamName, chunk) => {
      const str = decoders[streamName].write(chunk);
      lastOutputMs = Date.now();
      logStream.write(str);
      tailBuf = (tailBuf + str).slice(-8192);

      // Parse NDJSON if runner emits structured lines; else accumulate plain text
      const lines = (lineRemainder[streamName] + str).split(/\r?\n/);
      lineRemainder[streamName] = lines.pop() || '';
      for (const line of lines) {
        // The first ID is the worker's own session; later ones could belong to subagents.
        if (!turnSessionId && streamName === 'stdout' && runner.parseSessionId) {
          turnSessionId = runner.parseSessionId(line);
          if (turnSessionId) st.session_id = turnSessionId;
        }
        const parsedLine = runner.parseLine ? runner.parseLine(line) : null;
        // A runner may map one line to several events; [] means recognized but not worth recording.
        if (Array.isArray(parsedLine) && parsedLine.length === 0) continue;
        const parsedEvents = [].concat(parsedLine || []).filter((p) => p.text);
        for (const parsed of parsedEvents) {
          if (parsed.kind === 'text') {
            assistantTexts.push(parsed.text);
            if (assistantTexts.length > 50) assistantTexts.shift();
          }
          chunkSeq += 1;
          tryJournal(dirs, st, {
            type: 'TurnOutput',
            ledger_id: st.ledger_id,
            seat: st.seat,
            item_code: st.item_code,
            run_id: st.run_id,
            attempt: st.attempt,
            stream: streamName,
            kind: parsed.kind,
            chunk_seq: chunkSeq,
            text: redactSecrets(stripAnsi(parsed.text)).slice(0, 16384),
          });
        }
        if (parsedEvents.length === 0 && line.trim()) {
          if (streamName === 'stdout') {
            plainStdoutAll = (plainStdoutAll + `${line}\n`).slice(-65536);
          }
          plainBuf += `${line}\n`;
          if (Buffer.byteLength(plainBuf, 'utf8') >= 16384) {
            flushPlainChunk(streamName);
          }
        }
      }
    };

    child.stdout.on('data', (c) => handleChunk('stdout', c));
    child.stderr.on('data', (c) => handleChunk('stderr', c));

    const flushTimer = setInterval(() => flushPlainChunk('mixed'), 5000);
    const turnLimitSec = landing ? st.wind_down_sec : st.max_runtime_sec;
    const heartbeatTimer = setInterval(async () => {
      if (killedByGuard) return;
      const now = Date.now();
      const idleMs = now - lastOutputMs;
      const runtimeMs = now - turnStartMs;
      st.last_output_at = new Date(lastOutputMs).toISOString();

      if (idleMs >= st.idle_max_sec * 1000) {
        killedByGuard = 'STALLED';
        await killProcessTree(child.pid, child.pid, 2000);
        return;
      }
      if (
        !landing &&
        st.wind_down_sec > 0 &&
        st.session_id &&
        runtimeMs >= (st.max_runtime_sec - st.wind_down_sec) * 1000
      ) {
        killedByGuard = 'WIND_DOWN';
        await killProcessTree(child.pid, child.pid, 2000);
        return;
      }
      if (runtimeMs >= turnLimitSec * 1000) {
        killedByGuard = 'TIMED_OUT';
        await killProcessTree(child.pid, child.pid, 2000);
        return;
      }
      // Renew seat ONLY while output has advanced within idle_max_sec
      if (seatSecret && now - lastRenewMs >= heartbeatIntervalMs) {
        lastRenewMs = now;
        try {
          const store = new LedgerStore(dirs.dbPath);
          try {
            store.renewSeat({
              ledger_id: st.ledger_id,
              seat_secret: seatSecret,
              ttl_sec: st.ttl_sec,
            });
          } finally {
            store.close();
          }
        } catch {
          // ignore transient renew errors
        }
      }
      writeJsonAtomic(statePath, st);
    }, guardIntervalMs);

    const exitInfo = await new Promise((resolve) => {
      child.on('error', (err) => resolve({ code: 1, signal: null, spawnError: err.message }));
      child.on('close', (code, signal) => resolve({ code, signal, spawnError: null }));
    });

    clearInterval(flushTimer);
    clearInterval(heartbeatTimer);
    for (const streamName of ['stdout', 'stderr']) {
      // An unterminated last line still goes through the runner's parser.
      if (lineRemainder[streamName].trim()) handleChunk(streamName, Buffer.from('\n'));
    }
    flushPlainChunk('mixed');
    await new Promise((resolve) => logStream.end(resolve));

    const gitNow = getGitInfo(st.worktree);
    st.head_sha = gitNow.headSha;
    st.dirty_files = gitNow.dirtyFiles;
    st.worker_pid = null;
    st.worker_pgid = null;
    st.exit_code = exitInfo.code;
    st.signal = exitInfo.signal;

    const cleanTail = redactSecrets(stripAnsi(tailBuf));
    const failureClass = killedByGuard || runner.classifyFailure(cleanTail, exitInfo.code, exitInfo.signal);
    st.failure_class = failureClass;

    tryJournal(dirs, st, {
      type: 'TurnExited',
      ledger_id: st.ledger_id,
      seat: st.seat,
      item_code: st.item_code,
      run_id: st.run_id,
      attempt: st.attempt,
      session_id: turnSessionId,
      model: activeModel,
      exit_code: exitInfo.code,
      signal: exitInfo.signal,
      failure_class: failureClass,
      head_sha: gitNow.headSha,
      dirty_files: gitNow.dirtyFiles,
      log_tail: cleanTail.slice(-2048),
    });

    if (assistantTexts.length > 0) {
      st.last_messages = assistantTexts.slice(-3).map((t) => clipText(redactSecrets(stripAnsi(t)), 800));
    }

    // 0a. Close to the time limit: stop here and let the same session commit and hand over.
    if (killedByGuard === 'WIND_DOWN') {
      const windDownPath = path.join(dirs.promptsDir, `${st.seat}--${st.run_id}-wind-down${st.attempt}.md`);
      fs.writeFileSync(
        windDownPath,
        composeWindDownPrompt({ windDownSec: st.wind_down_sec, canCommit: canCommit(st) }),
        'utf8'
      );
      currentPromptPath = windDownPath;
      resumeId = st.session_id;
      landing = true;
      st.reason = 'turn near its time limit; collecting a handoff';
      writeJsonAtomic(statePath, st);
      continue;
    }

    // 0b. Hand-over turn ended: a finished task is verified as usual, anything else continues as a timeout.
    let timedOutAfterLanding = false;
    if (landing) {
      landing = false;
      const finished =
        exitInfo.code === 0 &&
        assistantTexts.some((t) => {
          const parsed = parseReportVerdict(redactSecrets(stripAnsi(t)));
          return parsed.valid && /^DONE/.test(parsed.status);
        });
      if (!finished && failureClass !== 'AUTH_ERROR') {
        timedOutAfterLanding = true;
        const note = assistantTexts.length ? assistantTexts[assistantTexts.length - 1] : '';
        st.handoff = note ? clipText(redactSecrets(stripAnsi(note)), 6000) : st.handoff;
        if (note) {
          tryJournal(dirs, st, {
            type: 'HandoffRecorded',
            ledger_id: st.ledger_id,
            seat: st.seat,
            item_code: st.item_code,
            run_id: st.run_id,
            attempt: st.attempt,
            text: st.handoff,
          });
        }
      }
    }

    // 0c. The session cannot be continued: repeat the same prompt, which carries the task, in a fresh one.
    if (!timedOutAfterLanding && resumeId && (failureClass === 'SESSION_LOST' || failureClass === 'CONTEXT_LIMIT')) {
      tryJournal(dirs, st, {
        type: 'SessionReset',
        ledger_id: st.ledger_id,
        seat: st.seat,
        item_code: st.item_code,
        run_id: st.run_id,
        session_id: resumeId,
        reason: failureClass,
      });
      resumeId = null;
      st.session_id = null;
      writeJsonAtomic(statePath, st);
      continue;
    }

    // 1. Transient retry (429 / ModelUnavailable)
    if (
      !timedOutAfterLanding &&
      (failureClass === 'RATE_LIMITED' || failureClass === 'MODEL_UNAVAILABLE') &&
      retryCount < st.max_retries
    ) {
      retryCount += 1;
      if (modelIdx + 1 < modelsToTry.length) modelIdx += 1;
      writeJsonAtomic(statePath, st);
      await sleep(retryBackoffBaseMs * retryCount);
      continue;
    }

    // 2. Non-retryable hard errors
    if (failureClass === 'AUTH_ERROR') {
      finalizeState(dirs, statePath, st, 'FAILED_AUTH', seatSecret);
      return;
    }
    if (!timedOutAfterLanding && (failureClass === 'RATE_LIMITED' || failureClass === 'MODEL_UNAVAILABLE')) {
      finalizeState(dirs, statePath, st, 'FAILED_QUOTA', seatSecret);
      return;
    }
    if (!timedOutAfterLanding && failureClass === 'CONTEXT_LIMIT') {
      finalizeState(dirs, statePath, st, 'CONTEXT_LIMIT', seatSecret);
      return;
    }

    // 3. Stall / Timeout -> re-arm if budget remains
    if (timedOutAfterLanding || killedByGuard === 'STALLED' || killedByGuard === 'TIMED_OUT') {
      const guard = killedByGuard === 'STALLED' && !timedOutAfterLanding ? 'STALLED' : 'TIMED_OUT';
      st.failure_class = guard;
      st.reason =
        guard === 'STALLED'
          ? `no output for ${st.idle_max_sec}s`
          : `turn reached its ${st.max_runtime_sec}s time limit`;
      tryJournal(dirs, st, {
        type: 'SeatStalled',
        ledger_id: st.ledger_id,
        seat: st.seat,
        item_code: st.item_code,
        run_id: st.run_id,
        reason: guard,
      });
      if (st.rearm_count < st.max_rearms) {
        currentPromptPath = triggerRearm(dirs, statePath, st, {
          reason: `previous turn ended without completing: ${st.reason}`,
          dirtyFiles: gitNow.dirtyFiles,
          logTail: cleanTail.slice(-1500),
        });
        resumeId = st.session_id;
        continue;
      }
      finalizeState(dirs, statePath, st, 'STALLED', seatSecret);
      return;
    }

    // 4. Non-zero crash
    if (exitInfo.code !== 0) {
      const crashState = gitNow.dirtyFiles.length > 0 ? 'DEAD_DIRTY' : 'STOPPED';
      finalizeState(dirs, statePath, st, crashState, seatSecret);
      return;
    }

    // 5. Clean exit (code === 0): harvest final assistant message if report file not written directly,
    //    then verify report, verdict, dirty files, owned_paths, required_for_done
    const safeReportPath = validateReportPath(st.report_path, dirs.reportsDir);
    const hasDirectReport =
      fs.existsSync(safeReportPath) && fs.readFileSync(safeReportPath, 'utf8').trim().length >= 10;
    if (!hasDirectReport) {
      const candidates = [];
      if (assistantTexts.length > 0) {
        candidates.push(assistantTexts[assistantTexts.length - 1]);
        if (assistantTexts.length > 1) candidates.push(assistantTexts.join('\n\n'));
      }
      if (plainStdoutAll.trim()) candidates.push(plainStdoutAll);
      for (const rawCandidate of candidates) {
        const cleaned = redactSecrets(stripAnsi(rawCandidate)).trim();
        if (parseReportVerdict(cleaned).valid) {
          fs.mkdirSync(path.dirname(safeReportPath), { recursive: true });
          fs.writeFileSync(safeReportPath, cleaned + '\n', 'utf8');
          break;
        }
      }
    }

    const rep = readReportFile(st.report_path, dirs.reportsDir);
    st.report_sha256 = rep.sha256;

    const changedFiles = st.is_git_repo ? getChangedFilesSince(st.worktree, st.base_sha) : [];
    const outOfScope =
      st.is_git_repo && st.owned_paths && st.owned_paths.length > 0
        ? changedFiles.filter((f) => !pathMatchesOwned(f, st.owned_paths))
        : [];
    st.out_of_scope_files = outOfScope;

    let missingCols = [];
    let remainingItems = [];
    const isMultiItem = Array.isArray(st.item_ids) && st.item_ids.length > 1;
    if (rep.parsed.valid && rep.parsed.status === 'DONE' && !REVIEW_ROLES.has(st.role)) {
      if (isMultiItem && !st.requires_review) {
        const store = new LedgerStore(dirs.dbPath);
        try {
          const snap = store.ledgerRead({ ledger_id: st.ledger_id, include_archived: false });
          const byId = new Map(snap.items.map((it) => [it.item_id, it]));
          for (const id of st.item_ids) {
            const it = byId.get(id);
            if (!it) continue;
            if (it.status === 'todo' || it.status === 'doing') {
              remainingItems.push({ code: it.code, status: it.status });
            }
          }
        } finally {
          store.close();
        }
      } else if (st.item_id && st.required_columns && st.required_columns.length > 0) {
        const store = new LedgerStore(dirs.dbPath);
        try {
          const { item } = resolveItem(store, st.ledger_id, st.item_id);
          const mergedExt = { ...(item.ext || {}), ...verdictExt(rep.parsed.verdict, st.required_columns) };
          missingCols = st.required_columns.filter(
            (k) => mergedExt[k] === undefined || mergedExt[k] === null || mergedExt[k] === ''
          );
        } finally {
          store.close();
        }
      }
    }

    let rearmReason = null;
    let exhaustedState = 'GIVEUP_NO_REPORT';

    if (!rep.exists || !rep.parsed.valid) {
      rearmReason = `exited 0 without a valid terminal report verdict in the final assistant response (${rep.parsed.error})`;
      exhaustedState = 'GIVEUP_NO_REPORT';
    } else if (outOfScope.length > 0) {
      rearmReason = `edited files outside owned_paths: ${outOfScope.join(', ')}`;
      exhaustedState = 'SCOPE_VIOLATION';
    } else if (
      (rep.parsed.status === 'DONE' || rep.parsed.status === 'DONE_WITH_CONCERNS') &&
      gitNow.dirtyFiles.length > 0
    ) {
      rearmReason = `declared ${rep.parsed.status} with ${gitNow.dirtyFiles.length} uncommitted file(s)`;
      exhaustedState = 'EXITED_DIRTY';
    } else if (remainingItems.length > 0) {
      const preview = remainingItems.slice(0, 10).map((it) => it.code).join(', ');
      rearmReason = `declared DONE with ${remainingItems.length} assigned item(s) still unfinished: ${preview}`;
      exhaustedState = 'GIVEUP_NO_REPORT';
    } else if (missingCols.length > 0) {
      rearmReason = `declared DONE while missing required_for_done columns: ${missingCols.join(', ')}`;
      exhaustedState = 'GIVEUP_NO_REPORT';
    }

    st.reason = rearmReason;
    if (rearmReason) {
      if (st.rearm_count < st.max_rearms) {
        currentPromptPath = triggerRearm(dirs, statePath, st, {
          reason: rearmReason,
          dirtyFiles: gitNow.dirtyFiles,
          outOfScopeFiles: outOfScope,
          missingColumns: missingCols,
          remainingItems,
          logTail: cleanTail.slice(-1500),
        });
        resumeId = st.session_id;
        continue;
      }
      finalizeState(dirs, statePath, st, exhaustedState, seatSecret);
      return;
    }

    // Valid terminal verdict!
    const verdict = rep.parsed.verdict;
    st.report_status = verdict.status;
    st.report_verdict = verdict;

    tryJournal(dirs, st, {
      type: 'ReportRecorded',
      ledger_id: st.ledger_id,
      seat: st.seat,
      role: st.role,
      item_code: st.item_code,
      run_id: st.run_id,
      report_path: st.report_path,
      status: verdict.status,
      commit_sha: verdict.commit_sha || gitNow.headSha,
      summary: verdict.summary,
      evidence: verdict.evidence,
      concerns: verdict.concerns,
      blocker: verdict.blocker,
      review_verdict: verdict.review_verdict,
      report_body: rep.body.slice(0, 65536),
    });

    syncTerminalOutcomeToLedger(dirs, st, verdict, seatSecret);
    finalizeState(dirs, statePath, st, verdict.status, seatSecret);
    return;
  }
}

function triggerRearm(dirs, statePath, st, details) {
  st.rearm_count += 1;
  const at = new Date().toISOString();
  st.rearms.push({ attempt: st.rearm_count, reason: details.reason, at });
  st.state = 'REARMING';
  const rearmPromptPath = path.join(
    dirs.promptsDir,
    `${st.seat}--${st.run_id}-rearm${st.rearm_count}.md`
  );
  const content = composeRearmPrompt({
    attempt: st.rearm_count,
    maxRearms: st.max_rearms,
    reason: details.reason,
    worktree: st.worktree,
    headSha: st.head_sha,
    dirtyFiles: details.dirtyFiles || [],
    outOfScopeFiles: details.outOfScopeFiles || [],
    missingColumns: details.missingColumns || [],
    remainingItems: details.remainingItems || [],
    logTail: details.logTail || '',
    reportPath: st.report_path,
    dbPath: st.db_path,
    itemCode: st.item_code,
    briefText: st.brief_text,
    handoff: buildHandoff(dirs, st),
    limits: turnLimits(st),
  });
  fs.writeFileSync(rearmPromptPath, content, 'utf8');
  tryJournal(dirs, st, {
    type: 'RearmTriggered',
    ledger_id: st.ledger_id,
    seat: st.seat,
    item_code: st.item_code,
    run_id: st.run_id,
    attempt: st.rearm_count,
    session_id: st.session_id,
    reason: details.reason,
    dirty_files: details.dirtyFiles || [],
  });
  writeJsonAtomic(statePath, st);
  return rearmPromptPath;
}

function syncTerminalOutcomeToLedger(dirs, st, verdict, seatSecret) {
  const store = new LedgerStore(dirs.dbPath);
  try {
    const commitSha = verdict.commit_sha || st.head_sha || null;

    // 1. Reviewer records review verdict into ledger_item_review
    if (REVIEW_ROLES.has(st.role) && st.item_id && verdict.review_verdict && commitSha) {
      if (verdict.review_verdict === 'approve' || verdict.review_verdict === 'reject') {
        try {
          store.reviewItem({
            ledger_id: st.ledger_id,
            seat_secret: seatSecret,
            item_id: st.item_id,
            verdict: verdict.review_verdict,
            sha: commitSha,
            reason: verdict.summary || verdict.blocker || '',
          });
        } catch {
          // keep supervisor resilient
        }
      }
    } else if (st.item_id && !REVIEW_ROLES.has(st.role)) {
      // 2. Execution role updates ledger_item
      const setObj = {};
      const setExt = verdictExt(verdict, st.required_columns);
      if (Object.keys(setExt).length > 0) setObj.ext = setExt;

      if (verdict.status === 'DONE' || verdict.status === 'DONE_WITH_CONCERNS') {
        if (st.requires_review) {
          setObj.refs = {
            pending_review_sha: commitSha,
            report_path: st.report_path,
          };
        } else {
          setObj.status = verdict.status === 'DONE' ? 'done' : 'concern';
          setObj.refs = {
            commit_sha: commitSha,
            report_path: st.report_path,
          };
        }
      } else if (verdict.status === 'BLOCKED') {
        setObj.status = 'blocked';
      }

      if (Object.keys(setObj).length > 0) {
        try {
          const { item: curItem } = resolveItem(store, st.ledger_id, st.item_id);
          const isMulti = Array.isArray(st.item_ids) && st.item_ids.length > 1;
          if (!(isMulti && curItem.status === 'done')) {
            store.ledgerUpdateItem({
              ledger_id: st.ledger_id,
              actor: { type: 'system', id: 'squad' },
              idempotency_key: `squad-finish-${st.run_id}`,
              item_id: st.item_id,
              expected_version: curItem.version,
              set: setObj,
              note: `${verdict.status}: ${verdict.summary || verdict.blocker || st.report_path}`.slice(
                0,
                1000
              ),
            });
          }
        } catch (err) {
          // The item may have changed concurrently; keep the worker's outcome but say why the board lags.
          st.reason = `ledger item not updated: ${err.message}`;
        }
      }
    }

    // 3. Notify leader via ledger_message (if a leader seat exists and isn't this seat)
    const seats = store.listSeats(st.ledger_id, { include_released: false });
    const leader = seats.find((s) => s.role === 'leader');
    if (leader && leader.node_id !== st.seat) {
      const body = [
        `[${verdict.status}] seat=${st.seat} item=${st.item_code || 'room'}`,
        commitSha ? `sha=${commitSha}` : null,
        st.requires_review && verdict.status === 'DONE' ? '(ready for review)' : null,
        verdict.summary ? `summary: ${verdict.summary}` : null,
        verdict.blocker ? `blocker: ${verdict.blocker}` : null,
        `report: ${st.report_path}`,
      ]
        .filter(Boolean)
        .join(' | ');
      try {
        store.sendMessage({
          ledger_id: st.ledger_id,
          actor: { type: 'system', id: 'squad' },
          to_node_id: leader.node_id,
          kind:
            verdict.status === 'BLOCKED' || verdict.status === 'NEEDS_CONTEXT'
              ? 'conflict'
              : 'decision',
          item_id: st.item_id || null,
          body: redactSecrets(body),
        });
      } catch {
        // ignore
      }
    }
  } finally {
    store.close();
  }
}

function finalizeState(dirs, statePath, st, finalState, seatSecret) {
  st.state = finalState;
  st.ended_at = new Date().toISOString();
  st.supervisor_pid = null;
  st.worker_pid = null;
  st.worker_pgid = null;
  writeJsonAtomic(statePath, st);

  if (st.release_seat_on_exit && seatSecret) {
    try {
      const store = new LedgerStore(dirs.dbPath);
      try {
        store.releaseSeat({ ledger_id: st.ledger_id, seat_secret: seatSecret });
      } finally {
        store.close();
      }
    } catch {
      // ignore
    }
  }
  try {
    syncMemoryFromLedger(dirs);
  } catch {
    // The next squad command syncs again.
  }
}

function squadStatus({ dbPath, ledgerId, seat = null, idleWarnSec = 300, format = 'table' }) {
  const dirs = squadDirs(dbPath);
  const states = listAllStates(dirs, ledgerId).filter((s) => !seat || s.seat === seat);

  const store = fs.existsSync(dirs.dbPath) ? new LedgerStore(dirs.dbPath) : null;
  let itemsById = new Map();
  if (store && ledgerId) {
    try {
      const snap = store.ledgerRead({ ledger_id: ledgerId, include_archived: false });
      itemsById = new Map(snap.items.map((it) => [it.item_id, it]));
    } catch {
      // ignore
    } finally {
      store.close();
    }
  }

  const now = Date.now();
  const rows = states.map((snapshot) => {
    let st = snapshot;
    const live = isStateLive(st);
    if (!live && !st.ended_at && st.state_path) {
      // The supervisor may have finished between our read and the pid check.
      st = readJsonSafe(st.state_path) || st;
    }
    let logMtimeMs = 0;
    if (st.log_path && fs.existsSync(st.log_path)) {
      try {
        logMtimeMs = fs.statSync(st.log_path).mtimeMs;
      } catch {
        logMtimeMs = 0;
      }
    }
    const stateOutMs = Date.parse(st.last_output_at || st.started_at || '') || 0;
    const lastOutMs = Math.max(stateOutMs, logMtimeMs) || now;
    const idleSec = Math.max(0, Math.floor((now - lastOutMs) / 1000));
    let resolvedState = st.state;
    if (live && resolvedState === 'RUNNING' && idleSec >= idleWarnSec) {
      resolvedState = 'IDLE_WARN';
    } else if (!live && (resolvedState === 'RUNNING' || resolvedState === 'REARMING')) {
      const git = getGitInfo(st.worktree);
      resolvedState = git.dirtyFiles.length > 0 ? 'DEAD_DIRTY' : 'STOPPED';
    }
    const item = st.item_id ? itemsById.get(st.item_id) : null;
    const isMulti = Array.isArray(st.item_ids) && st.item_ids.length > 1;
    let itemDisplay = item ? `${item.code} (${item.status})` : st.item_code || '-';
    let itemsDone = null;
    let itemsTotal = null;
    if (isMulti) {
      itemsTotal = st.item_ids.length;
      itemsDone = 0;
      let activeItem = null;
      for (const id of st.item_ids) {
        const it = itemsById.get(id);
        if (!it) continue;
        if (it.status === 'done') itemsDone += 1;
        else if (!activeItem && it.status === 'doing') activeItem = it;
      }
      itemDisplay = `${itemsDone}/${itemsTotal} done${activeItem ? ` (${activeItem.code})` : ''}`;
    }
    const git = fs.existsSync(st.worktree) ? getGitInfo(st.worktree) : { headSha: st.head_sha, dirtyFiles: [] };
    return {
      seat: st.seat,
      role: st.role,
      state: resolvedState,
      pid: live ? st.worker_pid || st.supervisor_pid : null,
      idle_sec: idleSec,
      rearms: `${st.rearm_count}/${st.max_rearms}`,
      item: itemDisplay,
      ...(isMulti ? { items_done: itemsDone, items_total: itemsTotal } : {}),
      dirty: git.dirtyFiles.length,
      head: git.headSha || '-',
      summary:
        (st.report_verdict && (st.report_verdict.summary || st.report_verdict.blocker)) ||
        st.reason ||
        st.failure_class ||
        '-',
      reason: st.reason || null,
      report_path: st.report_path,
      run_id: st.run_id,
      session_id: st.session_id || null,
    };
  });

  if (format === 'json') {
    return { ledger_id: ledgerId, seats: rows };
  }

  const lines = [
    `# Squad Status — ${ledgerId || 'all'} (${rows.length} seat(s))`,
    '| Seat | Role | State | PID | Idle | Rearms | Item | Dirty | HEAD | Summary |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const r of rows) {
    lines.push(
      `| ${r.seat} | ${r.role} | ${r.state} | ${r.pid || '-'} | ${r.idle_sec}s | ${r.rearms} | ${r.item} | ${r.dirty} | ${r.head} | ${String(r.summary).replace(/\|/g, '/').slice(0, 60)} |`
    );
  }
  return { text: lines.join('\n') + '\n', seats: rows };
}

function squadLogs({ dbPath, seat, tail = 80, grep = null }) {
  const dirs = squadDirs(dbPath);
  const logPath = path.join(dirs.logsDir, `${seat}.log`);
  if (!fs.existsSync(logPath)) {
    throw new LedgerError(ERROR_CODES.NOT_FOUND, `log file not found for seat "${seat}"`);
  }
  let lines = redactSecrets(stripAnsi(fs.readFileSync(logPath, 'utf8'))).split(/\r?\n/);
  if (grep) {
    const re = new RegExp(grep, 'i');
    lines = lines.filter((l) => re.test(l));
  }
  const sliced = lines.slice(-Math.max(1, Number(tail) || 80));
  return { seat, log_path: logPath, lines: sliced, text: sliced.join('\n') + '\n' };
}

function squadReport({ dbPath, seat, runId = null }) {
  const dirs = squadDirs(dbPath);
  const statePath = path.join(dirs.stateDir, `${seat}.json`);
  const st = readJsonSafe(statePath);
  let targetPath = null;
  if (runId) {
    targetPath = path.join(dirs.reportsDir, `${seat}--${runId}.md`);
  } else if (st && st.report_path) {
    targetPath = st.report_path;
  }
  if (!targetPath) {
    throw new LedgerError(ERROR_CODES.NOT_FOUND, `no report found for seat "${seat}"`);
  }
  const rep = readReportFile(targetPath, dirs.reportsDir);
  if (!rep.exists) {
    throw new LedgerError(ERROR_CODES.NOT_FOUND, `report file does not exist yet: ${targetPath}`);
  }
  return {
    seat,
    run_id: runId || (st && st.run_id) || null,
    report_path: rep.report_path,
    sha256: rep.sha256,
    status: rep.parsed.status,
    verdict: rep.parsed.verdict,
    body: rep.body,
  };
}

async function squadStop({ dbPath, ledgerId, seat, graceSec = 5, releaseSeat = false }) {
  const dirs = squadDirs(dbPath);
  const statePath = path.join(dirs.stateDir, `${seat}.json`);
  const st = readJsonSafe(statePath);
  if (!st) {
    throw new LedgerError(ERROR_CODES.NOT_FOUND, `squad seat state not found: ${seat}`);
  }
  const killedWorker = await killProcessTree(st.worker_pid, st.worker_pgid, graceSec * 1000);
  const killedSup = await killProcessTree(st.supervisor_pid, st.supervisor_pid, 1000);

  st.state = 'STOPPED';
  st.ended_at = new Date().toISOString();
  st.worker_pid = null;
  st.worker_pgid = null;
  st.supervisor_pid = null;
  writeJsonAtomic(statePath, st);

  appendJournalEvent(dirs, {
    type: 'SeatStopped',
    ledger_id: ledgerId || st.ledger_id,
    seat,
    item_code: st.item_code,
    run_id: st.run_id,
    reason: 'manual_stop',
  });

  if (releaseSeat) {
    const secretFile = path.join(dirs.secretsDir, `${seat}.secret`);
    if (fs.existsSync(secretFile)) {
      const secret = fs.readFileSync(secretFile, 'utf8').trim();
      const store = new LedgerStore(dirs.dbPath);
      try {
        store.releaseSeat({ ledger_id: ledgerId || st.ledger_id, seat_secret: secret });
      } catch {
        // ignore if already released
      } finally {
        store.close();
      }
    }
  }
  return { ok: true, seat, killed_worker: killedWorker, killed_supervisor: killedSup, state: 'STOPPED' };
}

async function squadResume({
  dbPath,
  ledgerId,
  seat,
  model = null,
  brief = '',
  addItemsRef = null,
  cleanReset = false,
  newSession = false,
  homeDir = os.homedir(),
  binPath = path.resolve(__dirname, '..', 'bin', 'ledger.js'),
}) {
  const dirs = squadDirs(dbPath);
  const statePath = path.join(dirs.stateDir, `${seat}.json`);
  const prev = readJsonSafe(statePath);
  if (!prev) {
    throw new LedgerError(ERROR_CODES.NOT_FOUND, `cannot resume: no prior state for seat "${seat}"`);
  }
  if (isStateLive(prev)) {
    throw new LedgerError(ERROR_CODES.CONFLICT, `seat "${seat}" is still running; stop it before resume`);
  }

  if (cleanReset && prev.is_git_repo !== false) {
    runGit(prev.worktree, ['checkout', '--', '.']);
    runGit(prev.worktree, ['clean', '-fd']);
  }

  const git = getGitInfo(prev.worktree);
  let tail = '';
  if (fs.existsSync(prev.log_path)) {
    tail = redactSecrets(stripAnsi(fs.readFileSync(prev.log_path, 'utf8')))
      .split(/\r?\n/)
      .slice(-30)
      .join('\n');
  }

  const resumeHandoff = [
    `Previous run: ${prev.run_id} ended with state=${prev.state}, failure_class=${prev.failure_class || 'none'}`,
    `Current HEAD: ${git.headSha || 'none'} | Dirty files: ${git.dirtyFiles.length ? git.dirtyFiles.join(', ') : 'none'}`,
    cleanReset ? 'Worktree was clean-reset before this turn.' : null,
    brief ? `Coordinator guidance: ${brief}` : null,
    buildHandoff(dirs, prev),
    tail ? `Last log lines:\n${tail}` : null,
  ]
    .filter(Boolean)
    .join('\n');

  // After a clean reset the old session would remember edits that no longer exist.
  const resumeSessionId = cleanReset || newSession ? null : prev.session_id || null;

  appendJournalEvent(dirs, {
    type: 'ResumeTriggered',
    ledger_id: ledgerId || prev.ledger_id,
    seat,
    item_code: prev.item_code,
    prev_run_id: prev.run_id,
    guidance: brief || null,
    clean_reset: Boolean(cleanReset),
    session_id: resumeSessionId,
  });

  const priorItems =
    Array.isArray(prev.item_codes) && prev.item_codes.length > 0
      ? prev.item_codes
      : prev.item_code || prev.item_id
        ? [prev.item_code || prev.item_id]
        : [];
  const combinedItems = addItemsRef ? [...priorItems, addItemsRef] : priorItems;

  return squadSpawn({
    dbPath: dirs.dbPath,
    ledgerId: ledgerId || prev.ledger_id,
    seat,
    worktree: prev.worktree,
    model: model || prev.model,
    runnerName: prev.runner,
    role: prev.role,
    ttlSec: prev.ttl_sec,
    itemRef: combinedItems.length === 1 ? combinedItems[0] : null,
    itemsRef: combinedItems.length > 1 ? combinedItems : null,
    brief: prev.brief_text || brief,
    envFile: prev.env_file,
    fallbackModels: prev.fallback_models || [],
    maxRetries: prev.max_retries,
    maxRearms: prev.max_rearms,
    idleMaxSec: prev.idle_max_sec,
    maxRuntimeSec: prev.max_runtime_sec,
    windDownSec: prev.wind_down_sec,
    allowNonGit: Boolean(prev.allow_non_git),
    isolatedTarget: prev.isolated_target,
    releaseSeatOnExit: prev.release_seat_on_exit,
    outputFormat: prev.output_format,
    resumeHandoff,
    resumeSessionId,
    homeDir,
    binPath,
  });
}

function squadLogDescribe({ dbPath, type = undefined, cursor = null, limit = null }) {
  const dirs = squadDirs(dbPath);
  ensureSquadDirs(dirs);
  const journal = openLogJournal(dirs.eventsDbPath);
  try {
    syncLedgerToJournal(journal, dirs.dbPath);
    const log = createLogSearch(journal);
    return { tool: toolDescriptions.describe, ...log.describe({ type, cursor, limit }) };
  } finally {
    journal.close();
  }
}

function squadLogSearch({ dbPath, query, type = null, from = null, through = null, limit = null }) {
  const dirs = squadDirs(dbPath);
  ensureSquadDirs(dirs);
  const journal = openLogJournal(dirs.eventsDbPath);
  try {
    syncLedgerToJournal(journal, dirs.dbPath);
    const log = createLogSearch(journal);
    return { tool: toolDescriptions.search, ...log.search({ query, type, from, through, limit }) };
  } finally {
    journal.close();
  }
}

function squadLogQuery({ dbPath, sql, from = null, through = null }) {
  const dirs = squadDirs(dbPath);
  ensureSquadDirs(dirs);
  const journal = openLogJournal(dirs.eventsDbPath);
  try {
    syncLedgerToJournal(journal, dirs.dbPath);
    const log = createLogSearch(journal);
    return { tool: toolDescriptions.query, ...log.query({ sql, from, through }) };
  } finally {
    journal.close();
  }
}

function squadLogAppend({ dbPath, type, data, ledgerId = null, seat = null, itemCode = null }) {
  if (!type || typeof type !== 'string') {
    throw new LedgerError(ERROR_CODES.INVALID_INPUT, '--type is required');
  }
  const dirs = squadDirs(dbPath);
  ensureSquadDirs(dirs);
  let payload = data;
  if (typeof data === 'string') {
    try {
      payload = JSON.parse(data);
    } catch {
      payload = { text: data };
    }
  }
  const event = {
    type,
    ...(ledgerId ? { ledger_id: ledgerId } : {}),
    ...(seat ? { seat } : {}),
    ...(itemCode ? { item_code: itemCode } : {}),
    ...(payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : { data: payload }),
  };
  const position = appendJournalEvent(dirs, event);
  return { ok: true, position, type, events_db: dirs.eventsDbPath };
}

module.exports = {
  squadDirs,
  squadSpawn,
  squadRunSupervisor,
  squadStatus,
  squadLogs,
  squadReport,
  squadStop,
  squadResume,
  squadLogDescribe,
  squadLogSearch,
  squadLogQuery,
  squadLogAppend,
  ensureLedgerSkill,
  pathMatchesOwned,
  ownedPathsOverlap,
};

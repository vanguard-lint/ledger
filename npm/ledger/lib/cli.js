'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { version: PKG_VERSION } = require('../package.json');
const { LedgerStore } = require('./store');
const { ERROR_CODES, LedgerError } = require('./validation');
const {
  printSkill,
  checkSkillUpdate,
  maybePrintSkillUpdateNotice,
  installSkill,
  updateSkill,
} = require('./skill');
const {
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
} = require('./squad');

const GROUP_MAP = Object.freeze({
  room: Object.freeze({
    init: 'init',
    create: 'create',
    read: 'read',
    summary: 'summary',
    vote: 'close-vote',
    close: 'close',
    replay: 'replay',
    export: 'export',
  }),
  seat: Object.freeze({
    join: 'join',
    renew: 'renew',
    release: 'release',
    list: 'seats',
    sweep: 'sweep-seats',
    grant: 'grant',
  }),
  item: Object.freeze({
    get: 'get-item',
    add: 'add-items',
    update: 'update-item',
    review: 'review-item',
  }),
  col: Object.freeze({
    add: 'add-column',
    update: 'update-column',
  }),
  msg: Object.freeze({
    send: 'send',
    inbox: 'inbox',
    ack: 'ack',
  }),
});

const GROUP_HELP = Object.freeze({
  room: [
    'ledger room — lifecycle, snapshots, voting, replay, and export',
    '',
    'Subcommands:',
    '  room init    --db <path>',
    '  room create  --workflow <id> --run <id> [--name main] [--project <id>] [--room-mode orchestrator|team|council] [--max-seats <n>] [--max-ttl <sec>] [--max-wip-per-node <n>] [--max-reopens <n>] [--roles <json>] [--close-quorum <json>] [--columns-json <array> | --columns-file <path|->] ',
    '  room read    --ledger <id> [--include-archived] [--include-deprecated] [--include-events] [--status <s>] [--assignee <node>]',
    '  room summary --ledger <id> [--stalled-mins 30] [--format markdown|json]',
    '  room vote    --ledger <id> [--secret <token>] --vote approve|veto [--reason <text>]',
    '  room close   --ledger <id> [--secret <token>]',
    '  room replay  --ledger <id>',
    '  room export  --ledger <id> --format markdown|csv [--out <path>] [--include-archived] [--include-deprecated] [--status <s>] [--assignee <node>]',
    '',
  ],
  seat: [
    'ledger seat — seat leases, TTL renewal, release, roster, and grants',
    '',
    'Subcommands:',
    '  seat join     --ledger <id> --node <id> [--role auto|leader|planner|auditor|steward|worker|<custom>] [--ttl 300]',
    '  seat renew    --ledger <id> [--secret <token>] [--ttl <sec>]',
    '  seat release  --ledger <id> [--secret <token>] [--target <node>] [--force-actor <type:id>]',
    '  seat list     --ledger <id> [--include-released]',
    '  seat sweep    --ledger <id>  (append-only soft-release of expired seats; preserves full history)',
    '  seat grant    --ledger <id> --node <id> [--can-add-item] [--update-scope none|assigned|all] [--can-add-column]',
    '',
  ],
  item: [
    'ledger item — work item queries and mutations (--json <payload> or --file <path|->)',
    '',
    'Subcommands:',
    '  item get     --ledger <id> --item <item_id|code> [--include-events]',
    '  item add     --ledger <id> [--actor <type:id>] [--secret <token>] --key <idem> [--attempt 1] --json <array> | --file <path|->',
    '  item update  --ledger <id> [--actor <type:id>] [--secret <token>] --key <idem> [--attempt 1] --item <id> --json <obj> | --file <path|->',
    '  item review  --ledger <id> [--secret <token>] --item <id|code> --verdict approve|reject --sha <commit_sha> [--reason <text>]',
    '',
  ],
  col: [
    'ledger col — typed custom column declarations (--json <payload> or --file <path|->)',
    '',
    'Subcommands:',
    '  col add     --ledger <id> [--actor <type:id>] [--secret <token>] --key <idem> [--attempt 1] --json <obj> | --file <path|->',
    '  col update  --ledger <id> [--actor <type:id>] [--secret <token>] --key <idem> [--attempt 1] --json <obj> | --file <path|->',
    '',
  ],
  msg: [
    'ledger msg — append-only coordination mailbox',
    '',
    'Subcommands:',
    '  msg send   --ledger <id> [--actor <type:id>] [--secret <token>] --to <node|*> [--kind info|question|conflict|decision] [--item <id>] [--correlation <id>] --body <text>',
    '  msg inbox  --ledger <id> [--node <id>] [--secret <token>] [--since-seq 0] [--include-acked] [--limit 50]',
    '  msg ack    --ledger <id> [--actor <type:id>] [--secret <token>] --ids <id1,id2,...>',
    '',
  ],
  watch: [
    'ledger watch — block until new messages arrive, target items finish, or the ledger closes',
    '',
    'Usage:',
    '  ledger watch --ledger <id> [--node <id>] [--secret <token>] [--since-seq 0] [--until-items-done <code1,code2|*>] [--until-closed] [--once] [--interval 500] [--timeout 300]',
    '',
  ],
  skill: [
    'ledger skill — self-describing agent skill and remote sync (GitHub index + SHA-256)',
    '',
    'Subcommands:',
    '  skill [show] [--principles]                                              Print SKILL.md (or adversarial-evolution.md)',
    '  skill check   [--global] [--index <url>]                                 Check local/bundled vs remote GitHub digest (ETag/24h TTL)',
    '  skill install [--global] [--agents auto|all|agents|claude|gemini] [--source bundled|remote] [--index <url>]',
    '  skill update  [--global] [--agents auto|all|agents|claude|gemini] [--index <url>]',
    '',
  ],
  squad: [
    'ledger squad — detached worker runner (opencode-first), ledger governance, and log-search agent memory',
    '',
    'Subcommands:',
    '  squad spawn  --ledger <id> --seat <node> --worktree <dir> --model <m> [--role worker|writer|reviewer|auditor|leader|observer] [--item <code> | --items <c1,c2|ITEM-1..ITEM-5>] [--brief <txt> | --prompt-file <p> | --prompt -] [--runner opencode|claude] [--env-file <p>] [--require-env K1,K2] [--fallback-models m1,m2] [--max-retries 2] [--max-rearms 2] [--ensure-skill auto|user|prompt|off] [--ttl 1800] [--idle-max 900] [--max-runtime 3600] [--wind-down 180] [--allow-non-git] [--isolated-target] [--release-seat]',
    '  squad status --ledger <id> [--seat <node>] [--idle-warn 300] [--format table|json]',
    '  squad logs   --ledger <id> --seat <node> [--tail 80] [--grep <pat>]',
    '  squad report --ledger <id> --seat <node> [--run <run_id>] [--json]',
    '  squad log    describe [--type <T>] [--cursor <c>] [--limit <n>]',
    '  squad log    search   --query "<FTS5>" [--type <T>] [--from <p>] [--through <p>] [--limit <n>]',
    '  squad log    query    --sql "SELECT ... FROM events ..." [--from <p>] [--through <p>]',
    '  squad log    append   --type <T> --data \'<json>\' [--ledger <id>] [--seat <node>] [--item <code>]',
    '  squad stop   --ledger <id> --seat <node> [--grace 5] [--release-seat]',
    '  squad resume --ledger <id> --seat <node> [--model <m>] [--brief <txt>] [--add-items <c1,c2|ITEM-1..ITEM-5>] [--clean-reset] [--new-session]',
    '',
  ],
});

function parseFlags(tokens) {
  const flags = {};
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '-h') {
      flags.help = true;
    } else if (token === '-v') {
      flags.version = true;
    } else if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = tokens[i + 1];
      if (next === undefined || (next.startsWith('--') && next !== '--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    }
  }
  return flags;
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const first = args[0];
  if (!first || first === '--help' || first === '-h' || first === 'help') {
    return { cmd: 'help', group: null, flags: {} };
  }
  if (first === '--version' || first === '-v' || first === 'version') {
    return { cmd: 'version', group: null, flags: {} };
  }
  if (first === 'watch') {
    const flags = parseFlags(args.slice(1));
    if (flags.help) return { cmd: 'help', group: 'watch', flags };
    return { cmd: 'watch', group: 'watch', flags };
  }
  if (first === 'skill') {
    const sub = args[1];
    if (sub === '--help' || sub === '-h' || sub === 'help') {
      return { cmd: 'help', group: 'skill', flags: {} };
    }
    if (!sub || sub.startsWith('-')) {
      const flags = parseFlags(args.slice(1));
      if (flags.help) return { cmd: 'help', group: 'skill', flags };
      return { cmd: 'skill-show', group: 'skill', flags };
    }
    if (sub === 'show' || sub === 'check' || sub === 'install' || sub === 'update') {
      const flags = parseFlags(args.slice(2));
      if (flags.help) return { cmd: 'help', group: 'skill', flags };
      return { cmd: `skill-${sub}`, group: 'skill', flags };
    }
    throw new LedgerError(
      ERROR_CODES.INVALID_INPUT,
      `unknown subcommand "${sub}" for "ledger skill" (expected: show, check, install, update)`
    );
  }
  if (first === 'squad') {
    const sub = args[1];
    if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
      return { cmd: 'help', group: 'squad', flags: {} };
    }
    if (sub === 'log') {
      const logSub = args[2];
      if (!logSub || logSub === '--help' || logSub === '-h' || logSub === 'help') {
        return { cmd: 'help', group: 'squad', flags: {} };
      }
      if (logSub === 'describe' || logSub === 'search' || logSub === 'query' || logSub === 'append') {
        const flags = parseFlags(args.slice(3));
        if (flags.help) return { cmd: 'help', group: 'squad', flags };
        return { cmd: `squad-log-${logSub}`, group: 'squad', flags };
      }
      throw new LedgerError(
        ERROR_CODES.INVALID_INPUT,
        `unknown subcommand "${logSub}" for "ledger squad log" (expected: describe, search, query, append)`
      );
    }
    if (
      sub === 'spawn' ||
      sub === 'status' ||
      sub === 'logs' ||
      sub === 'report' ||
      sub === 'stop' ||
      sub === 'resume' ||
      sub === '_run'
    ) {
      const flags = parseFlags(args.slice(2));
      if (flags.help) return { cmd: 'help', group: 'squad', flags };
      return { cmd: `squad-${sub}`, group: 'squad', flags };
    }
    throw new LedgerError(
      ERROR_CODES.INVALID_INPUT,
      `unknown subcommand "${sub}" for "ledger squad" (expected: spawn, status, logs, report, log, stop, resume)`
    );
  }
  if (Object.prototype.hasOwnProperty.call(GROUP_MAP, first)) {
    const sub = args[1];
    if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
      return { cmd: 'help', group: first, flags: {} };
    }
    const mapped = GROUP_MAP[first][sub];
    if (!mapped) {
      const valid = Object.keys(GROUP_MAP[first]).join(', ');
      throw new LedgerError(
        ERROR_CODES.INVALID_INPUT,
        `unknown subcommand "${sub}" for "ledger ${first}" (expected: ${valid})`
      );
    }
    const flags = parseFlags(args.slice(2));
    if (flags.help) return { cmd: 'help', group: first, flags };
    return { cmd: mapped, group: first, flags };
  }
  // Legacy flat command alias (backward-compatible)
  const flags = parseFlags(first.startsWith('-') ? args : args.slice(1));
  if (flags.help) return { cmd: 'help', group: null, flags };
  return { cmd: first, group: null, flags };
}

function parseActorFlag(raw) {
  if (!raw || typeof raw !== 'string' || !raw.includes(':')) {
    throw new LedgerError(
      ERROR_CODES.INVALID_INPUT,
      '--actor must use <type>:<id> format (e.g. node:planner or user:alice)'
    );
  }
  const idx = raw.indexOf(':');
  return { type: raw.slice(0, idx), id: raw.slice(idx + 1) };
}

function parseOptionalActorFlag(raw) {
  if (!raw) return undefined;
  return parseActorFlag(raw);
}

function getDbPath(flags) {
  if (typeof flags.db === 'string' && flags.db.length > 0) return flags.db;
  if (typeof process.env.LEDGER_DB === 'string' && process.env.LEDGER_DB.length > 0) {
    return process.env.LEDGER_DB;
  }
  return '.ledger/ledger.db';
}

function getSecretFlag(flags) {
  if (typeof flags.secret === 'string' && flags.secret.length > 0) return flags.secret;
  if (
    typeof process.env.LEDGER_SEAT_SECRET === 'string' &&
    process.env.LEDGER_SEAT_SECRET.length > 0
  ) {
    return process.env.LEDGER_SEAT_SECRET;
  }
  if (typeof process.env.LEDGER_SECRET === 'string' && process.env.LEDGER_SECRET.length > 0) {
    return process.env.LEDGER_SECRET;
  }
  return undefined;
}

function readJsonFileOrStdin(filePath) {
  const raw = filePath === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw.replace(/^\uFEFF/, ''));
}

function parseJsonFlag(flags, hint) {
  if (flags.file) {
    return readJsonFileOrStdin(flags.file);
  }
  if (flags.json) {
    return JSON.parse(flags.json);
  }
  const suffix = hint ? ` (e.g. ${hint})` : '';
  throw new LedgerError(
    ERROR_CODES.INVALID_INPUT,
    `provide --json <payload> or --file <path|->${suffix}`
  );
}

function printHelp(group = null) {
  if (group && GROUP_HELP[group]) {
    process.stdout.write(`${GROUP_HELP[group].join('\n')}\n`);
    return;
  }
  process.stdout.write(
    [
      `ledger v${PKG_VERSION} — event-sourced SQLite work ledger for multi-agent workflows`,
      '',
      'Usage: ledger <group> <subcommand> [--db .ledger/ledger.db] [flags]',
      '',
      'Command groups (run "ledger <group> --help" for flags):',
      '  room   init | create | read | summary | vote | close | replay | export',
      '  seat   join | renew | release | list | sweep | grant',
      '  item   get | add | update | review',
      '  col    add | update',
      '  msg    send | inbox | ack',
      '  watch  block until messages arrive, target items finish, or ledger closes',
      '  skill  show | install | update (agent skill & multi-agent principles)',
      '  squad  spawn | status | logs | report | log | stop | resume',
      '',
      'For AI agents:',
      '  ledger skill                Print full SKILL.md workflow and guardrails',
      '  ledger skill --principles   Print autonomous multi-orchestrator protocol',
      '  ledger skill install        Install into .agents/skills/ (--global for user scope)',
      '',
      'Global flags:',
      '  --help, -h     Show help',
      '  --version, -v  Print version',
      '',
    ].join('\n')
  );
}

function evaluateItemsDone(items, spec) {
  if (spec === '*' || spec === true) {
    if (items.length === 0) return { ready: false, summary: [] };
    const ready = items.every((it) => it.status === 'done');
    return {
      ready,
      summary: items.map((it) => ({
        item_id: it.item_id,
        code: it.code,
        status: it.status,
        version: it.version,
      })),
    };
  }
  const codes = String(spec)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (codes.length === 0) return { ready: false, summary: [] };
  const byCode = new Map(items.map((it) => [it.code, it]));
  const matched = [];
  for (const c of codes) {
    const it = byCode.get(c);
    if (!it) return { ready: false, summary: [] };
    matched.push(it);
  }
  return {
    ready: matched.every((it) => it.status === 'done'),
    summary: matched.map((it) => ({
      item_id: it.item_id,
      code: it.code,
      status: it.status,
      version: it.version,
    })),
  };
}

async function runCli(argv = process.argv) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    const out =
      err instanceof LedgerError
        ? err.toJSON()
        : { error: 'internal_error', message: err.message };
    process.stderr.write(`${JSON.stringify(out)}\n`);
    return 1;
  }

  const { cmd, group, flags } = parsed;
  if (cmd === 'help') {
    printHelp(group);
    if (!group) await maybePrintSkillUpdateNotice();
    return 0;
  }
  if (cmd === 'version') {
    process.stdout.write(`${PKG_VERSION}\n`);
    return 0;
  }

  if (
    cmd === 'skill-show' ||
    cmd === 'skill-check' ||
    cmd === 'skill-install' ||
    cmd === 'skill-update'
  ) {
    try {
      if (cmd === 'skill-show') {
        const res = printSkill({ principles: Boolean(flags.principles) });
        process.stdout.write(res.content);
        await maybePrintSkillUpdateNotice();
        return 0;
      }
      if (cmd === 'skill-check') {
        const res = await checkSkillUpdate({
          globalScope: Boolean(flags.global),
          indexUrl: flags.index,
          force: true,
        });
        process.stdout.write(`${JSON.stringify(res)}\n`);
        return 0;
      }
      if (cmd === 'skill-install') {
        const res = await installSkill({
          globalScope: Boolean(flags.global),
          agents: flags.agents || 'auto',
          source: flags.source || 'bundled',
          indexUrl: flags.index,
        });
        process.stdout.write(`${JSON.stringify(res)}\n`);
        return 0;
      }
      const res = await updateSkill({
        globalScope: Boolean(flags.global),
        agents: flags.agents || 'auto',
        indexUrl: flags.index,
      });
      process.stdout.write(`${JSON.stringify(res)}\n`);
      return 0;
    } catch (err) {
      const out =
        err instanceof LedgerError
          ? err.toJSON()
          : { error: 'internal_error', message: err.message };
      process.stderr.write(`${JSON.stringify(out)}\n`);
      return 1;
    }
  }

  if (!flags.ledger && typeof process.env.LEDGER_ID === 'string' && process.env.LEDGER_ID.length > 0) {
    flags.ledger = process.env.LEDGER_ID;
  }

  if (cmd.startsWith('squad-')) {
    const dbPath = getDbPath(flags);
    try {
      if (cmd === 'squad-_run') {
        await squadRunSupervisor(flags.state);
        return 0;
      }
      if (cmd === 'squad-spawn') {
        let brief = flags.brief ? String(flags.brief) : '';
        if (flags.prompt === '-') {
          brief = fs.readFileSync(0, 'utf8');
        }
        const splitCsv = (v) =>
          typeof v === 'string'
            ? v
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean)
            : [];
        const res = await squadSpawn({
          dbPath,
          ledgerId: flags.ledger,
          seat: flags.seat,
          worktree: flags.worktree || flags.workspace,
          model: flags.model,
          runnerName: flags.runner || 'opencode',
          role: flags.role || 'worker',
          ttlSec: flags.ttl !== undefined ? Number(flags.ttl) : 1800,
          itemRef: flags.item || null,
          itemsRef: flags.items || null,
          brief,
          promptFile: flags['prompt-file'] || null,
          envFile: flags['env-file'] || null,
          requireEnv: splitCsv(flags['require-env']),
          fallbackModels: splitCsv(flags['fallback-models']),
          maxRetries: flags['max-retries'] !== undefined ? Number(flags['max-retries']) : 2,
          maxRearms: flags['max-rearms'] !== undefined ? Number(flags['max-rearms']) : 2,
          ensureSkill: flags['ensure-skill'] || 'auto',
          idleMaxSec: flags['idle-max'] !== undefined ? Number(flags['idle-max']) : 900,
          maxRuntimeSec: flags['max-runtime'] !== undefined ? Number(flags['max-runtime']) : 3600,
          windDownSec: flags['wind-down'] !== undefined ? Number(flags['wind-down']) : null,
          allowNonGit: Boolean(flags['allow-non-git']),
          isolatedTarget: Boolean(flags['isolated-target']),
          releaseSeatOnExit: Boolean(flags['release-seat']),
          outputFormat: flags['output-format'] || 'json',
        });
        process.stdout.write(`${JSON.stringify(res)}\n`);
        return 0;
      }
      if (cmd === 'squad-status') {
        const format = flags.format || 'table';
        const res = squadStatus({
          dbPath,
          ledgerId: flags.ledger,
          seat: flags.seat || null,
          idleWarnSec: flags['idle-warn'] !== undefined ? Number(flags['idle-warn']) : 300,
          format,
        });
        if (format === 'json') {
          process.stdout.write(`${JSON.stringify(res)}\n`);
        } else {
          process.stdout.write(res.text);
        }
        return 0;
      }
      if (cmd === 'squad-logs') {
        const res = squadLogs({
          dbPath,
          seat: flags.seat,
          tail: flags.tail !== undefined ? Number(flags.tail) : 80,
          grep: flags.grep || null,
        });
        process.stdout.write(res.text);
        return 0;
      }
      if (cmd === 'squad-report') {
        const res = squadReport({
          dbPath,
          seat: flags.seat,
          runId: flags.run || null,
        });
        if (flags.json) {
          process.stdout.write(`${JSON.stringify(res)}\n`);
        } else {
          process.stdout.write(res.body);
          if (!res.body.endsWith('\n')) process.stdout.write('\n');
        }
        return 0;
      }
      if (cmd === 'squad-stop') {
        const res = await squadStop({
          dbPath,
          ledgerId: flags.ledger,
          seat: flags.seat,
          graceSec: flags.grace !== undefined ? Number(flags.grace) : 5,
          releaseSeat: Boolean(flags['release-seat']),
        });
        process.stdout.write(`${JSON.stringify(res)}\n`);
        return 0;
      }
      if (cmd === 'squad-resume') {
        const res = await squadResume({
          dbPath,
          ledgerId: flags.ledger,
          seat: flags.seat,
          model: flags.model || null,
          brief: flags.brief ? String(flags.brief) : '',
          addItemsRef: flags['add-items'] || null,
          cleanReset: Boolean(flags['clean-reset']),
          newSession: Boolean(flags['new-session']),
        });
        process.stdout.write(`${JSON.stringify(res)}\n`);
        return 0;
      }
      if (cmd === 'squad-log-describe') {
        const res = squadLogDescribe({
          dbPath,
          type: flags.type !== undefined ? (flags.type === 'null' ? null : String(flags.type)) : undefined,
          cursor: flags.cursor !== undefined ? Number(flags.cursor) : null,
          limit: flags.limit !== undefined ? Number(flags.limit) : null,
        });
        process.stdout.write(`${JSON.stringify(res)}\n`);
        return 0;
      }
      if (cmd === 'squad-log-search') {
        const res = squadLogSearch({
          dbPath,
          query: flags.query,
          type: flags.type || null,
          from: flags.from !== undefined ? Number(flags.from) : null,
          through: flags.through !== undefined ? Number(flags.through) : null,
          limit: flags.limit !== undefined ? Number(flags.limit) : null,
        });
        process.stdout.write(`${JSON.stringify(res)}\n`);
        return 0;
      }
      if (cmd === 'squad-log-query') {
        const res = squadLogQuery({
          dbPath,
          sql: flags.sql,
          from: flags.from !== undefined ? Number(flags.from) : null,
          through: flags.through !== undefined ? Number(flags.through) : null,
        });
        process.stdout.write(`${JSON.stringify(res)}\n`);
        return 0;
      }
      if (cmd === 'squad-log-append') {
        const res = squadLogAppend({
          dbPath,
          type: flags.type,
          data: flags.data,
          ledgerId: flags.ledger || null,
          seat: flags.seat || null,
          itemCode: flags.item || null,
        });
        process.stdout.write(`${JSON.stringify(res)}\n`);
        return 0;
      }
    } catch (err) {
      const out =
        err instanceof LedgerError
          ? err.toJSON()
          : { error: 'internal_error', message: err.message };
      process.stderr.write(`${JSON.stringify(out)}\n`);
      return 1;
    }
  }

  const dbPath = getDbPath(flags);
  let store;
  try {
    store = new LedgerStore(dbPath);
    const attempt = flags.attempt ? Number(flags.attempt) : 1;

    switch (cmd) {
      case 'init': {
        process.stdout.write(`${JSON.stringify({ ok: true, db: dbPath })}\n`);
        return 0;
      }
      case 'create': {
        let columns = [];
        if (flags['columns-file']) {
          columns = readJsonFileOrStdin(flags['columns-file']);
        } else if (flags['columns-json']) {
          columns = JSON.parse(flags['columns-json']);
        }
        const ledger = store.createLedger({
          workflow_id: flags.workflow,
          run_id: flags.run,
          name: flags.name || 'main',
          project_id: flags.project || null,
          room_mode: flags['room-mode'] || 'orchestrator',
          max_seats: flags['max-seats'] !== undefined ? Number(flags['max-seats']) : null,
          max_ttl_sec: flags['max-ttl'] !== undefined ? Number(flags['max-ttl']) : 1800,
          max_wip_per_node:
            flags['max-wip-per-node'] !== undefined ? Number(flags['max-wip-per-node']) : null,
          max_reopens: flags['max-reopens'] !== undefined ? Number(flags['max-reopens']) : null,
          role_limits: flags.roles ? JSON.parse(flags.roles) : null,
          close_quorum: flags['close-quorum'] ? JSON.parse(flags['close-quorum']) : null,
          columns,
        });
        process.stdout.write(`${JSON.stringify(ledger)}\n`);
        return 0;
      }
      case 'grant': {
        const grant = store.grantNode(flags.ledger, {
          node_id: flags.node,
          can_add_item: Boolean(flags['can-add-item']),
          update_scope: flags['update-scope'] || 'none',
          can_add_column: Boolean(flags['can-add-column']),
        });
        process.stdout.write(`${JSON.stringify(grant)}\n`);
        return 0;
      }
      case 'join': {
        const res = store.joinSeat({
          ledger_id: flags.ledger,
          node_id: flags.node,
          prefer_role: flags.role || 'auto',
          ttl_sec: flags.ttl !== undefined ? Number(flags.ttl) : 300,
        });
        process.stdout.write(`${JSON.stringify(res)}\n`);
        return 0;
      }
      case 'renew': {
        const res = store.renewSeat({
          ledger_id: flags.ledger,
          seat_secret: getSecretFlag(flags),
          ttl_sec: flags.ttl !== undefined ? Number(flags.ttl) : undefined,
        });
        process.stdout.write(`${JSON.stringify(res)}\n`);
        return 0;
      }
      case 'release': {
        const res = store.releaseSeat({
          ledger_id: flags.ledger,
          seat_secret: getSecretFlag(flags),
          target_node_id: flags.target,
          force_actor: parseOptionalActorFlag(flags['force-actor']),
        });
        process.stdout.write(`${JSON.stringify(res)}\n`);
        return 0;
      }
      case 'seats': {
        const seats = store.listSeats(flags.ledger, {
          include_released: Boolean(flags['include-released']),
        });
        process.stdout.write(`${JSON.stringify({ seats })}\n`);
        return 0;
      }
      case 'sweep-seats': {
        const res = store.sweepSeats(flags.ledger);
        process.stdout.write(`${JSON.stringify(res)}\n`);
        return 0;
      }
      case 'get-item': {
        const res = store.ledgerGetItem({
          ledger_id: flags.ledger,
          item: flags.item,
          include_events: Boolean(flags['include-events']),
        });
        process.stdout.write(`${JSON.stringify(res)}\n`);
        return 0;
      }
      case 'close-vote': {
        const res = store.closeVote({
          ledger_id: flags.ledger,
          seat_secret: getSecretFlag(flags),
          vote: flags.vote,
          reason: flags.reason || '',
        });
        process.stdout.write(`${JSON.stringify(res)}\n`);
        return 0;
      }
      case 'send': {
        const body =
          flags.body !== undefined
            ? String(flags.body)
            : parseJsonFlag(flags, 'ledger msg send --ledger <id> --to "*" --body "hello"').body;
        const res = store.sendMessage({
          ledger_id: flags.ledger,
          actor: parseOptionalActorFlag(flags.actor),
          seat_secret: getSecretFlag(flags),
          to_node_id: flags.to,
          kind: flags.kind || 'info',
          body,
          item_id: flags.item || null,
          correlation_id: flags.correlation || null,
        });
        process.stdout.write(`${JSON.stringify(res)}\n`);
        return 0;
      }
      case 'inbox': {
        const res = store.readInbox({
          ledger_id: flags.ledger,
          node_id: flags.node,
          seat_secret: getSecretFlag(flags),
          since_seq: flags['since-seq'] !== undefined ? Number(flags['since-seq']) : 0,
          include_acked: Boolean(flags['include-acked']),
          limit: flags.limit !== undefined ? Number(flags.limit) : 50,
        });
        process.stdout.write(`${JSON.stringify(res)}\n`);
        return 0;
      }
      case 'ack': {
        const ids =
          typeof flags.ids === 'string'
            ? flags.ids
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean)
            : parseJsonFlag(flags, 'ledger msg ack --ledger <id> --ids lm_1,lm_2');
        const res = store.ackMessages({
          ledger_id: flags.ledger,
          actor: parseOptionalActorFlag(flags.actor),
          seat_secret: getSecretFlag(flags),
          message_ids: ids,
        });
        process.stdout.write(`${JSON.stringify(res)}\n`);
        return 0;
      }
      case 'watch': {
        const sinceSeq = flags['since-seq'] !== undefined ? Number(flags['since-seq']) : 0;
        const intervalMs = Math.max(
          100,
          flags.interval !== undefined ? Number(flags.interval) : 500
        );
        const timeoutSec = flags.timeout !== undefined ? Number(flags.timeout) : 300;
        const deadline = Date.now() + timeoutSec * 1000;
        const once = flags.once !== 'false';
        const untilItemsDone = flags['until-items-done'];
        const untilClosed = Boolean(flags['until-closed']);
        const secret = getSecretFlag(flags);
        const checkInbox =
          Boolean(flags.node || secret) || (!untilItemsDone && !untilClosed);
        let cursor = sinceSeq;

        while (true) {
          if (checkInbox) {
            const res = store.readInbox({
              ledger_id: flags.ledger,
              node_id: flags.node,
              seat_secret: secret,
              since_seq: cursor,
              include_acked: false,
            });
            if (res.messages.length > 0) {
              cursor = res.last_seq;
              process.stdout.write(
                `${JSON.stringify({
                  ok: true,
                  timed_out: false,
                  reason: 'messages',
                  last_seq: cursor,
                  messages: res.messages,
                })}\n`
              );
              if (once) return 0;
            }
          }

          const state = store.ledgerRead({ ledger_id: flags.ledger });
          if (state.ledger.status === 'closed') {
            process.stdout.write(
              `${JSON.stringify({
                ok: true,
                timed_out: false,
                reason: 'ledger_closed',
                last_seq: cursor,
                messages: [],
              })}\n`
            );
            return 0;
          }

          if (untilItemsDone) {
            const check = evaluateItemsDone(state.items, untilItemsDone);
            if (check.ready) {
              process.stdout.write(
                `${JSON.stringify({
                  ok: true,
                  timed_out: false,
                  reason: 'items_done',
                  last_seq: cursor,
                  messages: [],
                  items_summary: check.summary,
                })}\n`
              );
              if (once) return 0;
            }
          }

          if (Date.now() >= deadline) {
            process.stdout.write(
              `${JSON.stringify({
                ok: true,
                timed_out: true,
                reason: 'timeout',
                last_seq: cursor,
                messages: [],
              })}\n`
            );
            return 0;
          }
          await new Promise((resolve) => setTimeout(resolve, intervalMs));
        }
      }
      case 'read': {
        const data = store.ledgerRead({
          ledger_id: flags.ledger,
          include_archived: Boolean(flags['include-archived']),
          include_deprecated_columns: Boolean(flags['include-deprecated']),
          include_events: Boolean(flags['include-events']),
          status: flags.status,
          assignee_node_id: flags.assignee,
        });
        process.stdout.write(`${JSON.stringify(data)}\n`);
        return 0;
      }
      case 'add-column': {
        const payload = parseJsonFlag(
          flags,
          'ledger col add --ledger <id> --key c1 --json \'{"key":"verdict","label":"Verdict","type":"text"}\''
        );
        const res = store.ledgerAddColumn({
          ledger_id: flags.ledger,
          actor: parseOptionalActorFlag(flags.actor),
          seat_secret: getSecretFlag(flags),
          idempotency_key: flags.key,
          attempt,
          ...payload,
        });
        process.stdout.write(`${JSON.stringify(res)}\n`);
        return 0;
      }
      case 'update-column': {
        const payload = parseJsonFlag(
          flags,
          'ledger col update --ledger <id> --key c2 --json \'{"key":"verdict","label":"Audit Verdict"}\''
        );
        const res = store.ledgerUpdateColumn({
          ledger_id: flags.ledger,
          actor: parseOptionalActorFlag(flags.actor),
          seat_secret: getSecretFlag(flags),
          idempotency_key: flags.key,
          attempt,
          ...payload,
        });
        process.stdout.write(`${JSON.stringify(res)}\n`);
        return 0;
      }
      case 'add-items': {
        const items = parseJsonFlag(
          flags,
          'ledger item add --ledger <id> --key b1 --json \'[{"code":"T1","title":"Task"}]\''
        );
        const res = store.ledgerAddItems({
          ledger_id: flags.ledger,
          actor: parseOptionalActorFlag(flags.actor),
          seat_secret: getSecretFlag(flags),
          idempotency_key: flags.key,
          attempt,
          items,
        });
        process.stdout.write(`${JSON.stringify(res)}\n`);
        return 0;
      }
      case 'update-item': {
        const payload = parseJsonFlag(
          flags,
          'ledger item update --ledger <id> --key u1 --item <id> --json \'{"expected_version":1,"set":{"status":"doing"}}\''
        );
        const res = store.ledgerUpdateItem({
          ledger_id: flags.ledger,
          actor: parseOptionalActorFlag(flags.actor),
          seat_secret: getSecretFlag(flags),
          idempotency_key: flags.key,
          attempt,
          item_id: flags.item || payload.item_id,
          ...payload,
        });
        process.stdout.write(`${JSON.stringify(res)}\n`);
        return 0;
      }
      case 'close': {
        const ledger = store.closeLedger(flags.ledger, {
          seat_secret: getSecretFlag(flags),
        });
        process.stdout.write(`${JSON.stringify(ledger)}\n`);
        return 0;
      }
      case 'replay': {
        const report = store.replayLedger(flags.ledger);
        process.stdout.write(`${JSON.stringify(report)}\n`);
        return report.ok ? 0 : 2;
      }
      case 'export': {
        const output = store.exportLedger({
          ledger_id: flags.ledger,
          format: flags.format || 'markdown',
          include_archived: Boolean(flags['include-archived']),
          include_deprecated_columns: Boolean(flags['include-deprecated']),
          status: flags.status,
          assignee_node_id: flags.assignee,
        });
        if (flags.out) {
          const outPath = path.resolve(flags.out);
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.writeFileSync(outPath, output, 'utf8');
          process.stdout.write(
            `${JSON.stringify({ ok: true, out: flags.out, format: flags.format || 'markdown' })}\n`
          );
        } else {
          process.stdout.write(output);
        }
        return 0;
      }
      case 'summary': {
        const summary = store.summarizeRoom({
          ledger_id: flags.ledger,
          stalled_mins: flags['stalled-mins'] !== undefined ? Number(flags['stalled-mins']) : 30,
        });
        if ((flags.format || 'markdown') === 'json') {
          const { markdown, ...rest } = summary;
          process.stdout.write(`${JSON.stringify(rest)}\n`);
        } else {
          process.stdout.write(summary.markdown);
        }
        return 0;
      }
      case 'review-item': {
        const res = store.reviewItem({
          ledger_id: flags.ledger,
          item_id: flags.item,
          seat_secret: getSecretFlag(flags),
          verdict: flags.verdict,
          sha: flags.sha,
          reason: flags.reason || '',
        });
        process.stdout.write(`${JSON.stringify(res)}\n`);
        return 0;
      }
      default:
        throw new LedgerError(
          ERROR_CODES.INVALID_INPUT,
          `unknown command: ${cmd} (run "ledger --help" or "ledger skill" for agent instructions)`
        );
    }
  } catch (err) {
    const out =
      err instanceof LedgerError
        ? err.toJSON()
        : { error: 'internal_error', message: err.message };
    process.stderr.write(`${JSON.stringify(out)}\n`);
    return 1;
  } finally {
    if (store) store.close();
  }
}

module.exports = { runCli };

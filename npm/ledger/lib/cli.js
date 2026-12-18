'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { LedgerStore } = require('./store');
const { ERROR_CODES, LedgerError } = require('./validation');

function parseArgs(argv) {
  const args = argv.slice(2);
  const cmd = args[0];
  const flags = {};
  for (let i = 1; i < args.length; i++) {
    const token = args[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    }
  }
  return { cmd, flags };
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

function getSecretFlag(flags) {
  if (typeof flags.secret === 'string' && flags.secret.length > 0) return flags.secret;
  if (typeof process.env.LEDGER_SECRET === 'string' && process.env.LEDGER_SECRET.length > 0) {
    return process.env.LEDGER_SECRET;
  }
  return undefined;
}

function parseJsonFlag(flags) {
  if (flags.file) {
    return JSON.parse(fs.readFileSync(flags.file, 'utf8'));
  }
  if (flags.json) {
    return JSON.parse(flags.json);
  }
  throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'provide --json <payload> or --file <path>');
}

function printHelp() {
  process.stdout.write(
    [
      'ledger — event-sourced SQLite work ledger for multi-agent workflows',
      '',
      'Commands:',
      '  init           --db <path>',
      '  create         --db <path> --workflow <id> --run <id> [--name main] [--project <id>] [--room-mode orchestrator|team|council] [--max-seats <n>] [--max-ttl <sec>] [--roles <json>] [--close-quorum <json>] [--columns-json <array> | --columns-file <path>]',
      '  grant          --db <path> --ledger <id> --node <id> [--can-add-item] [--update-scope none|assigned|all] [--can-add-column]',
      '  join           --db <path> --ledger <id> --node <id> [--role auto|leader|planner|auditor|steward|worker] [--ttl 300]',
      '  renew          --db <path> --ledger <id> [--secret <token>] [--ttl <sec>]',
      '  release        --db <path> --ledger <id> [--secret <token>] [--target <node>] [--force-actor <type:id>]',
      '  seats          --db <path> --ledger <id> [--include-released]',
      '  close-vote     --db <path> --ledger <id> [--secret <token>] --vote approve|veto [--reason <text>]',
      '  send           --db <path> --ledger <id> [--actor <type:id>] [--secret <token>] --to <node|*> [--kind info|question|conflict|decision] [--item <id>] [--correlation <id>] --body <text>',
      '  inbox          --db <path> --ledger <id> [--node <id>] [--secret <token>] [--since-seq 0] [--include-acked] [--limit 50]',
      '  ack            --db <path> --ledger <id> [--actor <type:id>] [--secret <token>] --ids <id1,id2,...>',
      '  watch          --db <path> --ledger <id> [--node <id>] [--secret <token>] [--since-seq 0] [--once] [--interval 500] [--timeout 300]',
      '  read           --db <path> --ledger <id> [--include-archived] [--include-deprecated] [--include-events] [--status <s>] [--assignee <node>]',
      '  add-column     --db <path> --ledger <id> [--actor <type:id>] [--secret <token>] --key <idem> [--attempt 1] --json <obj>',
      '  update-column  --db <path> --ledger <id> [--actor <type:id>] [--secret <token>] --key <idem> [--attempt 1] --json <obj>',
      '  add-items      --db <path> --ledger <id> [--actor <type:id>] [--secret <token>] --key <idem> [--attempt 1] --json <array>',
      '  update-item    --db <path> --ledger <id> [--actor <type:id>] [--secret <token>] --key <idem> [--attempt 1] --item <id> --json <obj>',
      '  close          --db <path> --ledger <id> [--secret <token>]',
      '  replay         --db <path> --ledger <id>',
      '  export         --db <path> --ledger <id> --format markdown|csv [--out <path>] [--include-archived] [--include-deprecated] [--status <s>] [--assignee <node>]',
      '',
    ].join('\n')
  );
}

async function runCli(argv = process.argv) {
  const { cmd, flags } = parseArgs(argv);
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    printHelp();
    return 0;
  }

  const dbPath = flags.db || '.ledger/ledger.db';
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
          columns = JSON.parse(fs.readFileSync(flags['columns-file'], 'utf8'));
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
        const body = flags.body !== undefined ? String(flags.body) : parseJsonFlag(flags).body;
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
        const ids = typeof flags.ids === 'string'
          ? flags.ids.split(',').map((s) => s.trim()).filter(Boolean)
          : parseJsonFlag(flags);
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
        const intervalMs = Math.max(100, flags.interval !== undefined ? Number(flags.interval) : 500);
        const timeoutSec = flags.timeout !== undefined ? Number(flags.timeout) : 300;
        const deadline = Date.now() + timeoutSec * 1000;
        const once = flags.once !== 'false';
        let cursor = sinceSeq;

        // Validate arguments immediately on first read
        while (true) {
          const res = store.readInbox({
            ledger_id: flags.ledger,
            node_id: flags.node,
            seat_secret: getSecretFlag(flags),
            since_seq: cursor,
            include_acked: false,
          });
          if (res.messages.length > 0) {
            cursor = res.last_seq;
            process.stdout.write(
              `${JSON.stringify({ ok: true, timed_out: false, last_seq: cursor, messages: res.messages })}\n`
            );
            if (once) return 0;
          }
          if (Date.now() >= deadline) {
            process.stdout.write(
              `${JSON.stringify({ ok: true, timed_out: true, last_seq: cursor, messages: [] })}\n`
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
        const payload = parseJsonFlag(flags);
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
        const payload = parseJsonFlag(flags);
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
        const items = parseJsonFlag(flags);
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
        const payload = parseJsonFlag(flags);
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
          process.stdout.write(`${JSON.stringify({ ok: true, out: flags.out, format: flags.format || 'markdown' })}\n`);
        } else {
          process.stdout.write(output);
        }
        return 0;
      }
      default:
        throw new LedgerError(ERROR_CODES.INVALID_INPUT, `unknown command: ${cmd}`);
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

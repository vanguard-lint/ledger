'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { redactSecrets } = require('./log-search');

const TERMINAL_STATUSES = Object.freeze([
  'DONE',
  'DONE_WITH_CONCERNS',
  'BLOCKED',
  'NEEDS_CONTEXT',
]);

const TERMINAL_SET = new Set(TERMINAL_STATUSES);

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

function stripAnsi(text) {
  return typeof text === 'string' ? text.replace(ANSI_RE, '') : '';
}

function validateReportPath(reportPath, reportsDir) {
  const resolvedReports = path.resolve(reportsDir);
  const resolvedTarget = path.resolve(reportPath);
  const rel = path.relative(resolvedReports, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`report_path must reside inside ${resolvedReports}`);
  }
  return resolvedTarget;
}

function stripMarkdownDecor(line) {
  return String(line || '')
    .trim()
    .replace(/^[>\-*+#\s]+/, '')
    .replace(/[*`]/g, '')
    .trim();
}

function parseReportVerdict(markdownText) {
  if (typeof markdownText !== 'string' || markdownText.trim().length < 10) {
    return { valid: false, format: 'none', status: null, verdict: null, error: 'report is empty or missing' };
  }

  // 1. Primary: last fenced ```json ... ``` block
  const fenceRe = /```json\s*\r?\n([\s\S]*?)```/gi;
  let match;
  let lastValid = null;
  while ((match = fenceRe.exec(markdownText)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim());
      if (parsed && typeof parsed === 'object' && typeof parsed.status === 'string') {
        const st = parsed.status.trim().toUpperCase();
        if (TERMINAL_SET.has(st)) {
          lastValid = {
            status: st,
            commit_sha: parsed.commit_sha || null,
            summary: typeof parsed.summary === 'string' ? parsed.summary.trim() : '',
            evidence: Array.isArray(parsed.evidence) ? parsed.evidence.map(String) : [],
            concerns: Array.isArray(parsed.concerns) ? parsed.concerns.map(String) : [],
            blocker: parsed.blocker ? String(parsed.blocker) : null,
            review_verdict:
              typeof parsed.review_verdict === 'string'
                ? parsed.review_verdict.trim().toLowerCase()
                : null,
            ext: parsed.ext && typeof parsed.ext === 'object' ? parsed.ext : null,
          };
          // Kept off JSON output; lets squad find required columns placed beside `ext`.
          Object.defineProperty(lastValid, 'raw', { value: parsed, enumerable: false });
        }
      }
    } catch {
      // ignore malformed block and continue checking later blocks
    }
  }
  if (lastValid) {
    return {
      valid: true,
      format: 'json_fence',
      status: lastValid.status,
      verdict: lastValid,
      error: null,
    };
  }

  // 2. Fallback: markdown-tolerant STATUS: <TOKEN> header
  const lines = markdownText.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const clean = stripMarkdownDecor(lines[i]);
    const m = clean.match(/^status\s*:\s*(DONE_WITH_CONCERNS|DONE|BLOCKED|NEEDS_CONTEXT)\b/i);
    if (m) {
      const st = m[1].toUpperCase();
      return {
        valid: true,
        format: 'fallback_header',
        status: st,
        verdict: {
          status: st,
          commit_sha: null,
          summary: '',
          evidence: [],
          concerns: [],
          blocker: null,
          review_verdict: null,
          ext: null,
        },
        error: null,
      };
    }
  }

  return {
    valid: false,
    format: 'none',
    status: null,
    verdict: null,
    error: 'missing terminal verdict JSON block or STATUS header',
  };
}

function readReportFile(reportPath, reportsDir) {
  const safePath = validateReportPath(reportPath, reportsDir);
  if (!fs.existsSync(safePath)) {
    return {
      exists: false,
      report_path: safePath,
      sha256: null,
      body: '',
      parsed: parseReportVerdict(''),
    };
  }
  const raw = fs.readFileSync(safePath, 'utf8');
  const redacted = redactSecrets(raw);
  const sha256 = crypto.createHash('sha256').update(redacted, 'utf8').digest('hex');
  return {
    exists: true,
    report_path: safePath,
    sha256,
    body: redacted,
    parsed: parseReportVerdict(redacted),
  };
}

/** Limits the supervisor enforces, plus the habits that keep a worker inside them. */
function turnLimitRules({ maxRuntimeSec, idleMaxSec, canCommit }) {
  if (!maxRuntimeSec || !idleMaxSec) return [];
  const mins = (sec) => `${Math.max(1, Math.round(sec / 60))} min`;
  return [
    `- Each turn is limited to ${mins(maxRuntimeSec)}; ${mins(idleMaxSec)} without output counts as a hang and ends the turn. A running command prints nothing until it returns.`,
    '- Run builds or tests that may exceed 5 min in the background with output redirected to a git-ignored log, poll it with sleeps of 60s or less, and read the real exit code. Stop background processes before finishing.',
    canCommit
      ? '- Commit work in progress on your branch after each meaningful step; uncommitted work is hard to recover if the turn ends.'
      : null,
    '- Record key findings, failed approaches, and the next step as `MemoryNote` events; they are handed to the next turn.',
  ].filter(Boolean);
}

function composePrompt({
  ledgerId,
  seat,
  role,
  runId,
  worktree,
  branch,
  headSha,
  dbPath,
  eventsDbPath,
  reportPath,
  brief,
  item,
  items,
  requiredColumns,
  ownedPaths,
  unreadMessages,
  roomSummary,
  resumeHandoff,
  skillFallbackText,
  limits,
}) {
  const parts = [];

  // LAYER 1 — RUNTIME CONTEXT & EVENT MEMORY
  parts.push(
    [
      '[LAYER 1 — RUNTIME CONTEXT & EVENT MEMORY]',
      `Room: ${ledgerId} | Seat: ${seat} (role: ${role}) | Run: ${runId}`,
      `Worktree: ${worktree} (branch: ${branch || 'detached'}, HEAD: ${headSha || 'none'})`,
      'Env vars already exported: $LEDGER_SEAT_SECRET, $LEDGER_DB, $LEDGER_ID, $LEDGER_SEAT',
      '',
      'Use the log tools to find relevant information in your event history (NEVER use file read/write tools on `.ledger/` outside your worktree — use the CLI below only):',
      '- `ledger squad log describe --db "$LEDGER_DB"` (discover event types; add `--type <T>` for field kinds & samples)',
      '- `ledger squad log search --db "$LEDGER_DB" --query "<FTS5>"` (BM25 search across ledger decisions, reviews, reports, errors, and notes)',
      '- `ledger squad log query --db "$LEDGER_DB" --sql "SELECT ... FROM events ..."` (read-only SQL over full event history)',
      `- \`ledger squad log append --db "$LEDGER_DB" --ledger ${ledgerId} --seat ${seat}${item ? ` --item ${item.code}` : ''} --type MemoryNote --data '<json>'\` (record verbatim discoveries without creating repo files)`,
    ].join('\n')
  );

  // LAYER 2 — ROLE, SCOPE & OPERATING RULES
  const scopeText =
    ownedPaths && ownedPaths.length > 0
      ? ownedPaths.join(', ')
      : role === 'leader' || role === 'observer'
        ? 'room-level (leader/observer)'
        : 'unrestricted (no owned_paths declared on item)';
  parts.push(
    [
      '[LAYER 2 — ROLE, SCOPE & OPERATING RULES]',
      `- Work strictly inside ${worktree}. Do not edit files outside it.`,
      `- Allowed paths (owned_paths): ${scopeText}. Edits outside owned_paths fail post-exit verification.`,
      '- Do not start unrelated tasks or weaken CI/lint gates.',
      '- Delete any temporary scratch or probe files before finishing so `git status` stays clean.',
      '- Do NOT create report or memory markdown files on disk (inside OR outside the git repository); return your report ONLY in your final assistant response (LAYER 4).',
      ...turnLimitRules(limits || {}),
    ].join('\n')
  );

  // LAYER 3 — TASK BRIEF, LEDGER STATE & INBOX
  const l3 = ['[LAYER 3 — TASK BRIEF, LEDGER STATE & INBOX]'];
  if (brief) l3.push(brief.trim());
  const boundList = Array.isArray(items) && items.length > 0 ? items : item ? [item] : [];
  if (boundList.length === 1) {
    const single = boundList[0];
    l3.push(
      '',
      `Bound Item: ${single.code} (${single.item_id}) — ${single.title}`,
      `Status: ${single.status} | Assignee: ${single.assignee_node_id || 'unassigned'} | requires_review: ${Boolean(single.requires_review)}`,
      single.description ? `Description: ${single.description}` : null,
      single.refs && single.refs.pending_review_sha
        ? `Pending review SHA: ${single.refs.pending_review_sha}`
        : null,
      requiredColumns && requiredColumns.length > 0
        ? `Required columns for DONE: ${requiredColumns.join(', ')}`
        : null
    );
  } else if (boundList.length > 1) {
    const remaining = boundList.filter((it) => it.status !== 'done');
    const doneCount = boundList.length - remaining.length;
    l3.push(
      '',
      `Assigned Items (${boundList.length} total, ${doneCount} done, ${remaining.length} remaining):`,
      'You are assigned ONLY these items (update_scope: assigned). Work through ALL remaining assigned items sequentially, transitioning each `todo -> doing -> done` (or `blocked`/`concern`) in the ledger. Do NOT declare DONE until every assigned item is finished.'
    );
    const preview = remaining.slice(0, 40);
    for (const it of preview) {
      l3.push(`- ${it.code} (${it.status}) — ${it.title}`);
    }
    if (remaining.length > preview.length) {
      l3.push(
        `- ... and ${remaining.length - preview.length} more assigned item(s) through ${remaining[remaining.length - 1].code} (use \`ledger item get --item <code>\` to inspect each)`
      );
    }
    if (requiredColumns && requiredColumns.length > 0) {
      l3.push(`Required columns for DONE: ${requiredColumns.join(', ')}`);
    }
  }
  if (unreadMessages && unreadMessages.length > 0) {
    l3.push('', 'Unread Ledger Messages:');
    for (const m of unreadMessages) {
      l3.push(`- [${m.kind}] from ${m.from_type}:${m.from_id} (seq ${m.seq}): ${m.body}`);
    }
  }
  if (roomSummary) {
    l3.push('', 'Room Summary:', roomSummary.trim());
  }
  if (resumeHandoff) {
    l3.push('', 'Resume Handoff:', resumeHandoff.trim());
  }
  parts.push(l3.filter((x) => x !== null && x !== undefined).join('\n'));

  // LAYER 4 — MANDATORY OUTPUT & REPORT CONTRACT
  const reviewField =
    role === 'reviewer' || role === 'auditor' || role === 'judge'
      ? ',\n  "review_verdict": "approve | reject"'
      : '';
  const extField =
    requiredColumns && requiredColumns.length > 0
      ? `,\n  "ext": { ${requiredColumns.map((k) => `"${k}": "<required for DONE>"`).join(', ')} }`
      : '';
  parts.push(
    [
      '[LAYER 4 — MANDATORY OUTPUT & REPORT CONTRACT]',
      'Do NOT write report files to disk (runners like opencode block writes outside your worktree).',
      'End your final assistant response with a concise markdown report containing ONE fenced ```json verdict block (the supervisor automatically harvests and persists it):',
      '```json',
      '{',
      '  "status": "DONE | DONE_WITH_CONCERNS | BLOCKED | NEEDS_CONTEXT",',
      '  "commit_sha": "<git sha or null>",',
      '  "summary": "<1-3 sentence factual summary>",',
      '  "evidence": ["<exact verification commands and pass/fail results>"],',
      '  "concerns": [],',
      `  "blocker": null${reviewField}${extField}`,
      '}',
      '```',
      'Omitting the ```json verdict block in your final response triggers an automatic wake-up (re-arm).',
    ].join('\n')
  );

  // LAYER 5 — SKILL FALLBACK (conditional)
  if (skillFallbackText) {
    parts.push(['[LAYER 5 — LEDGER RUNTIME SKILL]', skillFallbackText.trim()].join('\n'));
  }

  return parts.join('\n\n') + '\n';
}

function composeRearmPrompt({
  attempt,
  maxRearms,
  reason,
  worktree,
  headSha,
  dirtyFiles,
  outOfScopeFiles,
  missingColumns,
  remainingItems,
  logTail,
  reportPath,
  dbPath,
  itemCode,
  briefText,
  handoff,
  limits,
}) {
  const lines = [
    `[WAKE-UP / RE-ARM attempt ${attempt}/${maxRearms}]`,
    `Reason: ${reason}`,
    `Worktree: ${worktree} | HEAD: ${headSha || 'none'}`,
    `Dirty files: ${dirtyFiles && dirtyFiles.length ? dirtyFiles.join(', ') : 'none'}`,
  ];
  if (outOfScopeFiles && outOfScopeFiles.length) {
    lines.push(`Out-of-scope files (violate owned_paths): ${outOfScopeFiles.join(', ')}`);
  }
  if (missingColumns && missingColumns.length) {
    lines.push(
      `Missing required_for_done columns: ${missingColumns.join(', ')} — put them in the verdict's "ext" object`
    );
  }
  if (remainingItems && remainingItems.length) {
    const shown = remainingItems.slice(0, 20).map((it) => `${it.code} (${it.status})`).join(', ');
    const more = remainingItems.length > 20 ? ` (+${remainingItems.length - 20} more)` : '';
    lines.push(
      `Remaining unfinished assigned items (${remainingItems.length}): ${shown}${more} — finish and mark them done before declaring DONE`
    );
  }
  lines.push(
    '',
    'If your earlier work on this task is visible above, continue from it. If not, rely on the task and handoff below.'
  );
  // The runner may silently open an empty session, so the original task always travels along.
  if (briefText && briefText.trim()) {
    lines.push('', `Original task${itemCode ? ` (${itemCode})` : ''}:`, briefText.trim());
  }
  if (handoff && handoff.trim()) lines.push('', 'Handoff from earlier turns:', handoff.trim());
  const rules = turnLimitRules(limits || {});
  if (rules.length) lines.push('', 'Operating limits:', ...rules);
  lines.push(
    '',
    'Use the log tools to find relevant information in your event history if needed (NEVER use file read/write tools on `.ledger/` outside your worktree):',
    '- `ledger squad log search --db "$LEDGER_DB" --query "<terms>"`',
    '',
    'Action required:',
    '1. Inspect your current worktree (`git status`, `git diff`) — do NOT redo completed work.',
    '2. Continue the task and fix the issue above (commit/clean dirty files, revert out-of-scope edits, or fill required fields) OR honestly declare BLOCKED / NEEDS_CONTEXT.',
    '3. End your final assistant response with the concise markdown report and the mandatory ```json verdict block (do NOT write report files to disk; the supervisor harvests and saves it automatically).'
  );
  if (logTail && logTail.trim()) {
    lines.push('', 'Last log lines:', logTail.trim());
  }
  return lines.join('\n') + '\n';
}

/** Short final turn in the same session, so work and reasoning survive the time limit. */
function composeWindDownPrompt({ windDownSec, canCommit }) {
  return [
    `[WIND-DOWN] This turn reached its time limit. You have about ${Math.max(1, Math.floor(windDownSec / 60))} min to hand over. Do not start new work or long commands.`,
    canCommit
      ? '1. Commit work in progress on your current branch (message prefix `wip:`, keeping any trailers the repository requires). Stay inside owned_paths and do not push.'
      : '1. Do not commit anything.',
    '2. Reply with a short handoff: what is done, what you verified and the result, approaches that failed and why, and the exact next step.',
    '3. Include the ```json verdict block only if the whole task is already complete and verified. Otherwise leave it out; you will be resumed.',
  ].join('\n') + '\n';
}

module.exports = {
  TERMINAL_STATUSES,
  stripAnsi,
  validateReportPath,
  parseReportVerdict,
  readReportFile,
  composePrompt,
  composeRearmPrompt,
  composeWindDownPrompt,
};

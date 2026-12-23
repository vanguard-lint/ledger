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
  requiredColumns,
  ownedPaths,
  unreadMessages,
  roomSummary,
  resumeHandoff,
  skillFallbackText,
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
      `- \`ledger squad log append --db "$LEDGER_DB" --ledger ${ledgerId} --seat ${seat} --type MemoryNote --data '<json>'\` (record verbatim discoveries without creating repo files)`,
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
    ].join('\n')
  );

  // LAYER 3 — TASK BRIEF, LEDGER STATE & INBOX
  const l3 = ['[LAYER 3 — TASK BRIEF, LEDGER STATE & INBOX]'];
  if (brief) l3.push(brief.trim());
  if (item) {
    l3.push(
      '',
      `Bound Item: ${item.code} (${item.item_id}) — ${item.title}`,
      `Status: ${item.status} | Assignee: ${item.assignee_node_id || 'unassigned'} | requires_review: ${Boolean(item.requires_review)}`,
      item.description ? `Description: ${item.description}` : null,
      item.refs && item.refs.pending_review_sha
        ? `Pending review SHA: ${item.refs.pending_review_sha}`
        : null,
      requiredColumns && requiredColumns.length > 0
        ? `Required columns for DONE: ${requiredColumns.join(', ')}`
        : null
    );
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
  logTail,
  reportPath,
  dbPath,
  itemCode,
  briefText,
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
  // A re-arm starts a fresh model session, so the original task must travel with it.
  if (briefText && briefText.trim()) {
    lines.push('', `Original task${itemCode ? ` (${itemCode})` : ''}:`, briefText.trim());
  }
  lines.push(
    '',
    'Use the log tools to find relevant information in your event history if needed (NEVER use file read/write tools on `.ledger/` outside your worktree):',
    '- `ledger squad log search --db "$LEDGER_DB" --query "<terms>"`',
    '',
    'Action required:',
    '1. Inspect your current worktree (`git status`, `git diff`) — do NOT redo completed work.',
    '2. Fix the issue above (commit/clean dirty files, revert out-of-scope edits, or fill required fields) OR honestly declare BLOCKED / NEEDS_CONTEXT.',
    '3. End your final assistant response with the concise markdown report and the mandatory ```json verdict block (do NOT write report files to disk; the supervisor harvests and saves it automatically).'
  );
  if (logTail && logTail.trim()) {
    lines.push('', 'Last log lines:', logTail.trim());
  }
  return lines.join('\n') + '\n';
}

module.exports = {
  TERMINAL_STATUSES,
  stripAnsi,
  validateReportPath,
  parseReportVerdict,
  readReportFile,
  composePrompt,
  composeRearmPrompt,
};

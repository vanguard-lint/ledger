'use strict';

const { resolveBinary } = require('./resolve-binary');

const PERMISSION_MODES = ['acceptEdits', 'auto', 'dontAsk', 'plan', 'bypassPermissions'];
const DEFAULT_ALLOWED_TOOLS = [
  'Bash(ledger *)',
  'Bash(git status *)',
  'Bash(git diff *)',
  'Bash(git log *)',
  'Bash(git add *)',
  'Bash(git commit *)',
];

function clip(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return String(text ?? '').slice(0, 4096);
}

function describeBlock(block) {
  if (!block || typeof block !== 'object') return null;
  if (block.type === 'text' && block.text && block.text.trim()) return { kind: 'text', text: block.text };
  if (block.type === 'tool_use') return { kind: `tool:${block.name}`, text: clip(block.input || {}) };
  if (block.type === 'tool_result') {
    return { kind: block.is_error ? 'tool_error' : 'tool_result', text: clip(block.content) };
  }
  return null;
}

/** Maps one `stream-json` object to journal events. `[]` means "recognized, nothing to record". */
function extractEvents(obj) {
  if (obj.type === 'assistant' || obj.type === 'user') {
    // Subagent turns must never be harvested as the worker's own final report.
    const nested = Boolean(obj.parent_tool_use_id);
    const content = obj.message && obj.message.content;
    const blocks = Array.isArray(content) ? content : [];
    const events = blocks
      .map(describeBlock)
      .filter(Boolean)
      .map((e) => ((nested || obj.type === 'user') && e.kind === 'text' ? { ...e, kind: 'context' } : e));
    if (obj.error) events.push({ kind: 'error', text: `claude_error=${clip(obj.error)}` });
    return events;
  }
  if (obj.type === 'result') {
    const summary = `turns=${obj.num_turns ?? '?'} cost_usd=${obj.total_cost_usd ?? '?'} denials=${(obj.permission_denials || []).length}`;
    if (obj.is_error || (obj.subtype && obj.subtype !== 'success')) {
      return [{ kind: 'error', text: `${obj.subtype || 'error'}: ${clip(obj.result || obj.errors || '')} (${summary})` }];
    }
    return [{ kind: 'result', text: summary }];
  }
  if (obj.type === 'system' && obj.subtype === 'init') {
    return [{ kind: 'system', text: `model=${obj.model} permission_mode=${obj.permissionMode}` }];
  }
  return typeof obj.type === 'string' ? [] : null;
}

module.exports = {
  name: 'claude',
  binary: 'claude',
  resolveBinary: () => resolveBinary('claude'),
  // The prompt goes through stdin: no argv size limit, no prompt text in process listings.
  promptViaStdin: true,
  buildArgs({ model, outputFormat, sessionId }) {
    const mode = process.env.LEDGER_CLAUDE_PERMISSION_MODE || 'acceptEdits';
    if (!PERMISSION_MODES.includes(mode)) {
      throw new Error(
        `invalid LEDGER_CLAUDE_PERMISSION_MODE "${mode}" (supported: ${PERMISSION_MODES.join(', ')})`
      );
    }
    const extra = (process.env.LEDGER_CLAUDE_ALLOWED_TOOLS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const args = ['-p'];
    if (outputFormat === 'text') args.push('--output-format', 'text');
    else args.push('--output-format', 'stream-json', '--verbose');
    args.push('--model', model, '--permission-mode', mode);
    if (sessionId) args.push('--resume', sessionId);
    args.push('--allowedTools', [...DEFAULT_ALLOWED_TOOLS, ...extra].join(','));
    return args;
  },
  /** Session ID carried by every stream-json event, or null. */
  parseSessionId(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
    try {
      const { session_id: id } = JSON.parse(trimmed);
      return typeof id === 'string' && id ? id : null;
    } catch {
      return null;
    }
  },
  parseLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
    try {
      return extractEvents(JSON.parse(trimmed));
    } catch {
      return null;
    }
  },
  // Match named errors, not bare numbers: stream-json is full of UUIDs containing "429" or "401".
  classifyFailure(logTail, exitCode, signal) {
    if (exitCode === 0) return 'CLEAN_EXIT';
    if (/not logged in|authentication_(failed|error)|invalid api key|"api_error_status":40[13]\b|oauth token (has )?expired/i.test(logTail)) return 'AUTH_ERROR';
    if (/rate_limit|overloaded(_error)?|usage limit|hit your .{0,20}limit|"api_error_status":(429|529)\b/i.test(logTail)) return 'RATE_LIMITED';
    if (/model_not_found|issue with the selected model|"api_error_status":404\b/i.test(logTail)) return 'MODEL_UNAVAILABLE';
    if (/no conversation found with session/i.test(logTail)) return 'SESSION_LOST';
    if (/prompt is too long|context.{0,10}(length|limit|window).{0,20}exceed|maximum context/i.test(logTail)) return 'CONTEXT_LIMIT';
    if (signal === 'SIGTERM' || signal === 'SIGKILL') return 'KILLED';
    return 'CRASH';
  },
};

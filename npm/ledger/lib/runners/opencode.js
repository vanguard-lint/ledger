'use strict';

const { spawnSync } = require('node:child_process');
const { resolveBinary } = require('./resolve-binary');

const resolveOpencodeBinary = () => resolveBinary('opencode');

function extractTextFromJsonEvent(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const kind = obj.type || obj.event || 'event';
  if (typeof obj.text === 'string' && obj.text.trim()) {
    return { kind, text: obj.text };
  }
  if (obj.part && typeof obj.part === 'object') {
    if (typeof obj.part.text === 'string' && obj.part.text.trim()) {
      return { kind: obj.part.type || kind, text: obj.part.text };
    }
    if (obj.part.tool) {
      return {
        kind: `tool:${obj.part.tool}`,
        text: JSON.stringify(obj.part.state || obj.part.input || obj.part).slice(0, 4096),
      };
    }
  }
  if (obj.error) {
    const msg = typeof obj.error === 'string' ? obj.error : JSON.stringify(obj.error);
    return { kind: 'error', text: msg };
  }
  return null;
}

let _cachedHelp = null;
function opencodeHelpFlags(bin) {
  if (_cachedHelp !== null) return _cachedHelp;
  const res = spawnSync(bin, ['run', '--help'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const text = `${res.stdout || ''}\n${res.stderr || ''}`;
  _cachedHelp = {
    hasAuto: /--auto\b/.test(text),
    hasFile: /--file\b/.test(text),
  };
  return _cachedHelp;
}

/**
 * Keep only lines that can describe a runner failure. NDJSON events other than
 * `error` carry IDs, timestamps, and file contents whose digits or wording
 * (`...e401b...`, "rate limit") must not decide the failure class.
 */
function errorLines(tail) {
  return String(tail || '')
    .split(/\r?\n/)
    .filter((line, idx) => {
      const text = line.trim();
      if (!text.startsWith('{')) return !(idx === 0 && /\}$/.test(text)); // the tail may start mid-event
      try {
        const event = JSON.parse(text);
        return !event.type || event.type === 'error';
      } catch {
        return !/^\{"type":"(?!error)/.test(text);
      }
    })
    .join('\n');
}

module.exports = {
  name: 'opencode',
  binary: 'opencode',
  resolveBinary: resolveOpencodeBinary,
  buildArgs({ model, promptFile, promptText, outputFormat }) {
    const bin = resolveOpencodeBinary();
    const caps = opencodeHelpFlags(bin);
    const args = ['run'];
    if (caps.hasAuto) args.push('--auto');
    if (outputFormat === 'text') {
      args.push('--print-logs');
    } else {
      args.push('--format', 'json');
    }
    args.push('-m', model);
    // On Windows, pass --file to avoid Win32 32KB argv/quoting limits;
    // on POSIX, pass promptText inline so opencode never rejects out-of-worktree --file paths.
    if (process.platform === 'win32' && promptFile && caps.hasFile) {
      args.push('--file', promptFile, 'Follow all instructions in the attached prompt file.');
    } else {
      args.push(promptText);
    }
    return args;
  },
  parseLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
    try {
      const obj = JSON.parse(trimmed);
      return extractTextFromJsonEvent(obj);
    } catch {
      return null;
    }
  },
  classifyFailure(rawTail, exitCode, signal) {
    if (exitCode === 0) return 'CLEAN_EXIT';
    const logTail = errorLines(rawTail);
    if (/(?<![\w-])429(?![\w-])|rate.?limit|quota/i.test(logTail)) return 'RATE_LIMITED';
    if (/(?<![\w-])40[13](?![\w-])|unauthorized|invalid.?api.?key/i.test(logTail)) return 'AUTH_ERROR';
    if (/ModelUnavailable|not supported|model.*not found/i.test(logTail)) return 'MODEL_UNAVAILABLE';
    if (/context.*length|maximum context|token limit/i.test(logTail)) return 'CONTEXT_LIMIT';
    if (signal === 'SIGTERM' || signal === 'SIGKILL') return 'KILLED';
    return 'CRASH';
  },
};

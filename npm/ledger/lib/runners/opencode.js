'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function resolveOpencodeBinary() {
  if (process.platform !== 'win32') return 'opencode';
  const res = spawnSync('where.exe', ['opencode'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (res.status !== 0 || !res.stdout) return 'opencode';
  const candidates = res.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const c of candidates) {
    if (c.toLowerCase().endsWith('.exe') && fs.existsSync(c)) return c;
    if (c.toLowerCase().endsWith('.cmd') && fs.existsSync(c)) {
      try {
        const body = fs.readFileSync(c, 'utf8');
        const m = body.match(/"%dp0%\\([^"]+\.exe)"/i);
        if (m) {
          const resolved = path.join(path.dirname(c), m[1]);
          if (fs.existsSync(resolved)) return resolved;
        }
      } catch {
        // continue
      }
    }
  }
  return candidates[0] || 'opencode';
}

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

module.exports = {
  name: 'opencode',
  binary: 'opencode',
  resolveBinary: resolveOpencodeBinary,
  buildArgs({ model, promptFile, promptText, outputFormat }) {
    const args = ['run', '--auto'];
    if (outputFormat === 'text') {
      args.push('--print-logs');
    } else {
      args.push('--format', 'json');
    }
    args.push('-m', model);
    if (promptFile) {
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
  classifyFailure(logTail, exitCode, signal) {
    if (exitCode === 0) return 'CLEAN_EXIT';
    if (/429|rate.?limit|quota/i.test(logTail)) return 'RATE_LIMITED';
    if (/401|403|unauthorized|invalid.?api.?key/i.test(logTail)) return 'AUTH_ERROR';
    if (/ModelUnavailable|not supported|model.*not found/i.test(logTail)) return 'MODEL_UNAVAILABLE';
    if (/context.*length|maximum context|token limit/i.test(logTail)) return 'CONTEXT_LIMIT';
    if (signal === 'SIGTERM' || signal === 'SIGKILL') return 'KILLED';
    return 'CRASH';
  },
};

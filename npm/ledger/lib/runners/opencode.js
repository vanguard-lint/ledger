'use strict';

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
  buildArgs({ model, promptText, outputFormat }) {
    if (outputFormat === 'text') {
      return ['run', '--print-logs', '-m', model, promptText];
    }
    return ['run', '--format', 'json', '-m', model, promptText];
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

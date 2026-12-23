'use strict';

const opencode = require('./opencode');
const claude = require('./claude');

// Tests pick the wire protocol to imitate; the default stays opencode NDJSON.
const protocol = () => (process.env.LEDGER_MOCK_RUNNER_PROTOCOL === 'claude' ? claude : opencode);

module.exports = {
  name: 'mock',
  binary: process.execPath,
  get promptViaStdin() {
    return Boolean(protocol().promptViaStdin);
  },
  buildArgs({ model, promptFile, sessionId }) {
    const script = process.env.LEDGER_MOCK_RUNNER_SCRIPT;
    if (!script) {
      throw new Error('LEDGER_MOCK_RUNNER_SCRIPT env var is required for the mock runner');
    }
    return [script, model || 'mock/default', promptFile || '', sessionId || ''];
  },
  parseSessionId: (line) => protocol().parseSessionId(line),
  parseLine: (line) => protocol().parseLine(line),
  classifyFailure: (...args) => protocol().classifyFailure(...args),
};

'use strict';

const opencode = require('./opencode');

module.exports = {
  name: 'mock',
  binary: process.execPath,
  buildArgs({ model, promptFile }) {
    const script = process.env.LEDGER_MOCK_RUNNER_SCRIPT;
    if (!script) {
      throw new Error('LEDGER_MOCK_RUNNER_SCRIPT env var is required for the mock runner');
    }
    return [script, model || 'mock/default', promptFile || ''];
  },
  parseLine: opencode.parseLine,
  classifyFailure: opencode.classifyFailure,
};

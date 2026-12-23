'use strict';

const opencode = require('./opencode');
const claude = require('./claude');
const mock = require('./mock');

const RUNNERS = Object.freeze({
  opencode,
  claude,
  mock,
});

function getRunner(name) {
  const key = String(name || 'opencode').toLowerCase();
  const runner = RUNNERS[key];
  if (!runner) {
    throw new Error(
      `unsupported squad runner "${name}" (supported: ${Object.keys(RUNNERS).join(', ')})`
    );
  }
  return runner;
}

function listRunners() {
  return Object.keys(RUNNERS);
}

module.exports = { getRunner, listRunners };

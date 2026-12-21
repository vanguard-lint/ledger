'use strict';

const opencode = require('./opencode');
const mock = require('./mock');

const RUNNERS = Object.freeze({
  opencode,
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

#!/usr/bin/env node
'use strict';

const { runCli } = require('../lib/cli');

Promise.resolve(runCli(process.argv)).then((code) => {
  process.exitCode = code;
});

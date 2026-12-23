'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

/**
 * Resolves a CLI name to something `spawn` can execute without a shell.
 * npm shims on Windows are `.cmd` files, so follow them to the real `.exe`.
 */
function resolveBinary(name) {
  if (process.platform !== 'win32') return name;
  const res = spawnSync('where.exe', [name], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  if (res.status !== 0 || !res.stdout) return name;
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
  return candidates[0] || name;
}

module.exports = { resolveBinary };

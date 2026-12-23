'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SKILL_SRC = path.join(REPO_ROOT, 'skills', 'ledger', 'SKILL.md');
const PRINCIPLES_SRC = path.join(REPO_ROOT, '.vanguard', 'docs', 'principles', 'adversarial-evolution.md');
const BUNDLED_DIR = path.join(REPO_ROOT, 'npm', 'ledger', 'bundled');
const INDEX_PATH = path.join(REPO_ROOT, '.well-known', 'agent-skills', 'index.json');
const RAW_BASE = 'https://raw.githubusercontent.com/vanguard-lint/ledger/main';

function normalizeLf(str) {
  return str.replace(/\r\n/g, '\n');
}

function sha256(str) {
  return `sha256:${crypto.createHash('sha256').update(str, 'utf8').digest('hex')}`;
}

const skillText = normalizeLf(fs.readFileSync(SKILL_SRC, 'utf8'));
const principlesText = normalizeLf(fs.readFileSync(PRINCIPLES_SRC, 'utf8'));

// Ensure source files are LF-normalized so GitHub raw matches SHA-256 byte-for-byte
fs.writeFileSync(SKILL_SRC, skillText, 'utf8');
fs.writeFileSync(PRINCIPLES_SRC, principlesText, 'utf8');

fs.mkdirSync(path.join(BUNDLED_DIR, 'references'), { recursive: true });
fs.writeFileSync(path.join(BUNDLED_DIR, 'SKILL.md'), skillText, 'utf8');
fs.writeFileSync(path.join(BUNDLED_DIR, 'references', 'adversarial-evolution.md'), principlesText, 'utf8');

const index = {
  $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json',
  repository: 'https://github.com/vanguard-lint/ledger',
  migratedTo: null,
  skills: [
    {
      name: 'ledger',
      type: 'skill-md',
      description:
        'Event-sourced SQLite work ledger for coordinating multi-agent workflows (orchestrator, team, council), with a detached opencode/claude worker runner.',
      url: `${RAW_BASE}/skills/ledger/SKILL.md`,
      digest: sha256(skillText),
      references: [
        {
          path: 'references/adversarial-evolution.md',
          url: `${RAW_BASE}/.vanguard/docs/principles/adversarial-evolution.md`,
          digest: sha256(principlesText),
        },
      ],
    },
  ],
};

fs.mkdirSync(path.dirname(INDEX_PATH), { recursive: true });
fs.writeFileSync(INDEX_PATH, `${JSON.stringify(index, null, 2)}\n`, 'utf8');

process.stdout.write(
  `${JSON.stringify({ ok: true, skill_digest: index.skills[0].digest, index: INDEX_PATH })}\n`
);

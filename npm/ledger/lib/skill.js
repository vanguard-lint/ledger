'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ERROR_CODES, LedgerError } = require('./validation');

const DEFAULT_INDEX_URL =
  'https://raw.githubusercontent.com/vanguard-lint/ledger/main/.well-known/agent-skills/index.json';
const BUNDLED_DIR = path.join(__dirname, '..', 'bundled');
const MAX_MIGRATION_HOPS = 3;

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function normalizeDigest(digest) {
  if (typeof digest !== 'string') return '';
  return digest.startsWith('sha256:') ? digest.slice(7).toLowerCase() : digest.toLowerCase();
}

function readBundledFile(relPath) {
  const fullPath = path.join(BUNDLED_DIR, relPath);
  if (!fs.existsSync(fullPath)) {
    throw new LedgerError(
      ERROR_CODES.INTERNAL_ERROR || ERROR_CODES.INVALID_INPUT,
      `bundled skill asset missing: ${relPath}`
    );
  }
  return fs.readFileSync(fullPath, 'utf8');
}

function resolveInstallDirs({ globalScope = false, agents = 'auto', cwd = process.cwd(), homeDir = os.homedir() }) {
  const base = globalScope ? homeDir : cwd;
  const targets = [];

  const add = (dir) => {
    const resolved = path.resolve(dir);
    if (!targets.includes(resolved)) targets.push(resolved);
  };

  const mode = String(agents || 'auto').toLowerCase();
  if (mode === 'all') {
    add(path.join(base, '.agents', 'skills', 'ledger'));
    add(path.join(base, '.claude', 'skills', 'ledger'));
    add(path.join(base, '.gemini', 'skills', 'ledger'));
  } else if (mode === 'agents') {
    add(path.join(base, '.agents', 'skills', 'ledger'));
  } else if (mode === 'claude') {
    add(path.join(base, '.claude', 'skills', 'ledger'));
  } else if (mode === 'gemini') {
    add(path.join(base, '.gemini', 'skills', 'ledger'));
  } else if (mode === 'auto') {
    // Always install to cross-agent standard .agents/skills/ledger
    add(path.join(base, '.agents', 'skills', 'ledger'));
    // Also mirror into .claude/skills/ledger if Claude directory already exists (Claude Code does not read .agents/skills/)
    if (fs.existsSync(path.join(base, '.claude'))) {
      add(path.join(base, '.claude', 'skills', 'ledger'));
    }
  } else {
    throw new LedgerError(
      ERROR_CODES.INVALID_INPUT,
      `invalid --agents value "${agents}" (expected: auto, all, agents, claude, gemini)`
    );
  }

  return targets;
}

function getBundledSkillPayload() {
  const skillMd = readBundledFile('SKILL.md');
  const principlesMd = readBundledFile(path.join('references', 'adversarial-evolution.md'));
  return {
    skill_md: skillMd,
    skill_digest: `sha256:${sha256Hex(skillMd)}`,
    references: [
      {
        path: 'references/adversarial-evolution.md',
        content: principlesMd,
        digest: `sha256:${sha256Hex(principlesMd)}`,
      },
    ],
  };
}

function printSkill({ principles = false, cwd = process.cwd(), homeDir = os.homedir() } = {}) {
  const rel = principles ? path.join('references', 'adversarial-evolution.md') : 'SKILL.md';
  // Prefer workspace-installed, then user-installed, then bundled
  const candidates = [
    path.join(cwd, '.agents', 'skills', 'ledger', rel),
    path.join(homeDir, '.agents', 'skills', 'ledger', rel),
    path.join(BUNDLED_DIR, rel),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return { source: p, content: fs.readFileSync(p, 'utf8') };
    }
  }
  throw new LedgerError(ERROR_CODES.INVALID_INPUT, `skill file not found: ${rel}`);
}

async function fetchText(url, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') {
    throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'fetch is not available in this Node runtime');
  }
  const res = await fetchImpl(url, { headers: { Accept: 'application/json, text/plain, */*' } });
  if (!res.ok) {
    throw new LedgerError(
      ERROR_CODES.INVALID_INPUT,
      `failed to fetch ${url}: HTTP ${res.status}`
    );
  }
  return res.text();
}

async function fetchRemoteIndex(startUrl, fetchImpl = globalThis.fetch) {
  let currentUrl = startUrl;
  const visited = new Set();
  for (let hop = 0; hop <= MAX_MIGRATION_HOPS; hop++) {
    if (visited.has(currentUrl)) {
      throw new LedgerError(
        ERROR_CODES.INVALID_INPUT,
        `migration cycle detected at ${currentUrl}`
      );
    }
    visited.add(currentUrl);
    const raw = await fetchText(currentUrl, fetchImpl);
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new LedgerError(
        ERROR_CODES.INVALID_INPUT,
        `invalid JSON in skill index ${currentUrl}: ${err.message}`
      );
    }
    if (typeof parsed.migratedTo === 'string' && parsed.migratedTo.trim().length > 0) {
      currentUrl = parsed.migratedTo.trim();
      continue;
    }
    return { indexUrl: currentUrl, migrated: currentUrl !== startUrl, index: parsed };
  }
  throw new LedgerError(
    ERROR_CODES.INVALID_INPUT,
    `exceeded max migratedTo hops (${MAX_MIGRATION_HOPS})`
  );
}

async function fetchRemoteSkill(indexUrl = DEFAULT_INDEX_URL, fetchImpl = globalThis.fetch) {
  const { indexUrl: resolvedIndexUrl, migrated, index } = await fetchRemoteIndex(
    indexUrl,
    fetchImpl
  );
  const skills = Array.isArray(index.skills) ? index.skills : [];
  const entry = skills.find((s) => s && s.name === 'ledger');
  if (!entry || !entry.url || !entry.digest) {
    throw new LedgerError(
      ERROR_CODES.INVALID_INPUT,
      `skill "ledger" with url and digest not found in ${resolvedIndexUrl}`
    );
  }

  const skillMd = await fetchText(entry.url, fetchImpl);
  const actualSkillHex = sha256Hex(skillMd);
  const expectedSkillHex = normalizeDigest(entry.digest);
  if (!expectedSkillHex || actualSkillHex !== expectedSkillHex) {
    throw new LedgerError(
      ERROR_CODES.INVALID_INPUT,
      `digest mismatch for SKILL.md (expected sha256:${expectedSkillHex}, got sha256:${actualSkillHex})`
    );
  }

  const references = [];
  const refEntries = Array.isArray(entry.references) ? entry.references : [];
  for (const ref of refEntries) {
    if (!ref || !ref.path || !ref.url || !ref.digest) continue;
    const refContent = await fetchText(ref.url, fetchImpl);
    const actualRefHex = sha256Hex(refContent);
    const expectedRefHex = normalizeDigest(ref.digest);
    if (!expectedRefHex || actualRefHex !== expectedRefHex) {
      throw new LedgerError(
        ERROR_CODES.INVALID_INPUT,
        `digest mismatch for ${ref.path} (expected sha256:${expectedRefHex}, got sha256:${actualRefHex})`
      );
    }
    references.push({
      path: ref.path,
      content: refContent,
      digest: `sha256:${actualRefHex}`,
    });
  }

  return {
    index_url: resolvedIndexUrl,
    migrated,
    skill_md: skillMd,
    skill_digest: `sha256:${actualSkillHex}`,
    references,
  };
}

function writeSkillToDir(targetDir, payload, sourceIndexUrl) {
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'SKILL.md'), payload.skill_md, 'utf8');
  for (const ref of payload.references || []) {
    const refPath = path.join(targetDir, ref.path);
    fs.mkdirSync(path.dirname(refPath), { recursive: true });
    fs.writeFileSync(refPath, ref.content, 'utf8');
  }
  const meta = {
    name: 'ledger',
    source_index: sourceIndexUrl,
    digest: payload.skill_digest,
    references: (payload.references || []).map((r) => ({ path: r.path, digest: r.digest })),
    updated_at: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(targetDir, '.skill-meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  return meta;
}

async function installSkill({
  globalScope = false,
  agents = 'auto',
  source = 'bundled',
  indexUrl = DEFAULT_INDEX_URL,
  cwd = process.cwd(),
  homeDir = os.homedir(),
  fetchImpl = globalThis.fetch,
} = {}) {
  const dirs = resolveInstallDirs({ globalScope, agents, cwd, homeDir });
  let payload;
  let effectiveIndexUrl = indexUrl;
  let migrated = false;

  if (source === 'remote') {
    const remote = await fetchRemoteSkill(indexUrl, fetchImpl);
    payload = remote;
    effectiveIndexUrl = remote.index_url;
    migrated = remote.migrated;
  } else if (source === 'bundled') {
    payload = getBundledSkillPayload();
  } else {
    throw new LedgerError(
      ERROR_CODES.INVALID_INPUT,
      `invalid --source value "${source}" (expected: bundled, remote)`
    );
  }

  for (const dir of dirs) {
    writeSkillToDir(dir, payload, effectiveIndexUrl);
  }

  return {
    ok: true,
    source,
    index_url: effectiveIndexUrl,
    migrated,
    digest: payload.skill_digest,
    installed_dirs: dirs,
  };
}

async function updateSkill({
  globalScope = false,
  agents = 'auto',
  indexUrl,
  cwd = process.cwd(),
  homeDir = os.homedir(),
  fetchImpl = globalThis.fetch,
} = {}) {
  const dirs = resolveInstallDirs({ globalScope, agents, cwd, homeDir });
  const primaryMetaPath = path.join(dirs[0], '.skill-meta.json');
  let currentMeta = null;
  if (fs.existsSync(primaryMetaPath)) {
    try {
      currentMeta = JSON.parse(fs.readFileSync(primaryMetaPath, 'utf8'));
    } catch {
      currentMeta = null;
    }
  }

  const startIndexUrl = indexUrl || currentMeta?.source_index || DEFAULT_INDEX_URL;
  const remote = await fetchRemoteSkill(startIndexUrl, fetchImpl);

  const sameSkill = currentMeta && currentMeta.digest === remote.skill_digest;
  const sameRefs =
    currentMeta &&
    Array.isArray(currentMeta.references) &&
    currentMeta.references.length === remote.references.length &&
    remote.references.every((r) =>
      currentMeta.references.some((cr) => cr.path === r.path && cr.digest === r.digest)
    );

  if (sameSkill && sameRefs && !remote.migrated) {
    return {
      ok: true,
      updated: false,
      reason: 'up_to_date',
      index_url: remote.index_url,
      migrated: false,
      digest: remote.skill_digest,
      installed_dirs: dirs,
    };
  }

  for (const dir of dirs) {
    writeSkillToDir(dir, remote, remote.index_url);
  }

  return {
    ok: true,
    updated: true,
    reason: remote.migrated ? 'migrated_and_updated' : 'updated',
    index_url: remote.index_url,
    migrated: remote.migrated,
    digest: remote.skill_digest,
    installed_dirs: dirs,
  };
}

module.exports = {
  DEFAULT_INDEX_URL,
  BUNDLED_DIR,
  sha256Hex,
  resolveInstallDirs,
  printSkill,
  installSkill,
  updateSkill,
};

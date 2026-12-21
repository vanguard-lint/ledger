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
const CHECK_TTL_MS = 24 * 60 * 60 * 1000;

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

function readLocalMeta(dir) {
  const metaPath = path.join(dir, '.skill-meta.json');
  if (!fs.existsSync(metaPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch {
    return null;
  }
}

function findInstalledDir({ globalScope = false, cwd = process.cwd(), homeDir = os.homedir() } = {}) {
  const candidates = globalScope
    ? [path.join(homeDir, '.agents', 'skills', 'ledger')]
    : [
        path.join(cwd, '.agents', 'skills', 'ledger'),
        path.join(homeDir, '.agents', 'skills', 'ledger'),
      ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'SKILL.md'))) return dir;
  }
  return null;
}

function printSkill({ principles = false, cwd = process.cwd(), homeDir = os.homedir() } = {}) {
  const rel = principles ? path.join('references', 'adversarial-evolution.md') : 'SKILL.md';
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

async function fetchResponse(url, { etag, timeoutMs = 10000, fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new LedgerError(ERROR_CODES.INVALID_INPUT, 'fetch is not available in this Node runtime');
  }
  const headers = { Accept: 'application/json, text/plain, */*' };
  if (etag) headers['If-None-Match'] = etag;
  const opts = { headers };
  if (timeoutMs && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    opts.signal = AbortSignal.timeout(timeoutMs);
  }
  const res = await fetchImpl(url, opts);
  if (res.status === 304) {
    return { notModified: true, etag: (res.headers && res.headers.get && res.headers.get('etag')) || etag || null, text: '' };
  }
  if (!res.ok) {
    throw new LedgerError(ERROR_CODES.INVALID_INPUT, `failed to fetch ${url}: HTTP ${res.status}`);
  }
  const newEtag = res.headers && typeof res.headers.get === 'function' ? res.headers.get('etag') : null;
  return { notModified: false, etag: newEtag || null, text: await res.text() };
}

async function fetchRemoteIndex(startUrl, { etag, timeoutMs = 10000, fetchImpl = globalThis.fetch } = {}) {
  let currentUrl = startUrl;
  const visited = new Set();
  for (let hop = 0; hop <= MAX_MIGRATION_HOPS; hop++) {
    if (visited.has(currentUrl)) {
      throw new LedgerError(ERROR_CODES.INVALID_INPUT, `migration cycle detected at ${currentUrl}`);
    }
    visited.add(currentUrl);
    const res = await fetchResponse(currentUrl, {
      etag: hop === 0 ? etag : null,
      timeoutMs,
      fetchImpl,
    });
    if (res.notModified) {
      return { indexUrl: currentUrl, migrated: false, notModified: true, etag: res.etag, index: null };
    }
    let parsed;
    try {
      parsed = JSON.parse(res.text);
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
    return { indexUrl: currentUrl, migrated: currentUrl !== startUrl, notModified: false, etag: res.etag, index: parsed };
  }
  throw new LedgerError(
    ERROR_CODES.INVALID_INPUT,
    `exceeded max migratedTo hops (${MAX_MIGRATION_HOPS})`
  );
}

async function fetchRemoteSkill(indexUrl = DEFAULT_INDEX_URL, fetchImpl = globalThis.fetch) {
  const { indexUrl: resolvedIndexUrl, migrated, etag, index } = await fetchRemoteIndex(
    indexUrl,
    { fetchImpl }
  );
  const skills = Array.isArray(index.skills) ? index.skills : [];
  const entry = skills.find((s) => s && s.name === 'ledger');
  if (!entry || !entry.url || !entry.digest) {
    throw new LedgerError(
      ERROR_CODES.INVALID_INPUT,
      `skill "ledger" with url and digest not found in ${resolvedIndexUrl}`
    );
  }

  const skillRes = await fetchResponse(entry.url, { fetchImpl });
  const actualSkillHex = sha256Hex(skillRes.text);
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
    const refRes = await fetchResponse(ref.url, { fetchImpl });
    const actualRefHex = sha256Hex(refRes.text);
    const expectedRefHex = normalizeDigest(ref.digest);
    if (!expectedRefHex || actualRefHex !== expectedRefHex) {
      throw new LedgerError(
        ERROR_CODES.INVALID_INPUT,
        `digest mismatch for ${ref.path} (expected sha256:${expectedRefHex}, got sha256:${actualRefHex})`
      );
    }
    references.push({
      path: ref.path,
      content: refRes.text,
      digest: `sha256:${actualRefHex}`,
    });
  }

  return {
    index_url: resolvedIndexUrl,
    migrated,
    etag,
    skill_md: skillRes.text,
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
  const now = new Date().toISOString();
  const meta = {
    name: 'ledger',
    source_index: sourceIndexUrl,
    digest: payload.skill_digest,
    etag: payload.etag || null,
    checked_at: now,
    references: (payload.references || []).map((r) => ({ path: r.path, digest: r.digest })),
    updated_at: now,
  };
  fs.writeFileSync(path.join(targetDir, '.skill-meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  return meta;
}

function touchCheckMeta(targetDir, meta, { etag, indexUrl } = {}) {
  if (!targetDir || !meta) return;
  const next = {
    ...meta,
    checked_at: new Date().toISOString(),
  };
  if (etag !== undefined) next.etag = etag;
  if (indexUrl) next.source_index = indexUrl;
  try {
    fs.writeFileSync(path.join(targetDir, '.skill-meta.json'), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  } catch {
    // Read-only filesystem: ignore passive cache write
  }
}

function isUpdateCheckDisabled(env = process.env) {
  if (env.LEDGER_CHECK_UPDATE === '1' || env.LEDGER_CHECK_UPDATE === 'true') return false;
  if (env.LEDGER_NO_UPDATE_CHECK === '1' || env.LEDGER_NO_UPDATE_CHECK === 'true') return true;
  if (env.NO_UPDATE_NOTIFIER === '1' || env.NO_UPDATE_NOTIFIER === 'true') return true;
  if (env.CI === '1' || env.CI === 'true') return true;
  return false;
}

async function checkSkillUpdate({
  globalScope = false,
  indexUrl,
  force = false,
  timeoutMs = 10000,
  cwd = process.cwd(),
  homeDir = os.homedir(),
  env = process.env,
  fetchImpl = globalThis.fetch,
  nowMs = Date.now(),
} = {}) {
  const bundled = getBundledSkillPayload();
  const installedDir = findInstalledDir({ globalScope, cwd, homeDir });
  const localMeta = installedDir ? readLocalMeta(installedDir) : null;
  const localDigest = localMeta?.digest || (installedDir ? `sha256:${sha256Hex(fs.readFileSync(path.join(installedDir, 'SKILL.md'), 'utf8'))}` : null);

  // Offline check: installed skill differs from bundled CLI version
  const bundledMismatch = Boolean(localDigest && localDigest !== bundled.skill_digest);

  if (!force && isUpdateCheckDisabled(env)) {
    return {
      ok: true,
      status: bundledMismatch ? 'outdated_bundled' : 'skipped',
      local_digest: localDigest,
      bundled_digest: bundled.skill_digest,
      remote_digest: null,
      notice: bundledMismatch
        ? '[ledger] Local skill differs from bundled CLI skill. Run "ledger skill install" or "ledger skill update".'
        : null,
    };
  }

  // 24h TTL check for passive mode
  if (!force && localMeta?.checked_at) {
    const lastChecked = Date.parse(localMeta.checked_at);
    if (!Number.isNaN(lastChecked) && nowMs - lastChecked < CHECK_TTL_MS) {
      return {
        ok: true,
        status: bundledMismatch ? 'outdated_bundled' : 'cached_fresh',
        local_digest: localDigest,
        bundled_digest: bundled.skill_digest,
        remote_digest: null,
        notice: bundledMismatch
          ? '[ledger] Local skill differs from bundled CLI skill. Run "ledger skill install" or "ledger skill update".'
          : null,
      };
    }
  }

  const targetIndexUrl = indexUrl || localMeta?.source_index || DEFAULT_INDEX_URL;
  const remoteRes = await fetchRemoteIndex(targetIndexUrl, {
    etag: force ? null : localMeta?.etag || null,
    timeoutMs,
    fetchImpl,
  });

  if (remoteRes.notModified) {
    touchCheckMeta(installedDir, localMeta, { etag: remoteRes.etag });
    return {
      ok: true,
      status: bundledMismatch ? 'outdated_bundled' : 'up_to_date',
      not_modified: true,
      index_url: remoteRes.indexUrl,
      local_digest: localDigest,
      bundled_digest: bundled.skill_digest,
      remote_digest: localDigest,
      notice: bundledMismatch
        ? '[ledger] Local skill differs from bundled CLI skill. Run "ledger skill install" or "ledger skill update".'
        : null,
    };
  }

  const skills = Array.isArray(remoteRes.index?.skills) ? remoteRes.index.skills : [];
  const entry = skills.find((s) => s && s.name === 'ledger');
  const remoteDigest = entry?.digest ? `sha256:${normalizeDigest(entry.digest)}` : null;

  touchCheckMeta(installedDir, localMeta, {
    etag: remoteRes.etag,
    indexUrl: remoteRes.indexUrl,
  });

  const baselineDigest = localDigest || bundled.skill_digest;
  const remoteOutdated = Boolean(remoteDigest && remoteDigest !== baselineDigest);

  let status = 'up_to_date';
  let notice = null;
  if (remoteOutdated) {
    status = 'outdated_remote';
    notice = '[ledger] Newer agent skill available on GitHub. Run "ledger skill update" to sync.';
  } else if (bundledMismatch) {
    status = 'outdated_bundled';
    notice = '[ledger] Local skill differs from bundled CLI skill. Run "ledger skill install" or "ledger skill update".';
  }

  return {
    ok: true,
    status,
    not_modified: false,
    migrated: remoteRes.migrated,
    index_url: remoteRes.indexUrl,
    local_digest: localDigest,
    bundled_digest: bundled.skill_digest,
    remote_digest: remoteDigest,
    notice,
  };
}

async function maybePrintSkillUpdateNotice(opts = {}) {
  try {
    const res = await checkSkillUpdate({ ...opts, force: false, timeoutMs: 1500 });
    if (res.notice) {
      process.stderr.write(`${res.notice}\n`);
    }
  } catch {
    // Passive update check must never fail or block CLI execution
  }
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
  const currentMeta = readLocalMeta(dirs[0]);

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
    touchCheckMeta(dirs[0], currentMeta, { etag: remote.etag });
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
  CHECK_TTL_MS,
  sha256Hex,
  resolveInstallDirs,
  getBundledSkillPayload,
  readLocalMeta,
  printSkill,
  checkSkillUpdate,
  maybePrintSkillUpdateNotice,
  installSkill,
  updateSkill,
};

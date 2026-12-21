'use strict';

// Policies ported verbatim from Tardigrade commit 13214a5.
const DEFAULT_LOG_POLICY = Object.freeze({
  maxResults: 20,
  maxScanEvents: 500,
  maxRecordChars: 4096,
  maxSamples: 2,
  maxQueryChars: 8192,
  maxSnippetTokens: 24,
});

const DEFAULT_LOG_SEARCH_INDEX_POLICY = Object.freeze({
  batchSize: 64,
  maxIndexEvents: 4096,
  maxTextBytes: 1000000,
  tokenizer: 'unicode61',
});

const DEFAULT_LOG_QUERY_POLICY = Object.freeze({
  pageSize: 64,
  maxReadEvents: 100000,
  maxReadBytes: 16000000,
  maxQueryChars: 8192,
  maxInstructions: 10000000,
  progressEvery: 1000,
  maxResultBytes: 64000,
  maxValueBytes: 1000000,
  maxColumns: 64,
  maxExprDepth: 100,
  initialHeapBytes: 8 * 1024 * 1024,
  maxHeapBytes: 32 * 1024 * 1024,
});

function resolvePolicy(defaults, override, label) {
  const policy = { ...defaults, ...(override || {}) };
  for (const [name, value] of Object.entries(policy)) {
    if (typeof value !== 'number') continue;
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(`${label} field ${name} must be a positive safe integer`);
    }
  }
  return policy;
}

module.exports = {
  DEFAULT_LOG_POLICY,
  DEFAULT_LOG_SEARCH_INDEX_POLICY,
  DEFAULT_LOG_QUERY_POLICY,
  resolvePolicy,
};

'use strict';

// Ported verbatim from packages/libraries/src/log/discovery.ts (clipText).
function clipText(text, maxChars) {
  return { text: text.slice(0, maxChars), truncated: text.length > maxChars };
}

module.exports = { clipText };

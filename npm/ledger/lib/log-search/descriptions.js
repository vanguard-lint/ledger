'use strict';

// Agent-facing tool descriptions ported VERBATIM from Tardigrade @ 13214a5
// via log-search/src/descriptions.ts. Do not alter wording.
const describeTool = Object.freeze({
  description:
    'Discover SQL table columns and event types. Omit type, or pass an empty string, for a paginated inventory; pass null for untagged events or provide an event type to retrieve its current declared JSON Schemas, observed field kinds, and sample records. Declarations and observed shapes are separate; historical events may differ. observedThrough and observedComplete bound the observed evidence. Continue inventories with nextCursor as cursor. Schemas and samples report text truncation.',
  hints: Object.freeze({ readOnlyHint: true, openWorldHint: false }),
});

const searchTool = Object.freeze({
  description:
    "Search the calling thread's full event history using SQLite FTS5 MATCH syntax, including quoted phrases, AND, OR, NOT and prefix terms. Searches observed domain string values; private effect inputs are excluded. type optionally filters the event discriminator. from and through bound eligible matches, independently of maxScanEvents. Hits contain journal positions, event types, relevance scores and snippets; truncated reports additional character clipping. Lower scores rank first. indexedThrough reports the thread corpus used for ranking, which can extend beyond through after later searches. Use hit positions to retrieve complete events with query. more reports additional matches.",
  hints: Object.freeze({ readOnlyHint: true, openWorldHint: false }),
});

const queryTool = Object.freeze({
  description:
    "Execute one read-only SQLite SELECT over the event history. Use describe without a type to discover table columns and event types, then describe the relevant type to learn its JSON field schemas before constructing field predicates. event contains the domain event as JSON; record preserves the observed journal envelope. from and through bound the eligible history. Queries use a read-only WASM virtual table over that entire prefix. Functions require SQLite's SQLITE_INNOCUOUS flag on every overload; recursive CTEs are supported within the work limits. Only the events table is readable; connection changes and PRAGMAs are rejected. Work limits fail explicitly and never return partial aggregates. queryPolicy reports applied limits; readEvents and readBytes report bridge reads. Results contain columns and rows as JSON text, with explicit row and character truncation flags.",
  hints: Object.freeze({ readOnlyHint: true, openWorldHint: false }),
});

const toolDescriptions = Object.freeze({
  describe: describeTool,
  search: searchTool,
  query: queryTool,
});

module.exports = { describeTool, searchTool, queryTool, toolDescriptions };

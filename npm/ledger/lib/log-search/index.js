'use strict';

const { clipText } = require('./clip');
const { declaredEventSchemas, describeLog } = require('./describe');
const { describeTool, searchTool, queryTool, toolDescriptions } = require('./descriptions');
const { LOG_TABLE, domainEvent, openLogJournal } = require('./journal');
const {
  DEFAULT_LOG_POLICY,
  DEFAULT_LOG_SEARCH_INDEX_POLICY,
  DEFAULT_LOG_QUERY_POLICY,
  resolvePolicy,
} = require('./policy');
const { queryLog } = require('./query');
const { eventText, indexTableName, searchLog } = require('./search');
const { redactSecrets, redactDeep, syncLedgerToJournal } = require('./sync-ledger');

function createLogSearch(journal, options) {
  const policy = resolvePolicy(DEFAULT_LOG_POLICY, options && options.policy, 'log policy');
  return {
    append: journal.append,
    position: journal.position,
    describe: (input) => describeLog(journal, input || {}, policy, options),
    search: (input) => searchLog(journal, input, options && options.search),
    query: (input) => queryLog(journal, input, options && options.query),
    close: journal.close,
  };
}

module.exports = {
  LOG_TABLE,
  domainEvent,
  openLogJournal,
  createLogSearch,
  describeLog,
  declaredEventSchemas,
  searchLog,
  eventText,
  indexTableName,
  queryLog,
  clipText,
  DEFAULT_LOG_POLICY,
  DEFAULT_LOG_SEARCH_INDEX_POLICY,
  DEFAULT_LOG_QUERY_POLICY,
  toolDescriptions,
  describeTool,
  searchTool,
  queryTool,
  redactSecrets,
  redactDeep,
  syncLedgerToJournal,
};

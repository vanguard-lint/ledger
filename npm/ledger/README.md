# @vanguard-lint/ledger

Event-sourced SQLite work ledger for multi-agent workflows. Zero external dependencies; requires Node.js `>= 22.5` (`node:sqlite`).

## Install

```sh
npm install -g @vanguard-lint/ledger
```

## Usage

```sh
ledger init --db .ledger/ledger.db
ledger create --db .ledger/ledger.db --workflow wf_1 --run run_1
ledger read --db .ledger/ledger.db --ledger <ledger_id>
```

See the repository [README.md](../../README.md) and normative specification [.vanguard/docs/design/ledger.md](../../.vanguard/docs/design/ledger.md) for the full schema, permission model, and API reference.

# @vanguard-lint/ledger

Event-sourced SQLite work ledger for multi-agent workflows. Zero external dependencies; requires Node.js `>= 22.5` (`node:sqlite`).

## Install

```sh
npm install -g @vanguard-lint/ledger
```

Includes `ledger squad`, a detached runner for `opencode` and `claude` workers that resumes the same model session after a time limit.

## Usage

```sh
ledger room init --db .ledger/ledger.db
ledger room create --db .ledger/ledger.db --workflow wf_1 --run run_1
ledger room read --db .ledger/ledger.db --ledger <ledger_id>
```

See the repository [README.md](../../README.md) and normative specification [.vanguard/docs/design/ledger.md](../../.vanguard/docs/design/ledger.md) for the full schema, permission model, and API reference.

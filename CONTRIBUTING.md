# Contributing to Ledger

## Workflow

1. Update the normative specification (`.vanguard/docs/design/ledger.md`) or module contract (`.vanguard/docs/modules/engine.md`) before editing code.
2. Check which documents watch the path you intend to edit:
   ```sh
   vanguard check --path npm/ledger --format json
   ```
3. Implement your change using Node.js `>= 22.5` built-in modules only (zero external dependencies).
4. Run the test suite and vanguard checks before opening a pull request:
   ```sh
   node --test npm/ledger/test/ledger.test.js
   vanguard check --format json --run-bindings
   ```
5. After reviewing updated watched documents and committing them, attest with `vanguard observe <doc-id>` and commit `.vanguard/vanguard.lock`.

## Git hooks

Enable the repository pre-commit hook after initializing git:

```sh
git config core.hooksPath .githooks
```

# Security Policy

## Reporting a Vulnerability

Do not open a public issue for security vulnerabilities. Report suspected vulnerabilities directly to the repository maintainers with reproduction steps and the affected commit SHA.

## Data Handling Guarantees

- All SQL queries use parameterized statements; user and agent inputs are never interpolated into SQL strings.
- URL fields (`url` custom columns and `refs.url`) accept `http://` and `https://` schemes only.
- Database immutability (`ledger_event` and `ledger_request`) is enforced by SQLite triggers, not only application code.
- Local runtime databases under `.ledger/` are excluded from version control via `.gitignore`.

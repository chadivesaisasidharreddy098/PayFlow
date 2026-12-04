# Changelog

All notable changes to PayFlow are documented in this file.

## [2.1.0] - 2026-12-04 (`feature/unique-features`)

### Added
- **Round-up Savings Vaults** (`vaults` table, `src/vaults/vaultEngine.js`):
  - `POST /api/v1/vaults` and `GET /api/v1/vaults/:id` with progress percentage and 30-day average round-up completion estimate.
  - Automatic round-up delta to the next whole currency unit inside the P2P transfer transaction (`VAULT_ROUNDUP` ledger entry).
- **Group Expense Splitting** (`groups`, `group_members`, `group_expenses`, `group_expense_shares` tables, `src/groups/splitEngine.js`):
  - `POST /api/v1/groups`, `POST /api/v1/groups/:id/expenses`, and `GET /api/v1/groups/:id/settlement` using a greedy creditor/debtor minimal-transfer algorithm (`<= members - 1` payments).
- **Time-Locked Funds & Cron Scheduler** (`wallet_locks` table, `src/locks/lockScheduler.js`):
  - `POST /api/v1/locks`, `GET /api/v1/locks`, and `POST /api/v1/locks/release-due`.
  - Excludes locked balances from `availableBalance`; transfers exceeding `availableBalance` return HTTP `422`.
  - Scheduled job (`node-cron` with safe fallback) releases due time/goal locks and writes `LOCK_RELEASE` ledger entries.
- **Budget Preflight & UI Confirmation**:
  - `POST /api/v1/transfers/preflight` performs non-mutating transfer checks (`allowed`, `remainingBudget`, `projectedFraudScore`, `dailyLimitExceeded`, `reasons[]`).
  - Added a **Check Budget** preflight confirmation step in `frontend/index.html` and `frontend/app.js`.
- **Payment Request Links** (`payment_requests`, `payment_request_payments` tables):
  - `POST /api/v1/requests`, `GET /api/v1/requests/:id`, and `POST /api/v1/requests/:id/pay` with expiration, max-uses enforcement, payer audit recording, and clear rejection errors.
- **Dispute Workflow** (`disputes` table, `src/disputes/disputeStateMachine.js`):
  - `POST /api/v1/disputes`, `GET /api/v1/disputes`, `GET /api/v1/disputes/:id`, and `POST /api/v1/disputes/:id/transition`.
  - Enforces allowed transitions (`completed -> disputed -> under_review -> refunded | rejected`), returns `409` with `allowedNextStates` on invalid transitions, and restricts `refunded` / `rejected` to `compliance`-role users (`403` otherwise).
- **Tests**:
  - Added tests across `tests/verify-http.cjs`, `tests/payflow.test.js`, and `tests/e2e.playwright.js` covering all 6 features.

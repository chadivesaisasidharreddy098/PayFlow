# PayFlow – FinTech Payment & Transaction Management Platform

![Node.js](https://img.shields.io/badge/Node.js-v18+-339933?logo=node.js&logoColor=white)
![MySQL](https://img.shields.io/badge/Database-MySQL%208.0-4479A1?logo=mysql&logoColor=white)
![Auth](https://img.shields.io/badge/Auth-HS256%20JWT%20%2B%20RBAC-blue)
![Ledger](https://img.shields.io/badge/Ledger-SHA--256%20Hash%20Chain-orange)

PayFlow is a Node.js digital wallet, payment, and ledger platform implementing JWT authentication and RBAC, 24-hour `Idempotency-Key` replay protection, deadlock-safe P2P transfers, a SHA-256 hash-chained transaction ledger, statistical per-user fraud baselines, VPA/QR lookup, GST PDF invoicing, and CSV settlement reconciliation.

It runs out of the box from a clean clone using the built-in transactional `MemoryStore` fallback (`npm start`, `npm test`, `node scripts/loadtest.js`), and supports MySQL 8.0 (`MySqlStore` via `mysql2/promise`) when database credentials are configured.

---

## 1. Implemented Capabilities

* **JWT Authentication & RBAC ([`src/auth/jwt.js`](file:///src/auth/jwt.js))**: HS256 token verification, scrypt password hashing, and role enforcement across `customer` (owner-scoped), `merchant`, and `compliance` roles.
* **24-Hour Idempotency Enforcement ([`src/app.js`](file:///src/app.js))**: Mandatory `Idempotency-Key` on `POST /api/v1/transfers`, `POST /api/v1/payments/charge`, and `POST /api/v1/payments/refund`, storing status + response body + SHA-256 request hash (`409 CONFLICT` on body mismatch, `Idempotent-Replayed: true` on replay).
* **Atomic P2P Transfers with Ascending Lock Ordering ([`src/db/mysqlDriver.js`](file:///src/db/mysqlDriver.js), [`src/db/memoryStore.js`](file:///src/db/memoryStore.js))**: Locks source and destination wallets strictly in ascending `wallet_id` order (`min -> max`) inside a single transaction (`SELECT ... FOR UPDATE` in MySQL, ascending async lock queues in `MemoryStore`) and inserts paired `TRANSFER_DEBIT` / `TRANSFER_CREDIT` rows.
* **Tamper-Evident SHA-256 Ledger Hash Chain ([`src/ledger/hashChain.js`](file:///src/ledger/hashChain.js))**: Computes `row_hash = SHA-256(id|walletId|amount|currency|type|createdAt|prevHash)` inside the transaction and exposes `GET /api/v1/ledger/verify` for compliance audits.
* **Per-User Baseline & Velocity Fraud Engine ([`src/fraud/fraudEngine.js`](file:///src/fraud/fraudEngine.js))**: Computes each user's 30-day rolling mean and standard deviation, flags transfers above `mean + 3σ` and velocity above `5` transfers in `10` minutes, and returns a `0..100` risk score, human-readable reasons, and metrics.
* **Virtual Payment Addresses & QR Payloads ([`src/addresses/vpaService.js`](file:///src/addresses/vpaService.js))**: Resolves `name@payflow` handles from `payee_addresses` (`GET /api/v1/addresses/:vpa`) and builds `payflow://pay?...` QR payload strings with optional amounts.
* **Merchant GST Invoice PDFs ([`src/invoices/gstInvoice.js`](file:///src/invoices/gstInvoice.js))**: Calculates intra-state (`9%` CGST + `9%` SGST) and inter-state (`18%` IGST) GST splits and generates PDFs via `pdfkit` (with a built-in `%PDF-1.4` writer fallback if `pdfkit` is not installed).
* **CSV Settlement Reconciliation ([`src/reconciliation/reconcileEngine.js`](file:///src/reconciliation/reconcileEngine.js))**: Parses uploaded `reference,amount,date,status` CSVs via `POST /api/v1/reconciliation/upload` into `matched`, `missing_internal`, `missing_external`, `amount_mismatch`, and `duplicates`.
* **Web Dashboard Console ([`frontend/`](file:///frontend/index.html))**: Interactive light-theme UI with Fraud Baseline Monitor (`#fraud`), CSV Reconciliation Workbench (`#reconciliation`), transaction history, and mobile SMS alerts.

---

## 2. P2P Transfer Sequence Diagram

```mermaid
sequenceDiagram
    autonumber
    actor Client
    participant API as REST Router (src/app.js)
    participant Auth as JWT & Idempotency
    participant Store as Store (MySqlStore / MemoryStore)
    participant Fraud as Fraud Engine (30d + 10m)
    participant Ledger as Hash Chain (SHA-256)

    Client->>API: POST /api/v1/transfers (Bearer JWT, Idempotency-Key)
    API->>Auth: Verify HS256 JWT & customer ownership
    Auth-->>API: Authorized user context (401/403 on failure)
    API->>Auth: Check idempotency_keys (key, userId, method, path, requestHash)
    alt Cached & matching hash (<= 24h)
        Auth-->>Client: 200 OK (stored response, Idempotent-Replayed: true)
    else Hash mismatch
        Auth-->>Client: 409 CONFLICT
    else New request
        API->>Store: executeTransfer(sourceWalletId, targetWalletId, amount)
        Store->>Store: Lock min(A,B) then max(A,B) (SELECT ... FOR UPDATE)
        Store->>Store: Validate ACTIVE status, balance >= amount, spentToday <= dailyLimit
        Store->>Fraud: evaluateTransferRisk(30d history, amount, 10m window)
        Fraud-->>Store: { flagged, riskScore, reasons, metrics }
        Store->>Ledger: Compute prev_hash + row_hash & append DEBIT/CREDIT pair
        opt flagged == true
            Store->>Store: Record alert (reasons, riskScore, metrics)
        end
        Store->>Store: Persist idempotency response & COMMIT
        Store-->>API: Transfer result + fraudEvaluation
        API-->>Client: 200 OK (atomic balances, transactions, fraudEvaluation)
    end
```

---

## 3. Threat Model & Mitigations

| Threat / Risk | Impact | Mitigation Implemented | Code Reference |
| :--- | :--- | :--- | :--- |
| **Unauthenticated API Access & Privilege Escalation** | Unauthorized fund movement, PII leaks, or admin overrides | Mandatory HS256 JWT validation on all routes (except `/health` & `/auth/*`) with strict role checks (`customer`, `merchant`, `compliance`) | [`src/auth/jwt.js`](file:///src/auth/jwt.js), [`src/app.js`](file:///src/app.js) (`authenticateRequest`, `requireRoles`) |
| **BOLA / IDOR Across Customer Wallets & Invoices** | Customers reading or debiting other customers' wallets or downloading others' invoices | Ownership verification comparing `wallet.customerId === user.customerId` and `payment.customerId === user.customerId` | [`src/app.js`](file:///src/app.js) (`/wallets/:id*`, `/transfers`, `/payments/charge`, `/invoices/:paymentRef/pdf`) |
| **Duplicate Execution / Network Replay Attacks** | Double-debiting or double-crediting wallets on client retries | Required `Idempotency-Key` header persisted for `24h` in `idempotency_keys` with SHA-256 payload conflict detection (`409`) | [`src/app.js`](file:///src/app.js) (`runWithIdempotency`), [`src/db/mysqlDriver.js`](file:///src/db/mysqlDriver.js), [`src/db/memoryStore.js`](file:///src/db/memoryStore.js) |
| **Concurrent Race Conditions, Double-Spend & Deadlocks** | Negative balances under parallel requests or InnoDB lock-order deadlocks (`A->B` vs `B->A`) | Single transaction boundary locking wallets in strictly ascending `wallet_id` order (`SELECT ... FOR UPDATE` / `withWalletLocks`) | [`src/db/mysqlDriver.js`](file:///src/db/mysqlDriver.js) (`executeTransfer`), [`database/04_views_procedures.sql`](file:///database/04_views_procedures.sql), [`src/db/memoryStore.js`](file:///src/db/memoryStore.js) |
| **Ledger History Tampering** | Silent alteration of historical transaction amounts or types | Sequential SHA-256 chain (`prev_hash`, `row_hash`) computed inside the DB transaction + `GET /api/v1/ledger/verify` audit endpoint | [`src/ledger/hashChain.js`](file:///src/ledger/hashChain.js), [`src/db/mysqlDriver.js`](file:///src/db/mysqlDriver.js) (`_insertChainedTransaction`, `verifyLedger`) |
| **Negative Amount / Refund Inflation / Daily Cap Bypass** | Credits via negative charges, unbounded refunds, or exceeding wallet caps | Strict `parsePositiveAmount` validation, `remainingRefundable` enforcement, `ACTIVE` status checks, and `spentToday + amount <= dailyLimit` checks | [`src/app.js`](file:///src/app.js), [`src/db/memoryStore.js`](file:///src/db/memoryStore.js), [`src/db/mysqlDriver.js`](file:///src/db/mysqlDriver.js) |
| **SQL Injection** | Arbitrary query execution against MySQL tables | All `MySqlStore` queries use bound `?` parameter placeholders; zero string interpolation of user input | [`src/db/mysqlDriver.js`](file:///src/db/mysqlDriver.js) |
| **Anomalous Spend & High-Velocity Smurfing** | Account takeover bursts or unusually large transfers bypassing static limits | Per-user 30-day rolling mean/stdDev (`> mean + 3σ`) + 10-minute velocity detection (`> 5` transfers) returning scored reasons | [`src/fraud/fraudEngine.js`](file:///src/fraud/fraudEngine.js) (`evaluateTransferRisk`) |
| **Settlement Drift & Silent Reconciliation Gaps** | Undetected processor drops, duplicates, or amount discrepancies | CSV parser & 5-way reconciliation (`matched`, `missing_internal`, `missing_external`, `amount_mismatch`, `duplicates`) | [`src/reconciliation/reconcileEngine.js`](file:///src/reconciliation/reconcileEngine.js) |
| **Directory Traversal & UI XSS** | Reading files outside `frontend/` or script injection via alerts/CSV fields | `path.resolve` prefix containment guard in static server; `escapeHtml` sanitization before DOM insertion | [`src/app.js`](file:///src/app.js), [`frontend/app.js`](file:///frontend/app.js) |

---

## 4. Measured Concurrency & Load Test Results

[`scripts/loadtest.js`](file:///scripts/loadtest.js) fires **500 concurrent `POST /api/v1/transfers`** requests (`1.00` INR each, Wallet `201 -> 202`) using `Promise.all` over an HTTP/1.1 keep-alive pool (`maxSockets: 64`) against the server's `MemoryStore`, then asserts exact final wallet balances and SHA-256 hash chain integrity (`GET /api/v1/ledger/verify`).

Observed run on Node.js `v24.19.0` (Windows, single-process loopback against `MemoryStore`):

| Metric | Measured Result |
| :--- | :--- |
| Concurrent Transfers | `500` (`1.00` INR each) |
| HTTP `200` Succeeded / Failed | `500 / 0` (`100%` success) |
| Total Elapsed Time | `1373.64 ms` |
| Throughput | `364.00 req/sec` |
| Latency (Min / Avg) | `136.21 ms / 754.83 ms` |
| Latency (p50 / p95 / p99 / Max) | `705.44 ms / 1301.68 ms / 1302.88 ms / 1303.09 ms` |
| Wallet `201` (Initial → Final) | `1248500.00 → 1248000.00` (Expected: `1248000.00`) |
| Wallet `202` (Initial → Final) | `642000.00 → 642500.00` (Expected: `642500.00`) |
| Balance Conservation & Hash Chain | **PASS** (`valid: true`) |

*Note: Latency increases linearly across the burst because all 500 transfers contend on the same `(201, 202)` wallet lock pair. Live MySQL (`MySqlStore`) throughput was not benchmarked here and depends on DB hardware and InnoDB disk sync latency.*

---

## 5. Quick Start, Tests & Load Runner

From a clean clone (Node.js 18+ required; no npm install is needed for the default `MemoryStore` runtime or built-in test runner):

```bash
# Start HTTP server & Web Console (default port 3000)
npm start

# Run native Node.js test suite (32 unit + HTTP tests)
npm test

# Run 500-concurrent P2P transfer load test & balance conservation check
npm run loadtest
```

Optional dependencies (`mysql2`, `pdfkit`, `jest`, `supertest`) are declared in `package.json`:

```bash
npm install
npm run test:jest
```

* **Web Console**: `http://localhost:3000`
* **Health Probe**: `http://localhost:3000/api/v1/health`

---

## 6. REST API Catalog (`/api/v1`)

| Method | Endpoint | Auth / Role | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/health` | Public | Server liveness and telemetry status |
| `POST` | `/api/v1/auth/login` | Public | Exchange demo credentials (`Password#2026`) for HS256 JWT |
| `GET` | `/api/v1/wallets` | `customer` (self), `merchant`, `compliance` | List wallets and balances |
| `GET` | `/api/v1/wallets/:id` | Owner or `compliance` | Retrieve a single wallet |
| `POST` | `/api/v1/wallets/:id/status` | `compliance` | Update wallet status (`ACTIVE`, `FROZEN`, `BLOCKED`, `CLOSED`) |
| `POST` | `/api/v1/wallets/:id/deposit` | Owner or `compliance` | Credit wallet funds (idempotent when `Idempotency-Key` sent) |
| `POST` | `/api/v1/wallets/:id/withdraw` | Owner or `compliance` | Withdraw funds respecting balance & `dailyLimit` |
| `POST` | `/api/v1/transfers` | Owner of source wallet or `compliance` | Atomic P2P transfer (`Idempotency-Key` required, ascending locks, fraud scoring) |
| `POST` | `/api/v1/payments/charge` | `customer` (owner), `merchant`, `compliance` | Charge wallet (`Idempotency-Key` required) |
| `POST` | `/api/v1/payments/refund` | `merchant`, `compliance` | Partial or full refund capped at remaining refundable amount (`Idempotency-Key` required) |
| `GET` | `/api/v1/transactions` | `customer` (self), `merchant`, `compliance` | Query ledger transactions (`?walletId=`) |
| `GET` | `/api/v1/ledger/verify` | `compliance` | Walk SHA-256 hash chain (`{ valid: true }` or `{ valid: false, firstBrokenId }`) |
| `GET` | `/api/v1/fraud/radar` | `compliance` | Per-user 30-day baselines, risk score, and active alert reasons |
| `POST` | `/api/v1/fraud/resolve` | `compliance` | Resolve fraud alert (`APPROVED`, `LOCKED`, `BLOCKED`) |
| `GET` | `/api/v1/addresses/:vpa` | Authenticated | Look up `name@payflow` VPA in `payee_addresses` |
| `GET` | `/api/v1/addresses/:vpa/qr` / `/api/v1/qr` | Authenticated | Generate `payflow://pay?...` QR payload with optional `amount` |
| `GET` | `/api/v1/invoices/:paymentRef/pdf` | Owner, `merchant`, `compliance` | Download GST Tax Invoice PDF for an existing payment |
| `POST` | `/api/v1/invoices/gst` | `merchant`, `compliance` | Generate custom GST PDF (`9% CGST + 9% SGST` intra-state / `18% IGST` inter-state) |
| `POST` | `/api/v1/reconciliation/upload` | `customer` (self), `merchant`, `compliance` | Upload `reference,amount,date,status` CSV and return 5-category report |
| `POST` / `GET` | `/api/v1/vaults`, `/api/v1/vaults/:id` | Owner or `compliance` | Create/inspect round-up savings vaults & 30-day completion estimates |
| `POST` / `GET` | `/api/v1/groups`, `/groups/:id/expenses`, `/groups/:id/settlement` | Authenticated | Split group expenses and compute greedy minimal settlement payments |
| `POST` / `GET` | `/api/v1/locks`, `/api/v1/locks/release-due` | Owner or `compliance` | Lock funds by timestamp or vault goal; cron unlocks due locks |
| `POST` | `/api/v1/transfers/preflight` | Owner or `compliance` | Non-mutating transfer validation returning remaining budget & projected fraud score |
| `POST` / `GET` | `/api/v1/requests`, `/requests/:id`, `/requests/:id/pay` | Authenticated | Create & pay payment request links with expiry and max-use enforcement |
| `POST` / `GET` | `/api/v1/disputes`, `/disputes/:id`, `/disputes/:id/transition` | Authenticated (`refunded`/`rejected` `compliance` only) | Dispute state machine with `409` invalid-transition reporting |
| `GET` / `POST` | `/api/v1/beneficiaries`, `/sms*`, `/mandates*` | Owner or `compliance` | Payee whitelist, mobile SMS inbox, and recurring mandates |

---

## 7. Unique FinTech Features (Sample Requests & Responses)

### 7.1 Round-Up Savings Vaults
```json
// POST /api/v1/vaults
{ "walletId": 201, "goalAmount": 100.00 }

// GET /api/v1/vaults/2001 -> 200 OK
{
  "status": "SUCCESS",
  "data": {
    "id": 2001,
    "walletId": 201,
    "goalAmount": 100,
    "savedAmount": 0.75,
    "currency": "INR",
    "progressPercent": 0.75,
    "averageRoundUpPerDay": 0.025,
    "estimatedDaysRemaining": 3970,
    "estimatedCompletionDate": "2037-10-16T06:00:00.000Z"
  }
}
```

### 7.2 Group Expense Splitting
```json
// POST /api/v1/groups
{ "name": "Goa Trip", "members": ["Alice", "Bob", "Charlie", "Diana"] }

// GET /api/v1/groups/2005/settlement -> 200 OK
{
  "status": "SUCCESS",
  "memberCount": 4,
  "payments": [
    { "fromMemberId": 2003, "fromName": "Charlie", "toMemberId": 2001, "toName": "Alice", "amount": 150 },
    { "fromMemberId": 2004, "fromName": "Diana", "toMemberId": 2001, "toName": "Alice", "amount": 100 },
    { "fromMemberId": 2004, "fromName": "Diana", "toMemberId": 2002, "toName": "Bob", "amount": 50 }
  ]
}
```

### 7.3 Time-Locked Funds (`wallet_locks` + `node-cron`)
```json
// POST /api/v1/locks
{ "walletId": 201, "amount": 50000, "unlockAt": "2026-12-10T00:00:00.000Z" }

// Transfer exceeding availableBalance (balance - lockedAmount) -> 422 Unprocessable Entity
{
  "status": "ERROR",
  "errorCode": "INSUFFICIENT_AVAILABLE_BALANCE",
  "message": "Transfer exceeds available balance (available: ₹500.00, locked: ₹1248000.00, requested: ₹1000.00)"
}
```

### 7.4 Budget Preflight
```json
// POST /api/v1/transfers/preflight
{ "sourceWalletId": 201, "targetWalletId": 202, "amount": 1000 }

// 200 OK (zero state mutation)
{
  "status": "SUCCESS",
  "allowed": true,
  "remainingBudget": 2480500,
  "projectedFraudScore": 0,
  "dailyLimitExceeded": false,
  "reasons": []
}
```

### 7.5 Payment Request Links
```json
// POST /api/v1/requests
{ "walletId": 201, "amount": 250, "description": "Coffee split", "expiresInMinutes": 60, "maxUses": 1 }

// POST /api/v1/requests/REQ-AB12CD34/pay (if already paid -> 409; if expired -> 410)
{
  "status": "SUCCESS",
  "request": { "id": "REQ-AB12CD34", "uses": 1, "maxUses": 1, "status": "PAID", "payers": [{ "payerWalletId": 202 }] }
}
```

### 7.6 Dispute Workflow State Machine
Allowed transitions: `completed -> disputed -> under_review -> refunded | rejected` (`refunded` and `rejected` restricted to `compliance`).
```json
// POST /api/v1/disputes/2010/transition with invalid targetStatus from "completed" -> 409 Conflict
{
  "status": "ERROR",
  "errorCode": "INVALID_DISPUTE_TRANSITION",
  "message": "Cannot transition dispute from 'completed' to 'refunded'",
  "allowedNextStates": ["disputed"]
}
```

---

## 8. Project Directory Structure

```
FintechAPI/
├── database/                    # MySQL 8.0 DDL, indexes, seed fixtures, views & procedures
├── docs/                        # Audit report (docs/AUDIT.md) and architecture specs
├── frontend/                    # Web dashboard UI (HTML, CSS, JS controller)
├── postman/
│   ├── fixtures/                # reconciliation_sample.csv test fixture
│   ├── PayFlow_Dev_Environment.postman_environment.json
│   └── PayFlow_FinTech_API.postman_collection.json
├── scripts/
│   └── loadtest.js              # 500-concurrent P2P transfer load test & assertion script
├── src/
│   ├── addresses/vpaService.js  # @payflow VPA validation & QR payload builder
│   ├── auth/jwt.js              # HS256 JWT & RBAC helpers
│   ├── db/
│   │   ├── memoryStore.js       # Zero-dependency transactional in-memory store
│   │   └── mysqlDriver.js       # Parameterized MySQL 8.0 repository (mysql2/promise)
│   ├── disputes/disputeStateMachine.js # Dispute state machine & transition guard
│   ├── fraud/fraudEngine.js     # Per-user 30d mean/stdDev + 10m velocity engine
│   ├── groups/splitEngine.js    # Equal shares & greedy minimal settlement algorithm
│   ├── invoices/gstInvoice.js   # GST split calculator & pdfkit PDF generator
│   ├── ledger/hashChain.js      # SHA-256 ledger row hashing & verification
│   ├── locks/lockScheduler.js   # node-cron time-lock release scheduler
│   ├── reconciliation/reconcileEngine.js # CSV parser & reconciliation engine
│   ├── vaults/vaultEngine.js    # Round-up delta & 30d vault projections
│   └── app.js                   # Core HTTP router, middleware & static file server
├── tests/
│   ├── e2e.playwright.js        # Playwright end-to-end UI tests
│   ├── verify-http.cjs          # Native node --test suite (runs without npm install)
│   └── payflow.test.js          # Jest + Supertest suite
├── CHANGELOG.md
├── package.json
├── server.js                    # HTTP entrypoint
└── README.md
```

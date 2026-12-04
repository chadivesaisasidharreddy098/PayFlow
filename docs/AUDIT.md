# PayFlow FinTech API — Comprehensive Codebase & Security Audit Report

**Audit Date:** 2026-12-02  
**Scope:** Full repository inspection (`server.js`, `database/`, `docs/`, `frontend/`, `postman/`, `package.json`, `README.md`)  
**Mode:** Read-only audit (no source code modified)

---

## Executive Summary

While the project's documentation (`README.md`, `docs/`) and database scripts (`database/`) specify an enterprise MuleSoft + MySQL 8.0 financial platform with JWT RBAC, pessimistic row locking, double-entry accounting, fraud scoring, 3D Secure 2.0, and idempotent mutations, **the actual runtime application (`server.js` and `frontend/`) is a single-process Node.js server using in-memory JavaScript objects with no database connection, no authentication, no authorization, no idempotency, and no fraud or 3DS enforcement.**

Additionally, critical defects exist in both the Node.js runtime (negative-amount charge credits, unauthenticated unlimited refunds, missing daily-limit/self-transfer/status checks) and the MySQL stored procedure (`sp_execute_p2p_transfer` computes deterministic lock IDs and then ignores them, leaving deadlocks possible).

---

## 1. Audit of `README.md` Claims vs. Actual Code

| # | `README.md` Claim (Line Ref) | Documented / Expected Behavior | Actual Implementation Status | Exact Findings & File/Line References |
| :-: | :--- | :--- | :--- | :--- |
| 1 | **Sub-15ms Latency & Node.js Transaction Core** (`README.md:17`) | High-performance Node.js engine delivering sub-15ms latency with atomic ledger operations and REST `/api/v1` interfaces. | **Misleading / In-Memory Only** | `server.js:6-8, 14-144` runs purely on an in-memory JS object (`const db = { ... }`) with zero database or network I/O. Sub-15ms latency (`frontend/app.js:245-253`) only reflects local loopback memory reads; `frontend/index.html:91` hardcodes `Online (12ms)` initially. All data is lost on restart. Version mismatch: `server.js:214` reports `2.4.0`, while `package.json:3` declares `2.0.0`. |
| 2 | **MySQL 8.0 (InnoDB) Persistence & ACID Guarantees** (`README.md:18, 45-46`) | Persistent MySQL 8.0 InnoDB ledger with ACID transactional guarantees and HikariCP pooling (`docs/requirements.md:141-145`). | **Not Implemented** | `package.json:1-27` has zero dependencies (no `mysql2` or DB driver). `server.js:6-8` only imports `http`, `fs`, and `path`. None of the scripts in `database/` are connected to or executed by `server.js`. |
| 3 | **Row-Level Pessimistic Locking (`SELECT ... FOR UPDATE`)** (`README.md:18`) | Row-level pessimistic locks inside ACID transactions (`docs/business-flows.md:352-357`). | **Not Implemented in Runtime; Present in Unused SQL** | `server.js` has no SQL queries or locking primitives. `database/04_views_procedures.sql:153-161` uses `SELECT ... FOR UPDATE`, but is never invoked by the application and contains a lock-ordering bug (see #5 below). |
| 4 | **Decimal Monetary Precision** (`README.md:18`) | Strict `DECIMAL(15, 2)` precision (`docs/database-design.md:13`) avoiding IEEE 754 float errors. | **Violated in Runtime & Frontend** | `database/01_schema.sql:74, 100-101, 139-140` uses `DECIMAL(15, 2)`, **but** `server.js:273, 280, 314, 324, 352, 371, 373, 463, 471, 497, 502` and `frontend/app.js:540, 554, 598, 615, 655` perform arithmetic with IEEE 754 JS `Number` / `parseFloat`. |
| 5 | **Double-Entry Bookkeeping** (`README.md:7, 19`) | Strict credit/debit transaction pairs ensuring balanced sovereign ledger reconciliation. | **Partially Implemented in SQL; Broken in `server.js`** | `database/04_views_procedures.sql:212-216` inserts paired `TRANSFER_DEBIT` and `TRANSFER_CREDIT` rows (though leaving `parent_transaction_id` `NULL`). In `server.js:370-385`, `POST /api/v1/transfers` updates both wallets' balances (`371-373`) **but inserts only a single `TRANSFER_DEBIT` record** (`375-385`) with no `TRANSFER_CREDIT` record for `targetWallet`. Deposits (`281-291`), withdrawals (`326-336`), charges (`474-484`), and refunds (`504-514`) are single-entry only. Seed balance mismatch: `server.js:33` sets wallet `201` to `1248500.00`, which does not reconcile with `server.js:67-96` (`500000 - 15000 - 3499 = 481501`). |
| 6 | **Deterministic Lock Ordering** (`README.md:20`, `docs/business-flows.md:358-361`) | Multi-wallet transfers lock wallets in strictly ascending `wallet_id` order (`min(A,B) -> max(A,B)`). | **Broken in SQL; Absent in `server.js`** | `server.js:348-395` has no locking. In `database/04_views_procedures.sql:141-161`, lines `142-148` compute `v_first_lock_id` and `v_second_lock_id`, **but lines `153-161` never reference those variables** and instead lock `p_sender_wallet_id` first and `p_receiver_wallet_id` second. Concurrent opposing transfers (`201 -> 202` and `202 -> 201`) can deadlock. |
| 7 | **Daily Limit Verification** (`README.md:20`) | Enforce daily debit cap (`dailyLimit`) before approving debits. | **Not Implemented** | `server.js:23-24, 35-36, 47-48, 59-60` defines `dailyLimit` and `spentToday` and increments `spentToday` (`325, 372, 472`), **but never checks `wallet.spentToday + amount > wallet.dailyLimit`** on withdraw (`303-345`), transfers (`348-395`), or payments (`460-492`). `database/04_views_procedures.sql:99-223` also ignores `wallets.daily_limit`. |
| 8 | **Concurrency Protection / Zero Double-Spend Window** (`README.md:11, 20`) | Idempotency keys + pessimistic locking + active-state/balance checks prevent double-spending. | **Not Implemented / Vulnerable** | `server.js` lacks idempotency keys (Section 3) and DB transactions (Section 4). Additionally: (a) `POST /api/v1/transfers` (`server.js:348-395`) fails to check `sourceId === targetId` (allowing self-transfers that inflate `spentToday`) and fails to block transfers to inactive `targetWallet` (`203` `BLOCKED`); (b) `POST /api/v1/payments/charge` (`server.js:463-471`) **lacks `amount <= 0` validation**, so a negative `amount` *credits* the wallet (`balance -= -amount`); (c) `POST /api/v1/payments/refund` (`server.js:494-522`) lacks `amount <= 0` validation, `wallet.status` validation, and prior-payment verification, allowing unbounded balance inflation. |
| 9 | **Zero-Trust Security Architecture & RBAC** (`README.md:6, 11`, `docs/security.md:8-106`) | All requests authenticated via HMAC-SHA256/RS256 JWT; strict RBAC (`CUSTOMER`, `SUPPORT_AGENT`, `ADMIN`) and BOLA ownership checks; no client secrets exposed. | **Not Implemented** | `server.js` performs zero JWT validation, zero `client_id`/`client_secret` verification, zero RBAC checks, and zero ownership checks (Section 2). The `/auth/register`, `/auth/login`, `/auth/refresh-token` endpoints do not exist in `server.js`. `frontend/app.js:11-12` embeds hardcoded `CLIENT_ID` and `CLIENT_SECRET` directly in client JS, violating `docs/security.md:160`. |
| 10 | **Immutable Audit Trails** (`README.md:18`, `docs/requirements.md:173`) | Write immutable `audit_logs` records for auth events, status overrides, and high-value transactions. | **Not Implemented in Runtime** | `database/01_schema.sql:212-229` defines `audit_logs`, but `server.js` has no audit log storage and never records audit events on wallet freeze/unfreeze (`246-262`), fraud resolution (`440-457`), or transfers (`348-395`). |
| 11 | **3D Secure 2.0 Merchant Rails** (`README.md:6, 21`) | Encrypted checkout tokenization, 3DS OTP verification, partial/full refund flows. | **Not Implemented** | `server.js:460-522` charges/refunds wallets directly without 3DS challenge, OTP verification, tokenization, or payment-to-refund linkage. Current `frontend/index.html` and `frontend/app.js` do not implement a 3DS checkout UI or call `/api/v1/payments/charge`. Only static mock `SMS-903` (`server.js:130-136`, `frontend/app.js:58-65`) mentions a hardcoded OTP `749201`. |
| 12 | **Real-Time Rule-Based Fraud Detection Radar** (`README.md:11, 22`, `docs/security.md:171-249`) | Evaluate 5 rules (amount > ₹1L, velocity > 5/min, blocked wallet, failed spike, smurfing) in real time before settlement. | **Stubbed / Static Only** | `server.js:106-110` stores a static `fraudScore: 12` and 2 hardcoded `fraudAlerts`. No transaction route (`/deposit`, `/withdraw`, `/transfers`, `/payments/charge`) invokes fraud evaluation or creates alerts. `POST /api/v1/fraud/resolve` (`server.js:440-457`) only removes an alert by ID and adjusts `fraudScore` by `-7` or `+15` without validating `alertId` or `resolution` or updating wallets/transactions. Current `frontend/` does not call `/api/v1/fraud/*`. |
| 13 | **Multi-Currency FX Engine** (`README.md:23`) | Real-time conversion across INR, USD, EUR, GBP, AED, and JPY. | **Not Implemented** | Absent from `server.js`, `frontend/index.html`, and `frontend/app.js`. All wallets in `server.js:15-63` are INR-only. |
| 14 | **Interactive FinTech Console (Dark Glassmorphic, Persona Switcher)** (`README.md:24`) | Glassmorphic dark-mode dashboard with persona switching, virtual card toggle, payee whitelist, audio chimes, CSV export. | **Partially Implemented / Divergent** | `frontend/styles.css:2-20` was redesigned to a **white/light-grey theme** (`#f8fafc` / `#ffffff`), contradicting README's "glassmorphic dark-mode" claim. Persona switching is absent in current `frontend/index.html` and `frontend/app.js` (hardcoded to wallet `201` at `app.js:589, 647, 683`). Card CVV toggle (`1070-1074`), payee whitelist (`397-417`), audio chimes (`81-111`), and CSV export (`742-772`) exist, **but** `frontend/app.js` never fetches initial data from `/api/v1/*`, ignores `apiDispatch` errors (`217-239`), never calls `POST /api/v1/beneficiaries` (`1001-1025`), and never calls `POST /api/v1/wallets/:id/status` on card freeze (`1077-1085`). |
| 15 | **REST Catalog, MuleSoft Architecture & Automated Test Suite** (`README.md:53-70, 91-118`, `docs/*`, `postman/*`, `package.json:9`) | 26 MuleSoft endpoints on port `8081` (`postman/`, `docs/api-design.md`) and automated verification (`package.json:9`). | **Out of Sync / No Real Tests** | `docs/*` and `postman/` specify MuleSoft 4.x/APIkit/RAML routes (`/auth/*`, `/customers/*`, `/payments`, `/admin/*`, `/notifications/*`) on port `8081` (`postman/PayFlow_Dev_Environment.postman_environment.json:7`), whereas `server.js` is Node.js on port `3000` with different routes (`/api/v1/payments/charge`, `/api/v1/sms`, `/api/v1/mandates`, etc.) and no `/auth/*`. `package.json:9` `"test"` script only runs `console.log('All PayFlow FinTech transaction tests pass')`. |

---

## 2. Missing Authentication, Authorization & Access Control on Endpoints

### 2.1 Global Auth Findings
* **No Auth Middleware in `server.js`**: Every route under `/api/v1/*` (`server.js:208-578`) executes without checking `Authorization: Bearer <jwt>`, `client_id`, or `client_secret`.
* **Ignored Headers**: `server.js:183, 192` advertises `Authorization, client_id, client_secret` in `Access-Control-Allow-Headers`, but `server.js` never reads `req.headers['authorization']`, `req.headers['client_id']`, or `req.headers['client_secret']`.
* **Client-Side Credential Exposure**: `frontend/app.js:11-12, 223-224` hardcodes `CLIENT_ID` and `CLIENT_SECRET` in browser-served JavaScript (violating `docs/security.md:160`).
* **Missing Auth Endpoints**: `POST /api/v1/auth/register`, `POST /api/v1/auth/login`, and `POST /api/v1/auth/refresh-token` (`docs/api-design.md:64-149`, `postman/PayFlow_FinTech_API.postman_collection.json:51-183`) are completely absent from `server.js`.

### 2.2 Per-Endpoint Authentication & RBAC Gaps in `server.js`

| Endpoint | Line Ref | Expected Access (`docs/requirements.md:103-133`) | Actual Enforcement & Vulnerability |
| :--- | :--- | :--- | :--- |
| `GET /api/v1/health` | `server.js:210-224` | Public liveness probe (`docs/architecture.md:195`) | Unauthenticated (expected), but exposes internal metrics (`activeWallets`, `totalTransactions`, `fraudRiskScore`, `uptimeSeconds` at `217-222`). |
| `GET /api/v1/wallets` | `server.js:227-233` | `ADMIN` only (`requirements.md:129`) | **No auth, no RBAC.** Exposes all customer wallet IDs, customer IDs, wallet numbers, balances, and daily limits. |
| `GET /api/v1/wallets/:id` | `server.js:235-243` | `CUSTOMER` (Owner only), `SUPPORT_AGENT`, `ADMIN` (`requirements.md:113`) | **No auth, BOLA/IDOR.** Any unauthenticated caller can enumerate and inspect any wallet (`200`, `201`, `202`, `203`). |
| `POST /api/v1/wallets/:id/status` | `server.js:246-262` | `ADMIN` only (`requirements.md:132`) | **Critical — No auth, no RBAC.** Any anonymous caller can unfreeze blocked wallet `203` or freeze `200`/`201`. Also accepts arbitrary strings in `body.status` (`254`). |
| `POST /api/v1/wallets/:id/deposit` | `server.js:265-300` | `CUSTOMER` (Owner only) (`requirements.md:114`) | **No auth, no ownership check.** Anonymous callers can credit funds to any wallet (even `BLOCKED` wallets). |
| `POST /api/v1/wallets/:id/withdraw` | `server.js:303-345` | `CUSTOMER` (Owner only) (`requirements.md:115`) | **Critical — No auth, no ownership check.** Anonymous callers can withdraw/drain any active wallet. |
| `POST /api/v1/transfers` | `server.js:348-395` | `CUSTOMER` (Owner of `sourceWalletId`) (`requirements.md:116`) | **Critical — No auth, no ownership check.** Caller passes arbitrary `sourceWalletId` and `targetWalletId` (`350-351`) and can drain any active wallet (`200`, `201`, `202`). |
| `GET /api/v1/transactions` | `server.js:398-404` | `CUSTOMER` (Self), `SUPPORT_AGENT`, `ADMIN` (`requirements.md:123-125, 130`) | **No auth, BOLA/IDOR.** Omitting `?walletId=` returns every user's transaction history; passing `?walletId=` reads any user's ledger. |
| `GET /api/v1/beneficiaries` | `server.js:407-410` | `CUSTOMER` (Self) | **No auth, no tenant scoping.** Exposes payee names, account numbers, IFSC codes, and limits globally. |
| `POST /api/v1/beneficiaries` | `server.js:411-428` | `CUSTOMER` (Self) | **No auth, no tenant scoping.** Anonymous callers can inject arbitrary payees into the global list. |
| `GET /api/v1/fraud/radar` | `server.js:431-438` | `SUPPORT_AGENT`, `ADMIN` (`requirements.md:131`) | **No auth, no RBAC.** Exposes internal fraud risk score and alert details. |
| `POST /api/v1/fraud/resolve` | `server.js:440-457` | `ADMIN` only (`requirements.md:74-75`) | **Critical — No auth, no RBAC.** Any anonymous caller can dismiss fraud alerts and reduce `fraudScore`. |
| `POST /api/v1/payments/charge` | `server.js:460-492` | `CUSTOMER` (Owner of `walletId`) (`requirements.md:119`) | **Critical — No auth, no ownership check.** Defaults `walletId` to `201` (`462`) and allows charging any active wallet anonymously. |
| `POST /api/v1/payments/refund` | `server.js:494-522` | `CUSTOMER` (Eligible) / `ADMIN` (`requirements.md:121`) | **Critical — No auth, no RBAC, no payment check.** Defaults `walletId` to `201` (`496`) and `amount` to `8450.00` (`497`), allowing anonymous callers to mint funds. |
| `GET /api/v1/sms` | `server.js:525-531` | `CUSTOMER` (Self), `SUPPORT_AGENT`, `ADMIN` (`requirements.md:126`) | **Critical — No auth (OTP & PII Leak).** Exposes SMS messages containing 3DS OTP `749201` (`130-136`) and account balances to anyone. |
| `POST /api/v1/sms/send` | `server.js:533-550` | Internal system only | **No auth.** Anonymous callers can spoof `PAYFLW-BANK` / `PAYFLW-OTP` alerts into the SMS inbox. |
| `GET /api/v1/mandates` | `server.js:553-559` | `CUSTOMER` (Self) / `ADMIN` | **No auth.** Exposes recurring payment mandates globally. |
| `POST /api/v1/mandates/:id/toggle` | `server.js:561-575` | `CUSTOMER` (Owner) / `ADMIN` | **No auth.** Anonymous callers can pause or resume any mandate. |

---

## 3. Missing Idempotency on `/transfers`, `/payments/charge`, `/payments/refund` (and Other Mutating Routes)

### 3.1 Contract vs. Implementation Gap
* **Specification**: `docs/api-design.md:16, 287, 317, 351, 398` and `docs/business-flows.md:349-351` require an `Idempotency-Key` (UUID v4) header on state-mutating requests with a 120-second deduplication cache returning the original response. `docs/security.md:19` relies on `Idempotency-Key` to defeat replay attacks.
* **CORS Pre-flight Blocker**: `server.js:183, 192` omits `Idempotency-Key` from `Access-Control-Allow-Headers` (`Content-Type, Authorization, client_id, client_secret, X-Correlation-ID`), meaning cross-origin clients sending `Idempotency-Key` fail CORS preflight.
* **No Idempotency Storage in Code or Schema**: `server.js` never reads `req.headers['idempotency-key']` and maintains no idempotency cache. `database/01_schema.sql` contains no `idempotency_keys` table and no `idempotency_key` column on `transactions` or `payments`.
* **Postman Collection Gap**: `postman/PayFlow_FinTech_API.postman_collection.json:302, 332, 354, 402` sends `Idempotency-Key` on deposit, withdraw, transfer, and payment, **but omits `Idempotency-Key` on `POST /payments/{paymentId}/refund`** (`lines 439-453`).

### 3.2 Endpoint-Specific Findings

1. **`POST /api/v1/transfers`** (`server.js:348-395`)
   * **Missing `Idempotency-Key` Handling**: Does not require or check `Idempotency-Key`. Retrying a timed-out transfer request re-executes lines `371-385`, double-debiting `sourceWallet` and double-crediting `targetWallet`.
   * **Non-Unique Reference Generation**: Generates `id: Date.now()` and `ref: 'TXN-' + Date.now().toString().slice(-6) + '-P2P'` (`server.js:376-377`), which collide if two requests execute within the same millisecond.
   * **Frontend Lack of Retry/Double-Submit Guard**: `frontend/app.js:217-239, 589` (`apiDispatch` / `executeUpiTransfer`) neither generates nor transmits an `Idempotency-Key` header.

2. **`POST /api/v1/payments/charge`** (`server.js:460-492`)
   * **Missing `Idempotency-Key` Handling**: Does not require or check `Idempotency-Key`. Network retries charge the wallet multiple times.
   * **Missing Order Uniqueness Check**: Unlike `docs/api-design.md:404` (`orderId`) and `database/01_schema.sql:138`, `server.js:461-464` ignores `orderId` completely. Even in `database/02_indexes.sql:40`, `idx_payments_order_merchant` is a non-unique `CREATE INDEX`, not a `UNIQUE` constraint—so the MySQL schema itself fails to prevent duplicate charges for the same `(merchant_id, order_id)`.

3. **`POST /api/v1/payments/refund`** (`server.js:494-522`)
   * **Missing `Idempotency-Key` Handling**: Does not require or check `Idempotency-Key`. Retries repeatedly credit `wallet.balance += amount` (`server.js:502`).
   * **No Payment State / Refund Cap Check**: Does not accept or verify `paymentId` or `transactionId`, does not check `payments.status` or `refunded_amount + amount <= original_amount` (`database/01_schema.sql:152`), and defaults missing/zero `amount` to `8450.00` (`server.js:497`). Replaying the request generates unlimited credits.

4. **Other Mutating Routes Missing Idempotency**:
   * `POST /api/v1/wallets/:id/deposit` (`server.js:265-300`) — replays repeatedly credit wallet balance.
   * `POST /api/v1/wallets/:id/withdraw` (`server.js:303-345`) — replays repeatedly debit wallet balance.

---

## 4. SQL Parameterization & Transaction Wrapping Audit

### 4.1 SQL Parameterization Assessment
* **`database/` SQL Files**:
  * `database/01_schema.sql`, `database/02_indexes.sql`, `database/03_seed_data.sql`, `database/04_views_procedures.sql`, and `database/init_database.sql` contain static DDL, DML, views, and a stored procedure (`sp_execute_p2p_transfer`).
  * `database/04_views_procedures.sql:99-223` uses typed `IN` parameters (`p_sender_wallet_id`, `p_receiver_wallet_id`, `p_amount`, `p_note`) and local variables (`v_*`) directly in SQL statements without string-concatenated dynamic SQL (`PREPARE`/`EXECUTE`), so there is **no SQL injection** inside the stored procedure itself.
* **`server.js` Runtime**:
  * `server.js` executes **zero SQL queries** (no MySQL driver or query layer exists at all), so parameterized MySQL execution described in `docs/security.md:128-146` and `docs/architecture.md:162` is completely absent from the Node.js codebase.

### 4.2 Transaction Wrapping, Locking & Schema Defects

1. **Broken Deterministic Lock Ordering in `sp_execute_p2p_transfer` (`database/04_views_procedures.sql:141-161`)**
   * Lines `142-148` compute `v_first_lock_id` and `v_second_lock_id` (`min` and `max` of sender/receiver wallet IDs) to prevent deadlocks.
   * **Bug**: Lines `153-161` completely ignore `v_first_lock_id` and `v_second_lock_id`:
     ```sql
     SELECT balance, status INTO v_sender_balance, v_sender_status
     FROM `wallets` WHERE `wallet_id` = p_sender_wallet_id FOR UPDATE;

     SELECT status INTO v_receiver_status
     FROM `wallets` WHERE `wallet_id` = p_receiver_wallet_id FOR UPDATE;
     ```
   * Because locks are still acquired in caller order (`sender` then `receiver`), concurrent opposing transfers (`201 -> 202` and `202 -> 201`) can trigger `ER_LOCK_DEADLOCK`.
   * Additionally, `v_sender_status IS NULL` (`164`) is checked *after* line `158` has already acquired a `FOR UPDATE` lock on `p_receiver_wallet_id`.

2. **Transaction Reference Collision Risk in `sp_execute_p2p_transfer` (`database/04_views_procedures.sql:198-199`)**
   * `v_sender_txn_ref` and `v_receiver_txn_ref` concatenate `DATE_FORMAT(NOW(), '%Y%m%d%H%i%s')` (1-second resolution) with `LPAD(FLOOR(RAND() * 9999), 4, '0')` (only 9,999 values). Under concurrent transfers within the same second, `UK_transactions_txn_ref` (`database/01_schema.sql:111`) will collide and force `SQLEXCEPTION` rollbacks (`118-124`).

3. **Unenforced `daily_limit` & Missing `parent_transaction_id` in `sp_execute_p2p_transfer` (`database/04_views_procedures.sql:153-216`)**
   * The procedure does not select `daily_limit` or verify cumulative daily debits before debiting (`189-204`).
   * Paired `TRANSFER_DEBIT` and `TRANSFER_CREDIT` rows (`212-216`) leave `parent_transaction_id` (`01_schema.sql:105`) `NULL`.

4. **Missing Database Transaction Wrapping in `server.js` (`server.js:265-522`)**
   * None of `deposit` (`265-300`), `withdraw` (`303-345`), `transfers` (`348-395`), `payments/charge` (`460-492`), or `payments/refund` (`494-522`) use a database transaction (`BEGIN`/`COMMIT`/`ROLLBACK`).
   * In `POST /api/v1/transfers` (`371-385`), `sourceWallet.balance`, `sourceWallet.spentToday`, `targetWallet.balance`, and `db.transactions` are mutated sequentially in memory with no rollback handler on partial failure and no multi-instance concurrency safety (violating `docs/deployment.md:43` multi-replica architecture).

5. **Flawed Transaction Boundaries in `docs/business-flows.md`**
   * **Merchant Payment Flow (`docs/business-flows.md:234-255`)**: Opens and commits a transaction (`234-237`) inserting `payments` and `transactions` (`PROCESSING`) **without locking or debiting `wallets.balance`**, then calls the external gateway (`239`) and updates status (`242-243`).
   * **Refund Processing Flow (`docs/business-flows.md:273-297`)**: Reads `payments` **without `FOR UPDATE`** (`275`), calls the external gateway to issue the refund (`284`), and **only afterwards** opens `BEGIN TRANSACTION` (`287`). Two concurrent refund requests can both pass lines `275-282` and both trigger external gateway refunds before either updates `payments.status = 'REFUNDED'`.

6. **Schema & Seed Integrity Issues (`database/01_schema.sql`, `02_indexes.sql`, `03_seed_data.sql`)**
   * `database/02_indexes.sql:40`: `idx_payments_order_merchant` is non-unique, allowing duplicate payment rows for the same `(merchant_id, order_id)`.
   * `database/03_seed_data.sql:33-36, 48-63`: Seed wallet `201` starts at `50000.00` despite seed ledger rows `1001` (`+50000`), `1003` (`-2000`), `1005` (`-3499`), and `1006` (`150000 PROCESSING`) yielding a different balance (`44501.00`).
   * `database/03_seed_data.sql:5, 15-20`: Reuses a single placeholder BCrypt hash across all 5 seeded accounts (`admin_user`, `support_agent`, and customers).
   * `database/01_schema.sql:16, 22-235`: Unconditional `DROP TABLE IF EXISTS` with `FOREIGN_KEY_CHECKS = 0` makes the script unsafe to run against a populated database.

---

## 5. Additional Critical Security & Functional Defects Found

1. **Negative Amount Credit Vulnerability in `POST /api/v1/payments/charge` (`server.js:463-471`)**
   * `const amount = parseFloat(body.amount) || 0;` — missing `if (amount <= 0)` check. Because `wallet.balance < amount` (`469`) is `false` for negative amounts, `wallet.balance -= amount` (`471`) **adds** money to the wallet.
2. **Malformed JSON Silently Treated as `{}` (`server.js:169-173`)**
   * `parseRequestBody` catches `JSON.parse` errors and resolves `{}` instead of returning `400 Bad Request`. Combined with `server.js:497` (`amount = parseFloat(body.amount) || 8450.00`), sending invalid JSON to `/api/v1/payments/refund` credits `₹8,450.00` to wallet `201`.
3. **Unvalidated `status` Assignment (`server.js:254`)**
   * `POST /api/v1/wallets/:id/status` assigns `body.status` directly to `wallet.status` without validating against `['ACTIVE', 'FROZEN', 'BLOCKED', 'CLOSED']`.
4. **Stored/DOM XSS via Unescaped `innerHTML` & Inline `onclick` in `frontend/app.js`**
   * `frontend/app.js:135, 345, 382, 408, 412, 439, 443, 465, 711` directly interpolate strings (`name`, `account`, `text`, `ref`, `bank`) into `innerHTML` and inline `onclick="..."` handlers without HTML/attribute escaping.
5. **Frontend-Backend State Desynchronization (`frontend/app.js`)**
   * `frontend/app.js:15-73` initializes hardcoded client state (`balance: 1248500.00`) and never hydrates from `GET /api/v1/wallets`, `/transactions`, `/beneficiaries`, `/sms`, or `/mandates`.
   * `apiDispatch` (`frontend/app.js:217-239`) discards non-OK HTTP responses and network errors silently after client state has already been mutated (`554, 615, 655`), causing UI balances to diverge from the server.
   * Adding a beneficiary (`1001-1025`) and toggling card freeze (`1077-1085`) only update browser memory and never persist to `server.js`.

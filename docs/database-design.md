# PayFlow – FinTech Payment & Transaction Management API
## Phase 1: Logical Database Architecture & Entity-Relationship Design

---

## 1. Overview & Database Philosophy

The persistence layer of **PayFlow** is designed for high-integrity financial ledger accounting. In a mission-critical FinTech environment, the database must enforce ACID compliance, strict referential integrity, strong data types (avoiding floating-point arithmetic errors for monetary amounts), and robust concurrency controls.

### Core Database Principles:
- **Engine**: MySQL 8.0 with InnoDB storage engine for native row-level locking, foreign keys, and crash recovery.
- **Character Set**: `utf8mb4` with `utf8mb4_unicode_ci` collation for universal character and emoji support.
- **Monetary Precision**: All financial balances, amounts, and fees utilize `DECIMAL(15, 2)` to avoid IEEE 754 floating-point inaccuracies.
- **Double-Entry Ledger Foundations**: Financial mutations generate paired or uniquely tracked ledger movements within `transactions`.
- **Soft Deletes & Immutability**: Historical financial records (`transactions`, `payments`, `audit_logs`, `fraud_alerts`) are strictly immutable and cannot be physically deleted.

---

## 2. Entity-Relationship (ER) Diagram

```mermaid
erDiagram
    USERS ||--|| CUSTOMERS : "owns profile (1:1)"
    USERS ||--o{ AUDIT_LOGS : "generates (1:N)"
    CUSTOMERS ||--o{ WALLETS : "holds accounts (1:N)"
    CUSTOMERS ||--o{ BENEFICIARIES : "maintains contacts (1:N)"
    CUSTOMERS ||--o{ NOTIFICATIONS : "receives alerts (1:N)"
    WALLETS ||--o{ TRANSACTIONS : "records ledger entries (1:N)"
    TRANSACTIONS ||--o| PAYMENTS : "associated gateway charge (1:1)"
    TRANSACTIONS ||--o{ FRAUD_ALERTS : "flags risk evaluations (1:N)"

    USERS {
        bigint user_id PK
        varchar username UK
        varchar email UK
        varchar password_hash
        varchar role
        varchar status
        timestamp created_at
        timestamp updated_at
    }

    CUSTOMERS {
        bigint customer_id PK
        bigint user_id FK
        varchar first_name
        varchar last_name
        varchar phone UK
        varchar kyc_status
        varchar kyc_document_id
        text address
        timestamp created_at
        timestamp updated_at
    }

    WALLETS {
        bigint wallet_id PK
        bigint customer_id FK
        varchar wallet_number UK
        decimal balance
        varchar currency
        decimal daily_limit
        varchar status
        timestamp created_at
        timestamp updated_at
    }

    TRANSACTIONS {
        bigint transaction_id PK
        varchar txn_ref UK
        bigint wallet_id FK
        varchar type
        decimal amount
        decimal fee
        varchar currency
        varchar status
        varchar description
        bigint related_wallet_id
        timestamp created_at
        timestamp updated_at
    }

    PAYMENTS {
        bigint payment_id PK
        varchar payment_ref UK
        bigint transaction_id FK
        varchar merchant_id
        varchar order_id
        decimal amount
        decimal refunded_amount
        varchar payment_method
        varchar gateway_name
        varchar gateway_ref
        varchar status
        timestamp created_at
        timestamp updated_at
    }

    BENEFICIARIES {
        bigint beneficiary_id PK
        bigint customer_id FK
        bigint target_wallet_id FK
        varchar nickname
        varchar status
        timestamp created_at
    }

    NOTIFICATIONS {
        bigint notification_id PK
        bigint customer_id FK
        varchar channel
        varchar recipient
        varchar title
        text message
        varchar status
        timestamp sent_at
        timestamp created_at
    }

    AUDIT_LOGS {
        bigint audit_id PK
        bigint user_id FK
        varchar action
        varchar entity_name
        varchar entity_id
        varchar ip_address
        varchar user_agent
        varchar correlation_id
        text details
        varchar status
        timestamp created_at
    }

    FRAUD_ALERTS {
        bigint alert_id PK
        bigint transaction_id FK
        varchar rule_code
        varchar risk_level
        decimal score
        varchar decision
        text reason
        varchar reviewed_by
        timestamp reviewed_at
        timestamp created_at
    }
```

---

## 3. Detailed Logical Entity Catalog

### 3.1 `users`
* **Purpose**: Primary identity and authentication record for all platform actors (Customers, Administrators, Support Agents).
* **Primary Key**: `user_id` (`BIGINT UNSIGNED AUTO_INCREMENT`)
* **Important Fields**:
  - `username` (`VARCHAR(50)`, UNIQUE, NOT NULL): Unique login handle.
  - `email` (`VARCHAR(120)`, UNIQUE, NOT NULL): Normalized primary email contact.
  - `password_hash` (`VARCHAR(255)`, NOT NULL): BCrypt salted cryptographic hash.
  - `role` (`ENUM('CUSTOMER', 'ADMIN', 'SUPPORT_AGENT')`, NOT NULL, DEFAULT `'CUSTOMER'`).
  - `status` (`ENUM('ACTIVE', 'SUSPENDED', 'LOCKED', 'DEACTIVATED')`, NOT NULL, DEFAULT `'ACTIVE'`).
  - `failed_login_attempts` (`INT`, NOT NULL, DEFAULT 0).
  - `last_login_at` (`TIMESTAMP`, NULLABLE).
  - `created_at`, `updated_at` (`TIMESTAMP`, NOT NULL).
* **Foreign Keys**: None.
* **Relationships**:
  - One-to-One with `customers` (`users.user_id = customers.user_id`).
  - One-to-Many with `audit_logs` (`users.user_id = audit_logs.user_id`).

---

### 3.2 `customers`
* **Purpose**: Houses KYC, profile attributes, and identity metadata specific to transacting end-users.
* **Primary Key**: `customer_id` (`BIGINT UNSIGNED AUTO_INCREMENT`)
* **Important Fields**:
  - `user_id` (`BIGINT UNSIGNED`, UNIQUE, NOT NULL): Foreign key pointing to `users`.
  - `first_name` (`VARCHAR(60)`, NOT NULL).
  - `last_name` (`VARCHAR(60)`, NOT NULL).
  - `phone` (`VARCHAR(20)`, UNIQUE, NOT NULL): E.164 formatted telephone number.
  - `kyc_status` (`ENUM('PENDING', 'VERIFIED', 'REJECTED')`, NOT NULL, DEFAULT `'PENDING'`).
  - `kyc_document_type` (`VARCHAR(30)`, NULLABLE) (e.g., AADHAAR, PAN, PASSPORT).
  - `kyc_document_id` (`VARCHAR(50)`, NULLABLE) (Masked/Hashed for storage).
  - `address` (`TEXT`, NULLABLE).
  - `created_at`, `updated_at` (`TIMESTAMP`, NOT NULL).
* **Foreign Keys**:
  - `FK_customers_users`: `user_id` REFERENCES `users(user_id)` ON DELETE RESTRICT.
* **Relationships**:
  - One-to-Many with `wallets` (`customers.customer_id = wallets.customer_id`).
  - One-to-Many with `beneficiaries` (`customers.customer_id = beneficiaries.customer_id`).
  - One-to-Many with `notifications` (`customers.customer_id = notifications.customer_id`).

---

### 3.3 `wallets`
* **Purpose**: Represents digital accounts holding stored monetary value, associated currencies, limits, and operational states.
* **Primary Key**: `wallet_id` (`BIGINT UNSIGNED AUTO_INCREMENT`)
* **Important Fields**:
  - `customer_id` (`BIGINT UNSIGNED`, NOT NULL): Account holder reference.
  - `wallet_number` (`VARCHAR(32)`, UNIQUE, NOT NULL): Externalized public identifier (e.g., `WLT-IN-98234123`).
  - `balance` (`DECIMAL(15, 2)`, NOT NULL, DEFAULT `0.00`): Stored account balance.
  - `currency` (`VARCHAR(3)`, NOT NULL, DEFAULT `'INR'`): ISO 4217 currency code.
  - `daily_limit` (`DECIMAL(15, 2)`, NOT NULL, DEFAULT `100000.00`): Maximum daily debit volume.
  - `status` (`ENUM('ACTIVE', 'FROZEN', 'BLOCKED', 'CLOSED')`, NOT NULL, DEFAULT `'ACTIVE'`).
  - `created_at`, `updated_at` (`TIMESTAMP`, NOT NULL).
* **Foreign Keys**:
  - `FK_wallets_customers`: `customer_id` REFERENCES `customers(customer_id)` ON DELETE RESTRICT.
* **Relationships**:
  - One-to-Many with `transactions` (`wallets.wallet_id = transactions.wallet_id`).

---

### 3.4 `transactions`
* **Purpose**: Immutable ledger tracking all balance credits, debits, transfers, fees, and operational states.
* **Primary Key**: `transaction_id` (`BIGINT UNSIGNED AUTO_INCREMENT`)
* **Important Fields**:
  - `txn_ref` (`VARCHAR(64)`, UNIQUE, NOT NULL): Business identifier (e.g., `TXN-20261006-892143`).
  - `wallet_id` (`BIGINT UNSIGNED`, NOT NULL): Associated wallet being credited/debited.
  - `type` (`ENUM('DEPOSIT', 'WITHDRAWAL', 'TRANSFER_DEBIT', 'TRANSFER_CREDIT', 'PAYMENT', 'REFUND')`, NOT NULL).
  - `amount` (`DECIMAL(15, 2)`, NOT NULL): Absolute transaction magnitude.
  - `fee` (`DECIMAL(15, 2)`, NOT NULL, DEFAULT `0.00`): Platform processing fee.
  - `currency` (`VARCHAR(3)`, NOT NULL, DEFAULT `'INR'`).
  - `status` (`ENUM('PENDING', 'PROCESSING', 'SUCCESS', 'FAILED', 'CANCELLED', 'REFUNDED')`, NOT NULL).
  - `related_wallet_id` (`BIGINT UNSIGNED`, NULLABLE): Counter-party wallet in P2P transfers.
  - `description` (`VARCHAR(255)`, NULLABLE).
  - `failure_reason` (`VARCHAR(255)`, NULLABLE).
  - `created_at`, `updated_at` (`TIMESTAMP`, NOT NULL).
* **Foreign Keys**:
  - `FK_transactions_wallets`: `wallet_id` REFERENCES `wallets(wallet_id)` ON DELETE RESTRICT.
* **Relationships**:
  - One-to-One with `payments` (`transactions.transaction_id = payments.transaction_id`).
  - One-to-Many with `fraud_alerts` (`transactions.transaction_id = fraud_alerts.transaction_id`).

---

### 3.5 `payments`
* **Purpose**: Records merchant transactions, gateway interactions, external authorization IDs, and refund details.
* **Primary Key**: `payment_id` (`BIGINT UNSIGNED AUTO_INCREMENT`)
* **Important Fields**:
  - `payment_ref` (`VARCHAR(64)`, UNIQUE, NOT NULL): PayFlow payment token (`PAY-20261006-0012`).
  - `transaction_id` (`BIGINT UNSIGNED`, NOT NULL): Link to ledger entry.
  - `merchant_id` (`VARCHAR(64)`, NOT NULL): Identifier of receiving merchant/platform.
  - `order_id` (`VARCHAR(64)`, NOT NULL): Client-side merchant order reference.
  - `amount` (`DECIMAL(15, 2)`, NOT NULL).
  - `refunded_amount` (`DECIMAL(15, 2)`, NOT NULL, DEFAULT `0.00`).
  - `payment_method` (`ENUM('WALLET', 'CARD', 'UPI', 'NETBANKING')`, NOT NULL).
  - `gateway_name` (`VARCHAR(32)`, NOT NULL, DEFAULT `'MOCK_GATEWAY'`).
  - `gateway_ref` (`VARCHAR(128)`, NULLABLE): Reference returned by payment provider.
  - `status` (`ENUM('PENDING', 'SUCCESS', 'FAILED', 'REFUNDED', 'PENDING_RECONCILIATION')`, NOT NULL).
  - `created_at`, `updated_at` (`TIMESTAMP`, NOT NULL).
* **Foreign Keys**:
  - `FK_payments_transactions`: `transaction_id` REFERENCES `transactions(transaction_id)` ON DELETE RESTRICT.

---

### 3.6 `beneficiaries`
* **Purpose**: Stores trusted recipient accounts and P2P counter-parties saved by customers for quick transfers.
* **Primary Key**: `beneficiary_id` (`BIGINT UNSIGNED AUTO_INCREMENT`)
* **Important Fields**:
  - `customer_id` (`BIGINT UNSIGNED`, NOT NULL): Originating customer.
  - `target_wallet_id` (`BIGINT UNSIGNED`, NOT NULL): Target recipient wallet.
  - `nickname` (`VARCHAR(60)`, NOT NULL): Customer-defined alias (e.g., "Mom's Wallet").
  - `status` (`ENUM('ACTIVE', 'INACTIVE')`, NOT NULL, DEFAULT `'ACTIVE'`).
  - `created_at` (`TIMESTAMP`, NOT NULL).
* **Foreign Keys**:
  - `FK_beneficiaries_customers`: `customer_id` REFERENCES `customers(customer_id)` ON DELETE CASCADE.
  - `FK_beneficiaries_wallets`: `target_wallet_id` REFERENCES `wallets(wallet_id)` ON DELETE RESTRICT.

---

### 3.7 `notifications`
* **Purpose**: Tracks system-dispatched and in-app communications (SMS, Email, Push) sent to customers.
* **Primary Key**: `notification_id` (`BIGINT UNSIGNED AUTO_INCREMENT`)
* **Important Fields**:
  - `customer_id` (`BIGINT UNSIGNED`, NOT NULL).
  - `channel` (`ENUM('SMS', 'EMAIL', 'IN_APP', 'PUSH')`, NOT NULL).
  - `recipient` (`VARCHAR(120)`, NOT NULL): Destination phone or email address.
  - `title` (`VARCHAR(120)`, NOT NULL).
  - `message` (`TEXT`, NOT NULL).
  - `status` (`ENUM('PENDING', 'SENT', 'FAILED', 'READ')`, NOT NULL, DEFAULT `'PENDING'`).
  - `sent_at` (`TIMESTAMP`, NULLABLE).
  - `created_at` (`TIMESTAMP`, NOT NULL).
* **Foreign Keys**:
  - `FK_notifications_customers`: `customer_id` REFERENCES `customers(customer_id)` ON DELETE CASCADE.

---

### 3.8 `audit_logs`
* **Purpose**: Immutable, compliance-grade trail of critical user actions, authentication events, role elevation, and admin overrides.
* **Primary Key**: `audit_id` (`BIGINT UNSIGNED AUTO_INCREMENT`)
* **Important Fields**:
  - `user_id` (`BIGINT UNSIGNED`, NULLABLE): Actor performing action (NULL for anonymous login attempts).
  - `action` (`VARCHAR(64)`, NOT NULL): Operation token (e.g., `LOGIN_SUCCESS`, `WALLET_STATUS_UPDATED`, `ADMIN_OVERRIDE`).
  - `entity_name` (`VARCHAR(32)`, NOT NULL): Target domain (e.g., `wallets`, `users`, `payments`).
  - `entity_id` (`VARCHAR(64)`, NOT NULL): Primary key identifier of target entity.
  - `ip_address` (`VARCHAR(45)`, NOT NULL): Client IP (IPv4 or IPv6).
  - `user_agent` (`VARCHAR(255)`, NULLABLE).
  - `correlation_id` (`VARCHAR(64)`, NOT NULL): MuleSoft distributed tracing UUID.
  - `details` (`TEXT`, NULLABLE): Structured JSON string of change diffs or request parameters (sanitized of sensitive tokens).
  - `status` (`ENUM('SUCCESS', 'FAILURE')`, NOT NULL).
  - `created_at` (`TIMESTAMP`, NOT NULL, DEFAULT CURRENT_TIMESTAMP).
* **Foreign Keys**:
  - `FK_audit_users`: `user_id` REFERENCES `users(user_id)` ON DELETE SET NULL.

---

### 3.9 `fraud_alerts`
* **Purpose**: Records transactions flagged or rejected by the rule-based fraud detection engine for administrative scrutiny.
* **Primary Key**: `alert_id` (`BIGINT UNSIGNED AUTO_INCREMENT`)
* **Important Fields**:
  - `transaction_id` (`BIGINT UNSIGNED`, NOT NULL): Associated transaction ledger reference.
  - `rule_code` (`VARCHAR(32)`, NOT NULL): Identifier of triggered rule (e.g., `RULE_HIGH_AMOUNT`, `RULE_VELOCITY_SPIKE`, `RULE_WALLET_BLOCKED`).
  - `risk_level` (`ENUM('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')`, NOT NULL).
  - `score` (`DECIMAL(5, 2)`, NOT NULL): Normalized risk score (0.00 to 100.00).
  - `decision` (`ENUM('NORMAL', 'SUSPICIOUS', 'REJECTED')`, NOT NULL).
  - `reason` (`VARCHAR(255)`, NOT NULL): Human-readable risk description.
  - `review_status` (`ENUM('FLAGGED', 'UNDER_REVIEW', 'CLEARED', 'CONFIRMED_FRAUD')`, NOT NULL, DEFAULT `'FLAGGED'`).
  - `reviewed_by` (`BIGINT UNSIGNED`, NULLABLE): Admin `user_id` who resolved the alert.
  - `reviewed_at` (`TIMESTAMP`, NULLABLE).
  - `reviewer_notes` (`TEXT`, NULLABLE).
  - `created_at` (`TIMESTAMP`, NOT NULL, DEFAULT CURRENT_TIMESTAMP).
* **Foreign Keys**:
  - `FK_fraud_transactions`: `transaction_id` REFERENCES `transactions(transaction_id)` ON DELETE RESTRICT.
  - `FK_fraud_admin`: `reviewed_by` REFERENCES `users(user_id)` ON DELETE SET NULL.

---

## 4. Indexing & Query Optimization Strategy

To support high-throughput operations and fast query filtering, the following primary, unique, and secondary indexes are specified for implementation in Phase 2:

| Table | Index Name | Index Type | Target Columns | Rationale |
| :--- | :--- | :--- | :--- | :--- |
| `users` | `idx_users_email` | UNIQUE | `email` | Rapid credential lookup during login |
| `users` | `idx_users_username` | UNIQUE | `username` | Registration uniqueness check |
| `customers` | `idx_customers_phone` | UNIQUE | `phone` | Identity lookup and duplicate prevention |
| `wallets` | `idx_wallets_number` | UNIQUE | `wallet_number` | External identifier resolution |
| `wallets` | `idx_wallets_cust_curr` | COMPOSITE | `customer_id`, `currency` | Fast balance retrieval per customer |
| `transactions` | `idx_txn_ref` | UNIQUE | `txn_ref` | Transaction receipt and status lookup |
| `transactions` | `idx_txn_wallet_date` | COMPOSITE | `wallet_id`, `created_at` | Efficient chronological statement generation |
| `transactions` | `idx_txn_status` | INDEX | `status` | Admin monitoring and batch reconciliation |
| `payments` | `idx_pay_ref` | UNIQUE | `payment_ref` | Payment status polling |
| `payments` | `idx_pay_order_merchant`| COMPOSITE | `merchant_id`, `order_id`| Idempotent checkout verification |
| `notifications`| `idx_notif_cust_status` | COMPOSITE | `customer_id`, `status` | Retrieval of unread in-app alerts |
| `fraud_alerts` | `idx_fraud_status_date` | COMPOSITE | `review_status`, `created_at`| Admin fraud queue triaging |
| `audit_logs` | `idx_audit_corr_id` | INDEX | `correlation_id` | End-to-end distributed trace debugging |

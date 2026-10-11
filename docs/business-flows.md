# PayFlow – FinTech Payment & Transaction Management API
## Phase 1: Core Business Workflows & Transaction Lifecycle Specification

---

## 1. Overview

This document details the end-to-end transactional workflows executed within the **PayFlow** platform. Every workflow defines the actor, sequential processing stages, data validation criteria, database transaction boundaries, fraud mitigation checkpoints, external integration interactions, and error handling branches.

---

## 2. End-to-End Business Workflows

### 2.1 Customer Registration Flow

The registration flow establishes a new authenticated identity and associated customer financial profile.

```mermaid
sequenceDiagram
    autonumber
    actor Client as Customer / Client
    participant API as MuleSoft API (APIkit)
    participant Auth as Auth & Validation Flow
    participant DB as MySQL Database

    Client->>API: POST /auth/register (username, email, password, firstName, lastName, phone)
    API->>Auth: Validate schema & sanitize inputs
    alt Validation Failure (Invalid email format, weak password, missing fields)
        Auth-->>Client: 422 Unprocessable Entity (VALIDATION_ERROR)
    end
    Auth->>DB: Query users table for existing email / username
    alt Duplicate Identity Found
        DB-->>Auth: Conflict detected
        Auth-->>Client: 409 Conflict (USER_ALREADY_EXISTS)
    end
    Auth->>Auth: Hash password via BCrypt (Cost Factor 12)
    Auth->>DB: BEGIN TRANSACTION
    Auth->>DB: INSERT INTO users (username, email, password_hash, role='CUSTOMER', status='ACTIVE')
    Auth->>DB: INSERT INTO customers (user_id, first_name, last_name, phone, kyc_status='PENDING')
    Auth->>DB: COMMIT TRANSACTION
    Auth->>DB: INSERT INTO audit_logs (event='USER_REGISTERED', status='SUCCESS')
    Auth-->>Client: 201 Created (userId, customerId, status="ACTIVE", timestamp)
```

#### Detailed Processing Steps:
1. **Request Intake**: APIkit router receives `POST /auth/register` and asserts RAML constraints (valid email syntax, password policy: $\ge 8$ chars, uppercase, lowercase, number, special char).
2. **Duplicate Identity Check**: Queries `users` for `username` or `email` collision. Returns `409 Conflict` if existing.
3. **Cryptographic Hashing**: Hashes password using BCrypt with salt generation.
4. **Atomic Provisioning**: Opens a database transaction to insert into `users`, retrieve generated `user_id`, and immediately insert the linked `customers` entity with `kyc_status = 'PENDING'`.
5. **Audit Logging**: Emits an audit event record to `audit_logs`.
6. **Response Generation**: Returns `201 Created` with sanitized user metadata (excluding password hash).

---

### 2.2 Customer Login & Token Issuance Flow

Authenticates customer credentials and issues short-lived JWT access tokens and refresh tokens.

```mermaid
sequenceDiagram
    autonumber
    actor Client as Customer / Client
    participant API as MuleSoft API (APIkit)
    participant Auth as Auth Flow
    participant DB as MySQL Database

    Client->>API: POST /auth/login (username/email, password)
    API->>Auth: Extract credentials
    Auth->>DB: SELECT user_id, password_hash, role, status FROM users WHERE email = :identifier OR username = :identifier
    alt User Not Found or Status != 'ACTIVE'
        Auth-->>Client: 401 Unauthorized (INVALID_CREDENTIALS / ACCOUNT_LOCKED)
    end
    Auth->>Auth: Verify password against BCrypt hash
    alt Password Mismatch
        Auth->>DB: INSERT INTO audit_logs (event='LOGIN_FAILED', status='FAILURE')
        Auth-->>Client: 401 Unauthorized (INVALID_CREDENTIALS)
    end
    Auth->>DB: SELECT customer_id FROM customers WHERE user_id = :userId
    Auth->>Auth: Mint JWT (Claims: sub, userId, customerId, role, exp, iss)
    Auth->>Auth: Generate Refresh Token (UUID / cryptographically secure token)
    Auth->>DB: INSERT INTO audit_logs (event='LOGIN_SUCCESS', status='SUCCESS')
    Auth-->>Client: 200 OK (token, refreshToken, expiresIn=3600, tokenType="Bearer")
```

---

### 2.3 Wallet Deposit Flow

Enables an authenticated customer to fund their digital wallet from an external bank account or payment instrument.

```mermaid
sequenceDiagram
    autonumber
    actor Client as Customer / Client
    participant API as MuleSoft API Layer
    participant WalletFlow as Wallet Deposit Flow
    participant DB as MySQL Database
    participant Notif as Async Notification Flow

    Client->>API: POST /wallets/{walletId}/deposit (amount, currency, paymentMethod, reference)
    API->>WalletFlow: Validate JWT (Role=CUSTOMER, owns walletId)
    WalletFlow->>DB: BEGIN TRANSACTION
    WalletFlow->>DB: SELECT * FROM wallets WHERE wallet_id = :walletId FOR UPDATE
    alt Wallet Not Found
        WalletFlow-->>Client: 404 Not Found (WALLET_NOT_FOUND)
    else Wallet Status != 'ACTIVE' (e.g. BLOCKED, FROZEN)
        WalletFlow-->>Client: 403 Forbidden (WALLET_SUSPENDED)
    else Invalid Amount (amount <= 0)
        WalletFlow-->>Client: 400 Bad Request (INVALID_AMOUNT)
    end
    WalletFlow->>DB: INSERT INTO transactions (txn_ref, wallet_id, type='DEPOSIT', amount, status='PROCESSING')
    WalletFlow->>DB: UPDATE wallets SET balance = balance + :amount, updated_at = NOW() WHERE wallet_id = :walletId
    WalletFlow->>DB: UPDATE transactions SET status = 'SUCCESS', updated_at = NOW() WHERE txn_ref = :txnRef
    WalletFlow->>DB: COMMIT TRANSACTION
    WalletFlow--)Notif: Dispatch event (event='WALLET_DEPOSIT', amount, newBalance)
    WalletFlow-->>Client: 200 OK (transactionId, walletId, previousBalance, newBalance, status="SUCCESS")
```

---

### 2.4 Wallet Withdrawal Flow

Enables an authenticated customer to withdraw available funds from their wallet to a verified external bank destination.

```mermaid
sequenceDiagram
    autonumber
    actor Client as Customer / Client
    participant API as MuleSoft API Layer
    participant WalletFlow as Wallet Withdrawal Flow
    participant DB as MySQL Database
    participant Notif as Async Notification Flow

    Client->>API: POST /wallets/{walletId}/withdraw (amount, destinationBankDetails, reference)
    API->>WalletFlow: Verify JWT & ownership of walletId
    WalletFlow->>DB: BEGIN TRANSACTION
    WalletFlow->>DB: SELECT * FROM wallets WHERE wallet_id = :walletId FOR UPDATE
    alt Wallet Status != 'ACTIVE'
        WalletFlow-->>Client: 403 Forbidden (WALLET_SUSPENDED)
    else Balance < Requested Amount
        WalletFlow->>DB: INSERT INTO transactions (type='WITHDRAWAL', amount, status='FAILED', reason='INSUFFICIENT_BALANCE')
        WalletFlow->>DB: COMMIT TRANSACTION
        WalletFlow-->>Client: 400 Bad Request (INSUFFICIENT_BALANCE)
    end
    WalletFlow->>DB: INSERT INTO transactions (txn_ref, wallet_id, type='WITHDRAWAL', amount, status='PROCESSING')
    WalletFlow->>DB: UPDATE wallets SET balance = balance - :amount WHERE wallet_id = :walletId
    WalletFlow->>DB: UPDATE transactions SET status = 'SUCCESS' WHERE txn_ref = :txnRef
    WalletFlow->>DB: COMMIT TRANSACTION
    WalletFlow--)Notif: Dispatch withdrawal alert (SMS/Email)
    WalletFlow-->>Client: 200 OK (transactionId, amount, remainingBalance, status="SUCCESS")
```

---

### 2.5 Peer-to-Peer (P2P) Wallet Transfer Flow

Transfers money between two customer wallets. Enforces fraud checks, deterministic lock ordering, atomic debit/credit operations, and ledger generation.

```mermaid
sequenceDiagram
    autonumber
    actor Sender as Sender Client
    participant API as MuleSoft API Layer
    participant XferFlow as Transfer Orchestration Flow
    participant Fraud as Fraud Rule Engine
    participant DB as MySQL Database
    participant Notif as Notification Service

    Sender->>API: POST /transfers (senderWalletId, receiverWalletId, amount, currency, note)
    API->>XferFlow: Authorize Sender (JWT.customerId owns senderWalletId)
    alt Sender and Receiver are identical
        XferFlow-->>Sender: 400 Bad Request (SELF_TRANSFER_PROHIBITED)
    end

    XferFlow->>Fraud: Evaluate Fraud Rules (amount, velocity, wallet status)
    alt Fraud Check: REJECTED (e.g. Wallet Blocked)
        XferFlow-->>Sender: 403 Forbidden (FRAUD_REJECTED / ACCOUNT_BLOCKED)
    else Fraud Check: SUSPICIOUS (Amount > 100,000 or > 5 txns/min)
        XferFlow->>DB: INSERT INTO fraud_alerts (txn_ref, rule_triggered, severity='HIGH', status='FLAGGED')
    end

    XferFlow->>DB: BEGIN TRANSACTION
    Note over XferFlow,DB: Acquire locks in deterministic ascending ID order to prevent deadlock
    XferFlow->>DB: SELECT * FROM wallets WHERE wallet_id IN (:w1, :w2) ORDER BY wallet_id FOR UPDATE
    
    alt Receiver Wallet Not Found or Receiver Not Active
        XferFlow->>DB: ROLLBACK
        XferFlow-->>Sender: 404 Not Found (RECEIVER_WALLET_INVALID)
    else Sender Balance < Amount
        XferFlow->>DB: ROLLBACK
        XferFlow-->>Sender: 400 Bad Request (INSUFFICIENT_BALANCE)
    end

    XferFlow->>DB: INSERT INTO transactions (txn_ref, wallet_id, type='TRANSFER_DEBIT', amount, status='PROCESSING')
    XferFlow->>DB: INSERT INTO transactions (txn_ref, wallet_id, type='TRANSFER_CREDIT', amount, status='PROCESSING')
    XferFlow->>DB: UPDATE wallets SET balance = balance - :amount WHERE wallet_id = :senderWalletId
    XferFlow->>DB: UPDATE wallets SET balance = balance + :amount WHERE wallet_id = :receiverWalletId
    XferFlow->>DB: UPDATE transactions SET status = 'SUCCESS' WHERE txn_ref IN (:senderRef, :receiverRef)
    XferFlow->>DB: COMMIT TRANSACTION

    par Notify Sender
        XferFlow--)Notif: Send Debit Notification (SMS/Email)
    and Notify Receiver
        XferFlow--)Notif: Send Credit Notification (SMS/Email)
    end

    XferFlow-->>Sender: 200 OK (transferId, senderBalance, amount, status="SUCCESS")
```

---

### 2.6 Merchant Payment Flow

Facilitates e-commerce and merchant payments by integrating with an external Payment Gateway service.

```mermaid
sequenceDiagram
    autonumber
    actor Customer as Customer Client
    participant API as MuleSoft API Layer
    participant PayFlow as Payment Process Flow
    participant Fraud as Fraud Detection Engine
    participant Gateway as Mock Payment Service
    participant DB as MySQL Database
    participant Notif as Async Notification Flow

    Customer->>API: POST /payments (walletId, merchantId, amount, paymentMethod, orderId)
    API->>PayFlow: Authenticate & Authorize Request
    PayFlow->>Fraud: Pre-Transaction Fraud Evaluation
    alt Fraud Engine Rejects
        PayFlow-->>Customer: 403 Forbidden (PAYMENT_BLOCKED_BY_RISK)
    end

    PayFlow->>DB: BEGIN TRANSACTION
    PayFlow->>DB: INSERT INTO payments (order_id, merchant_id, amount, status='PENDING')
    PayFlow->>DB: INSERT INTO transactions (type='PAYMENT', amount, status='PROCESSING')
    PayFlow->>DB: COMMIT TRANSACTION

    PayFlow->>Gateway: POST /v1/mock-gateway/charge (amount, orderId, method, merchantId)
    alt Gateway Approves Payment
        Gateway-->>PayFlow: 200 OK (gatewayTxnId="GW-9948", status="CAPTURED")
        PayFlow->>DB: UPDATE payments SET gateway_ref = "GW-9948", status = 'SUCCESS'
        PayFlow->>DB: UPDATE transactions SET status = 'SUCCESS'
        PayFlow--)Notif: Dispatch Payment Receipt
        PayFlow-->>Customer: 200 OK (paymentId, status="SUCCESS", gatewayRef="GW-9948")
    else Gateway Declines / Insufficient Merchant Funds
        Gateway-->>PayFlow: 400 Bad Request (status="DECLINED", code="CARD_DECLINED")
        PayFlow->>DB: UPDATE payments SET status = 'FAILED', failure_reason = 'CARD_DECLINED'
        PayFlow->>DB: UPDATE transactions SET status = 'FAILED'
        PayFlow-->>Customer: 400 Bad Request (errorCode="PAYMENT_DECLINED", message="Gateway declined payment")
    else Gateway Timeout / 503
        PayFlow->>DB: UPDATE payments SET status = 'PENDING_RECONCILIATION'
        PayFlow-->>Customer: 503 Service Unavailable (errorCode="GATEWAY_TIMEOUT")
    end
```

---

### 2.7 Refund Processing Flow

Orchestrates full or partial refunds for previous successful payments upon request by a customer or admin.

```mermaid
sequenceDiagram
    autonumber
    actor Actor as Customer / Administrator
    participant API as MuleSoft API Layer
    participant RefundFlow as Refund Orchestration Flow
    participant DB as MySQL Database
    participant Gateway as Mock Payment Service
    participant Notif as Async Notification Flow

    Actor->>API: POST /payments/{paymentId}/refund (amount, reason)
    API->>RefundFlow: Validate Authorization (Admin or Original Payer)
    RefundFlow->>DB: SELECT * FROM payments WHERE payment_id = :paymentId
    alt Payment Not Found
        RefundFlow-->>Actor: 404 Not Found (PAYMENT_NOT_FOUND)
    else Payment Status != 'SUCCESS'
        RefundFlow-->>Actor: 400 Bad Request (PAYMENT_NOT_REFUNDABLE)
    else Requested Refund Amount > Original Payment Amount
        RefundFlow-->>Actor: 422 Unprocessable Entity (EXCEEDS_ORIGINAL_AMOUNT)
    end

    RefundFlow->>Gateway: POST /v1/mock-gateway/refund (gatewayRef, amount, reason)
    alt Gateway Confirms Refund
        Gateway-->>RefundFlow: 200 OK (gatewayRefundId="RF-1122", status="REFUNDED")
        RefundFlow->>DB: BEGIN TRANSACTION
        RefundFlow->>DB: UPDATE payments SET status = 'REFUNDED', refunded_amount = :amount
        RefundFlow->>DB: INSERT INTO transactions (type='REFUND', amount, status='SUCCESS', parent_txn_id=...)
        RefundFlow->>DB: UPDATE wallets SET balance = balance + :amount WHERE wallet_id = :customerWalletId
        RefundFlow->>DB: COMMIT TRANSACTION
        RefundFlow--)Notif: Send Refund Credit Confirmation
        RefundFlow-->>Actor: 200 OK (refundId="RF-1122", status="REFUNDED", refundedAmount=:amount)
    else Gateway Rejects Refund
        Gateway-->>RefundFlow: 400 Bad Request (reason="EXPIRED_REFUND_WINDOW")
        RefundFlow-->>Actor: 400 Bad Request (errorCode="REFUND_FAILED", message="Gateway rejected refund")
    end
```

---

## 3. Transaction State Machine & Lifecycle

Every financial movement within PayFlow follows a strictly defined, finite state machine (FSM).

```mermaid
stateDiagram-v2
    [*] --> PENDING : Client submits transaction
    
    PENDING --> PROCESSING : Pre-validation & Fraud check passed
    PENDING --> CANCELLED : Request aborted / Pre-check failed
    
    PROCESSING --> SUCCESS : Balance mutated & Gateway approved
    PROCESSING --> FAILED : Balance insufficient / Gateway declined / DB Error
    
    SUCCESS --> REFUNDED : Eligible refund processed
    
    FAILED --> [*]
    CANCELLED --> [*]
    REFUNDED --> [*]
    SUCCESS --> [*]
```

### 3.1 State Transition Matrix

| Current State | Target State | Triggering Operation / Condition | Permitted Actors | Ledger Mutation |
| :--- | :--- | :--- | :--- | :--- |
| *(None)* | **`PENDING`** | Request received and inserted into ledger before balance locking or gateway invocation. | System | Initial record created |
| **`PENDING`** | **`PROCESSING`** | Wallet row lock acquired; fraud rule checks evaluated as `NORMAL` or `SUSPICIOUS`. | System | Status updated |
| **`PENDING`** | **`CANCELLED`** | Client cancels prior to processing or fraud rule results in hard abort. | System / User | Marked CANCELLED |
| **`PROCESSING`**| **`SUCCESS`** | All ledger updates committed and external gateway authorizations completed. | System | Balances updated |
| **`PROCESSING`**| **`FAILED`** | Insufficient balance, database constraint violation, gateway decline, or timeout. | System | Balances preserved |
| **`SUCCESS`** | **`REFUNDED`** | Refund operation initiated, validated, and approved by gateway. | Customer / Admin | Funds re-credited |

---

## 4. Concurrency Control & Double-Spend Prevention

### 4.1 Race Condition Scenarios in Digital Wallets
In high-frequency digital payments, two identical transfer or withdrawal requests can arrive simultaneously ($t_0$ and $t_0 + 5\text{ ms}$). Without strict concurrency management:
1. Thread A reads Balance = ₹1,000.
2. Thread B reads Balance = ₹1,000.
3. Thread A checks if ₹1,000 $\ge$ ₹800 (True), debits ₹800, sets Balance = ₹200.
4. Thread B checks if ₹1,000 $\ge$ ₹800 (True), debits ₹800, overwrites Balance = ₹200.
5. **Result**: ₹1,600 has been transferred out of a ₹1,000 wallet (financial deficit).

### 4.2 Concurrency Mitigation Strategy
PayFlow implements a multi-tier defense:
1. **Idempotency Header (`Idempotency-Key`)**:
   - Clients supply a unique UUID in the HTTP header for all mutate operations.
   - MuleSoft caches the key in an Object Store / database table. If duplicate keys arrive within 120 seconds, the cached response is returned without re-executing business flows.
2. **Pessimistic Row-Level Locking**:
   - Executed inside an explicit ACID transaction:
     ```sql
     SELECT balance, status FROM wallets WHERE wallet_id = :id FOR UPDATE;
     ```
   - Holds exclusive lock on the row until `COMMIT` or `ROLLBACK`.
3. **Deadlock Prevention in Multi-Party Transfers**:
   - When transferring between Wallet $A$ and Wallet $B$, locks are always acquired in strictly ascending order:
     $$\min(A, B) \implies \max(A, B)$$
   - This eliminates circular wait conditions across distributed worker threads.

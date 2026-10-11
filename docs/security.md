# PayFlow – FinTech Payment & Transaction Management API
## Phase 1: Security Architecture, Threat Mitigation & Fraud Detection Specification

---

## 1. Security Architecture & Threat Model

The **PayFlow** platform operates under a **Zero-Trust Security Architecture**. All API requests traversing the external boundary are treated as untrusted and must be authenticated, authorized, validated, and logged before any ledger manipulation is permitted.

### Threat Matrix & Mitigation Controls

| Threat Category | Potential Attack Vector | PayFlow Mitigation Control |
| :--- | :--- | :--- |
| **Broken Object Level Authorization (BOLA)** | Customer A attempts to view or debit Customer B's wallet by altering URI path parameters (`/wallets/202`). | Token claims extraction binds authenticated `customerId` directly to query filters; ownership is checked before database operations. |
| **Credential Stuffing & Brute Force** | Automated dictionary attacks against `/auth/login`. | Account lockout counters (`failed_login_attempts`), BCrypt salted hashes, rate-limiting on auth endpoints. |
| **SQL Injection (SQLi)** | Malicious SQL syntax in search filters or payload fields. | 100% Parameterized queries across all MuleSoft Database Connector operations; zero string concatenation. |
| **Data Leakage & Sensitive Info Exposure** | Full card PAN, CVV, or JWT tokens printed in application logs or stack traces. | Explicit data masking interceptor and DataWeave sanitization; PCI-DSS compliance policies. |
| **Man-In-The-Middle (MITM)** | Eavesdropping on transactional traffic over unencrypted networks. | Enforced TLS 1.3 encryption for all inbound and outbound HTTP connections. |
| **Replay & Double-Spending Attacks** | Rapidly re-transmitting transfer requests to exploit race conditions. | Mandatory `Idempotency-Key` headers paired with row-level pessimistic locking (`SELECT ... FOR UPDATE`). |
| **Smurfing & High-Velocity Fraud** | Splitting large sums into multiple rapid transfers to evade detection. | Rule-based velocity checks (> 5 transactions / min) and threshold monitoring (> ₹100,000). |

---

## 2. Authentication Framework (JWT & Credentials)

### 2.1 Cryptographic Password Protection
- **Algorithm**: BCrypt password hashing with cryptographically secure random salts.
- **Work Factor**: Minimum cost factor of 12 (approx. 250–300 ms computation time to thwart GPU-based brute-force attacks).
- **Prohibition**: Plain-text passwords must never be stored in persistent storage or written to debug logs.

### 2.2 JSON Web Token (JWT) Lifecycle & Format
PayFlow utilizes signed JSON Web Tokens for stateless identity propagation across MuleSoft flows.

#### JWT Header
```json
{
  "alg": "HS256",
  "typ": "JWT"
}
```
*(Production deployment supports RS256 asymmetric public/private key verification via Anypoint API Manager JWT Validation Policy).*

#### JWT Payload Claims Specification
```json
{
  "iss": "https://api.payflow.fintech.com",
  "sub": "user_1001",
  "userId": 1001,
  "customerId": 501,
  "role": "CUSTOMER",
  "email": "sasidhar@example.com",
  "iat": 1791279000,
  "exp": 1791282600,
  "jti": "d3b07384-d113-4f9e-99e5-946e3d22bcf2"
}
```

* **Token Lifespans**:
  - **Access Token**: Short-lived, valid for 60 minutes (`exp = iat + 3600`).
  - **Refresh Token**: High-entropy cryptographically generated random UUID (or secure opaque token), stored in database or Redis/Object Store, valid for 7 days.
* **Token Rotation**: Each call to `/auth/refresh-token` invalidates the prior refresh token and issues a fresh token pair.

---

## 3. Role-Based Access Control (RBAC)

The system establishes three distinct functional roles:

### 3.1 Role Hierarchy & Scope

```mermaid
graph TD
    subgraph Roles ["Security Roles"]
        Admin["ADMIN<br/>(Full Platform Oversight)"]
        Support["SUPPORT_AGENT<br/>(Read-Only Assistance)"]
        Customer["CUSTOMER<br/>(Tenant Self-Service)"]
    end

    subgraph Scope ["Resource Access Boundary"]
        AdminScope["Global Entities<br/>- All Customers<br/>- All Wallets<br/>- Freeze/Unblock<br/>- Fraud Clearance"]
        SupportScope["Operational Audit<br/>- Search Customers<br/>- View Txn Receipts<br/>- View Fraud Flags<br/>- No Financial Execution"]
        CustomerScope["Self-Service Tenant<br/>- Own Profile<br/>- Own Wallets<br/>- Deposit/Withdraw<br/>- Transfer/Pay"]
    end

    Admin --> AdminScope
    Support --> SupportScope
    Customer --> CustomerScope
```

### 3.2 Authorization Enforcement in MuleSoft
Authorization is enforced via a two-layer validation strategy:
1. **API Gateway / Filter Layer**: Intercepts the request immediately following the APIkit router to assert role privileges against the route definition.
2. **Resource Ownership Assertion (DataWeave / Sub-flow)**: For `CUSTOMER` role, verify that URI path variables match token claims:
   ```dataweave
   // DataWeave Ownership Guard
   %dw 2.0
   output application/json
   var tokenCustomerId = vars.currentUser.customerId
   var requestedCustomerId = attributes.uriParams.customerId
   ---
   if (vars.currentUser.role == "CUSTOMER" and tokenCustomerId != requestedCustomerId)
       fail("ACCESS_DENIED: Tenant cannot access external customer resource")
   else
       true
   ```

---

## 4. Secure Configuration Management

- **Mule Secure Configuration Properties**: All environment secrets (database passwords, JWT signature keys, external API tokens) are encrypted using AES-256 (CBC or GCM mode) within YAML property files:
  ```yaml
  db:
    host: "fintech-mysql.internal"
    port: "3306"
    user: "payflow_app"
    password: "![aZk7qL2vXm3B8u91C=="] # Encrypted using Mule Encryption Tool
  jwt:
    secret: "![pQr4901XyZwKa7LmNo=="]
  ```
- **Runtime Key Decryption**: The master encryption key is passed at runtime via secure environment parameters (`-M-Dmule.encryption.key=${ENV_KEY}`) and never committed to version control.

---

## 5. Input Validation & SQL Injection Prevention

- **Contract-First RAML Validation**: APIkit actively inspects all request payloads against RAML 1.0 schemas. Payload structure, required fields, regular expressions, and minimum/maximum ranges are enforced prior to entering business logic.
- **Parameterized SQL Enforcement**: MuleSoft Database Connector queries strictly employ named parameter placeholders:
  ```xml
  <!-- Secure Parameterized Database Operation -->
  <db:select config-ref="MySQL_Config">
      <db:sql>
          <![CDATA[
              SELECT wallet_id, balance, status 
              FROM wallets 
              WHERE customer_id = :custId AND currency = :curr
          ]]>
      </db:sql>
      <db:input-parameters>
          #[{
              custId: vars.currentUser.customerId,
              curr: payload.currency default 'INR'
          }]
      </db:input-parameters>
  </db:select>
  ```

---

## 6. Prohibited Storage & Data Masking Standards

In compliance with financial security standards and PCI-DSS best practices, PayFlow enforces strict restrictions:

### 6.1 Strictly Prohibited Data
The following data elements **MUST NEVER** be stored in the database, cached in Object Stores, or output to application logs:
1. **Plain-Text Passwords**
2. **Complete Raw JWT Tokens** (in application log files)
3. **Card Verification Value (CVV / CVC)**
4. **Full Primary Account Numbers (16-digit Card PAN)**
5. **Private Cryptographic Keys / API Gateway Secrets**

### 6.2 Data Masking Rules
When logging or returning financial data, sensitive identifiers must be sanitized:
- **Card Numbers**: Mask all but last 4 digits (e.g., `************4111`).
- **Bank Account Numbers**: Mask leading digits (e.g., `******321012`).
- **Phone Numbers**: Display partial numbers (e.g., `+91 ***** 43210`).
- **Email Addresses**: Partial user masking (e.g., `s***r@example.com`).

---

## 7. Fraud Detection Requirements & Rule-Based Engine

PayFlow implements an automated rule-based fraud detection engine designed to inspect transactions in real time prior to balance commitment.

```mermaid
flowchart TD
    StartTxn([Inbound Financial Transaction]) --> CheckStatus{Rule 3:<br/>Wallet Status == BLOCKED?}
    
    CheckStatus -- YES --> RejectFraud[Result: REJECTED<br/>Abort immediately with 403]
    CheckStatus -- NO --> CheckAmount{Rule 1:<br/>Amount > ₹100,000?}
    
    CheckAmount -- YES --> FlagAmount[Risk Flag: HIGH_AMOUNT<br/>Assign Score +40]
    CheckAmount -- NO --> CheckVelocity{Rule 2:<br/>Txns in last 60s > 5?}
    
    FlagAmount --> CheckVelocity
    
    CheckVelocity -- YES --> FlagVelocity[Risk Flag: VELOCITY_SPIKE<br/>Assign Score +35]
    CheckVelocity -- NO --> CheckFails{Rule 4:<br/>Multiple Failed Txns?}
    
    FlagVelocity --> CheckFails
    
    CheckFails -- YES --> FlagFails[Risk Flag: FAILED_ATTEMPTS<br/>Assign Score +25]
    CheckFails -- NO --> CheckPattern{Rule 5:<br/>Suspicious Pattern?}
    
    FlagFails --> CheckPattern
    
    CheckPattern -- YES --> FlagPattern[Risk Flag: PATTERN_ANOMALY<br/>Assign Score +20]
    CheckPattern -- NO --> ComputeDecision{Compute Cumulative<br/>Risk Score}
    
    FlagPattern --> ComputeDecision
    
    ComputeDecision -->|Score == 0| OutcomeNormal[Result: NORMAL<br/>Proceed to settlement]
    ComputeDecision -->|Score > 0 and Score < 70| OutcomeSuspicious[Result: SUSPICIOUS<br/>Record in fraud_alerts<br/>Proceed with flag]
    ComputeDecision -->|Score >= 70| OutcomeQuarantine[Result: REJECTED / QUARANTINE<br/>Record alert & Abort]

    classDef reject fill:#7f1d1d,stroke:#ef4444,stroke-width:2px,color:#fef2f2;
    classDef flag fill:#78350f,stroke:#f59e0b,stroke-width:2px,color:#fffbeb;
    classDef normal fill:#064e3b,stroke:#10b981,stroke-width:2px,color:#ecfdf5;

    class RejectFraud,OutcomeQuarantine reject;
    class FlagAmount,FlagVelocity,FlagFails,FlagPattern,OutcomeSuspicious flag;
    class OutcomeNormal normal;
```

### 7.1 Defined Fraud Rules

1. **Rule 1: Single Transaction Amount Threshold**
   - **Condition**: $\text{Transaction Amount} > ₹100,000$ (One Lakh INR).
   - **Action**: `FLAG` as `SUSPICIOUS`.
   - **Risk Score Impact**: +40 points.
   - **System Behavior**: Transaction is permitted to proceed, but an entry is logged in `fraud_alerts` for mandatory compliance review.

2. **Rule 2: High Velocity Burst Detection**
   - **Condition**: Customer executes $> 5$ transactions within a rolling 60-second window.
   - **Action**: `FLAG` as `SUSPICIOUS`.
   - **Risk Score Impact**: +35 points.
   - **System Behavior**: Logged in `fraud_alerts`. High aggregate score triggers quarantine.

3. **Rule 3: Blocked Wallet Execution**
   - **Condition**: Sender or receiver wallet has status `'BLOCKED'` or `'FROZEN'`.
   - **Action**: `REJECT` immediately.
   - **Risk Score Impact**: 100 points (Immediate Terminal Rejection).
   - **System Behavior**: Transaction aborted with `403 Forbidden` (`WALLET_BLOCKED`). Recorded in `fraud_alerts` as confirmed unauthorized attempt.

4. **Rule 4: Multiple Failed Transaction Spike**
   - **Condition**: $> 3$ consecutive failed transactions within the preceding 15 minutes.
   - **Action**: `FLAG` as `SUSPICIOUS`.
   - **Risk Score Impact**: +25 points.

5. **Rule 5: Suspicious Transaction Pattern**
   - **Condition**: Rapid transfer out of total deposited balance immediately after deposit (smurfing pattern).
   - **Action**: `FLAG` as `SUSPICIOUS`.
   - **Risk Score Impact**: +20 points.

### 7.2 Decision Outcomes
- **`NORMAL`** (Score = 0): Transaction processes without alerts.
- **`SUSPICIOUS`** (Score 1–69): Transaction proceeds to execution; an alert record is asynchronously persisted in `fraud_alerts`.
- **`REJECTED`** (Score $\ge 70$ or Rule 3 triggered): Transaction is aborted, database changes rolled back, and an alert marked with `status = 'FLAGGED'` is written to `fraud_alerts`.

---

## 8. Structured Logging & Observability Standard

All log events emitted across MuleSoft application flows must use asynchronous Log4j2 appenders formatting entries as structured JSON.

### 8.1 Mandatory Log Fields

| Field Name | Type | Description | Example |
| :--- | :--- | :--- | :--- |
| `requestId` | String | Unique request trace ID (`X-Correlation-ID`) | `"b3e7f411-d102-4b2a-8991-82ef12480112"` |
| `transactionId` | String | Business financial identifier | `"TXN-20261006-2001"` |
| `customerId` | Long / Null | Identifier of transacting customer | `501` |
| `endpoint` | String | Target URI and method | `"POST /api/v1/transfers"` |
| `timestamp` | String | ISO 8601 UTC timestamp | `"2026-10-06T17:30:00Z"` |
| `processingTime`| Long | Execution duration in milliseconds | `142` |
| `status` | String | Execution outcome code | `"SUCCESS"`, `"FAILED"`, `"REJECTED"` |
| `logLevel` | String | Log4j2 level | `"INFO"`, `"WARN"`, `"ERROR"` |
| `message` | String | Human-readable operational description | `"P2P transfer completed successfully"` |

### 8.2 Sample Structured JSON Log Entry
```json
{
  "timestamp": "2026-10-06T17:30:00.142Z",
  "logLevel": "INFO",
  "requestId": "b3e7f411-d102-4b2a-8991-82ef12480112",
  "transactionId": "TXN-20261006-2001",
  "customerId": 501,
  "endpoint": "POST /api/v1/transfers",
  "processingTime": 142,
  "status": "SUCCESS",
  "message": "Transfer processed between wallet 201 and 202 for amount 1500.00 INR",
  "application": "payflow-api",
  "environment": "cloudhub-dev"
}
```

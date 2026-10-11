# PayFlow – FinTech Payment & Transaction Management API
## Phase 1: High-Level System & Integration Architecture

---

## 1. Architectural Overview & Design Philosophy

The **PayFlow** platform is designed following modern enterprise integration standards and MuleSoft's **API-Led Connectivity** methodology. At its core, MuleSoft serves as the intelligent orchestration, transformation, and security layer, decoupling external consumer interfaces from heterogeneous backend systems, databases, and third-party financial services.

PayFlow avoids monolithic entanglement by separating concerns across well-defined logical tiers:
1. **Interface & Routing Tier**: Strict HTTP protocol handling, URI dispatching, and RAML schema contract validation.
2. **Security & Interception Tier**: Zero-trust authentication, cryptographic JWT claim validation, and role-based access checks.
3. **Business Process & Orchestration Tier**: Composition of financial workflows, atomic multi-step balance mutations, transactional integrity, and rule-based risk evaluation.
4. **System Integration & Persistence Tier**: Encapsulated adapters communicating with the underlying relational database (MySQL) and external third-party services (Payment Gateway, Notification Dispatcher, Fraud Engine).

---

## 2. Logical Architecture Diagram

```mermaid
graph TD
    Client["Client Applications<br/>(Mobile / Web / Merchants)"] -->|"HTTPS / JSON<br/>(X-Correlation-ID, Bearer JWT)"| ApiLayer["MuleSoft API Layer<br/>(HTTP Listener & Security Filter)"]
    
    subgraph MuleRuntime ["MuleSoft Integration Engine (CloudHub 2.0)"]
        ApiLayer --> ApiRouter["APIkit Router<br/>(RAML 1.0 Interface Validation)"]
        
        ApiRouter --> AuthFilter["Authentication & Authorization<br/>(JWT Signature & RBAC Claims)"]
        
        AuthFilter --> BizProc["Business Processing & Orchestration<br/>(DataWeave Transformations & Transaction Handlers)"]
        
        BizProc --> FraudEngine["Internal Rule-Based Fraud Detection<br/>(Velocity, Thresholds, Risk Scoring)"]
    end
    
    BizProc -->|"JDBC / HikariCP<br/>(ACID Transactions, Row Locks)"| MySQL[("MySQL 8.0 Database<br/>(Ledger, Wallets, Audit Logs)")]
    
    BizProc -->|"REST / HTTPS<br/>(Mock Payment Gateway)"| PaymentApi["External Payment API<br/>(Card / UPI / NetBanking Gateway)"]
    
    BizProc -->|"REST / HTTPS<br/>(Mock Notification Dispatcher)"| NotificationApi["External Notification API<br/>(SMS, Email, Webhook Dispatch)"]
    
    FraudEngine -.->|"Future Expansion<br/>(REST / gRPC)"| ExtFraudML["External AI/ML Fraud Service<br/>(Anomalous Pattern Scoring)"]

    classDef primary fill:#1e293b,stroke:#3b82f6,stroke-width:2px,color:#f8fafc;
    classDef runtime fill:#0f172a,stroke:#64748b,stroke-width:1px,color:#f8fafc;
    classDef storage fill:#134e4a,stroke:#14b8a6,stroke-width:2px,color:#f0fdf4;
    classDef external fill:#701a75,stroke:#d946ef,stroke-width:2px,color:#fdf4ff;

    class Client,ApiLayer,ApiRouter,AuthFilter,BizProc,FraudEngine primary;
    class MySQL storage;
    class PaymentApi,NotificationApi,ExtFraudML external;
```

---

## 3. Component Responsibilities & Boundary Definitions

### 3.1 Client Tier
* **Actors**: Mobile banking applications, single-page web applications (SPA), e-commerce merchant platforms, and internal administration dashboards.
* **Responsibilities**:
  - Initiates HTTPS requests targeting PayFlow endpoints.
  - Supplies authentication tokens (`Authorization: Bearer <jwt>`).
  - Passes distributed tracing headers (`X-Correlation-ID`) and idempotency tokens (`Idempotency-Key`).
  - Handles client-side presentation, local token caching, and error display.

### 3.2 MuleSoft API Layer (HTTP Listener & Gateway)
* **Responsibilities**:
  - Exposes TLS 1.3 / HTTPS endpoints to clients on standard secure ports (8081/8082 internally, 443 externally).
  - Enforces transport security and CORS policies.
  - Extracts or generates correlation IDs (`uuid()`) and binds them to the Mule event context (`correlationId`).
  - Initiates structured JSON request entry logs.

### 3.3 APIkit Router
* **Responsibilities**:
  - Binds the physical HTTP listener to the RAML 1.0 API contract.
  - Validates request headers, query parameters, URI path variables, and JSON request bodies against declared schemas.
  - Rejects malformed payloads with structured HTTP `400 Bad Request` or `422 Unprocessable Entity` responses before hitting backend flows.
  - Dispatches validated events to corresponding flow implementations.

### 3.4 Authentication & Authorization Module
* **Responsibilities**:
  - Intercepts requests destined for protected endpoints.
  - Verifies JWT digital signatures using secret/public keys.
  - Asserts token validity (`exp`, `nbf`, `iss`).
  - Extracts user claims (`userId`, `customerId`, `role`) into Mule event variables (`vars.currentUser`).
  - Executes Role-Based Access Control (RBAC) assertions against the permission matrix, rejecting unauthorized actions with HTTP `401 Unauthorized` or `403 Forbidden`.

### 3.5 Business Processing & Orchestration Tier
* **Responsibilities**:
  - Houses core FinTech domain flows: Customer management, Wallet balance mutations, P2P transfers, Merchant payments, and Refund reconciliations.
  - Orchestrates multi-system interactions (e.g., verifying wallet balance in MySQL $\rightarrow$ evaluating fraud rules $\rightarrow$ debited ledger write $\rightarrow$ external gateway call $\rightarrow$ asynchronous notification dispatch).
  - Governs transaction boundaries: Initiates database transactions, issues row-level locks (`SELECT ... FOR UPDATE`), and executes rollback actions upon failure.
  - Performs complex data mapping and business assertions using DataWeave 2.0.

### 3.6 MySQL Database Layer
* **Responsibilities**:
  - Acts as the primary system of record (SoR) and persistent double-entry financial ledger.
  - Enforces ACID transactional guarantees via MySQL InnoDB storage engine.
  - Maintains referential integrity through foreign key constraints.
  - Houses entities: `users`, `customers`, `wallets`, `transactions`, `payments`, `beneficiaries`, `notifications`, `audit_logs`, and `fraud_alerts`.

### 3.7 Payment API (External Mock Integration)
* **Responsibilities**:
  - Simulates a tier-1 payment processor/acquirer (e.g., Razorpay, Stripe, or NPCI UPI gateway).
  - Accepts payment authorization and capture requests for external funding and merchant transactions.
  - Returns simulated gateway reference IDs, authorization codes, and success/failure responses.
  - Supports refund initiation and status reconciliation.

### 3.8 Notification API (External Mock Integration)
* **Responsibilities**:
  - Simulates multi-channel communication providers (e.g., Twilio for SMS, SendGrid for Email, Firebase for Push).
  - Receives transactional event payloads asynchronously from MuleSoft.
  - Confirms notification queuing and tracks delivery status.

### 3.9 Fraud Detection Engine
* **Responsibilities (Phase 1)**:
  - Executes rule-based fraud evaluations directly within MuleSoft business processing flows.
  - Evaluates single-transaction amount thresholds (> ₹100,000), velocity anomalies (> 5 transactions per minute), wallet lock statuses, and failed attempt histories.
  - Categorizes outcomes into: `NORMAL`, `SUSPICIOUS`, or `REJECTED`.
  - Persists flagged events to the `fraud_alerts` database table for administrative review.
* **Responsibilities (Future Phase Expansion)**:
  - Pluggable interface to integrate external AI/ML scoring services (e.g., AWS Fraud Detector or custom Python microservices) via REST/gRPC.

---

## 4. API-Led Architectural Layering

To align with enterprise MuleSoft architecture, PayFlow categorizes its internal flows into three logical API tiers within the application:

```
+-----------------------------------------------------------------------------------+
|                            EXPERIENCE API LAYER                                   |
|   - Mobile / Web Client Facing Endpoints                                          |
|   - RAML Schema Validation (APIkit)                                               |
|   - Client-Specific DTO Transformation & Response Filtering                      |
+-----------------------------------------------------------------------------------+
                                         |
                                         v
+-----------------------------------------------------------------------------------+
|                             PROCESS API LAYER                                     |
|   - Wallet Transfer Orchestration Flow                                            |
|   - Payment Checkout & Gateway Coordination Flow                                  |
|   - Real-Time Fraud Rule Validation Sub-flow                                      |
|   - Refund Eligibility & Reconciliation Flow                                      |
+-----------------------------------------------------------------------------------+
                     |                                       |
                     v                                       v
+-------------------------------------+   +-----------------------------------------+
|          SYSTEM API: LEDGER         |   |         SYSTEM API: ADAPTERS            |
|   - MySQL Database Operations       |   |   - Mock Payment Gateway HTTP Connector |
|   - Balance Atomic Update Subflow   |   |   - Mock Notification HTTP Connector    |
|   - Audit Log Writer Subflow        |   |   - Fraud Alert Persistence Connector   |
+-------------------------------------+   +-----------------------------------------+
```

---

## 5. MuleSoft Technical Building Blocks & Infrastructure

| Building Block | MuleSoft Implementation Detail | Technical Function |
| :--- | :--- | :--- |
| **HTTP Listener** | `mule-http-connector` (v1.7+) | Exposes TLS-terminated REST endpoints with Keep-Alive connection tuning. |
| **Contract Router** | `mule-apikit-module` (v1.9+) | Validates incoming requests against `api.raml` specification; routes to flow targets. |
| **Database Connector** | `mule-db-connector` (v1.14+) | Executes parameterized SQL and managed transactions with HikariCP connection pool. |
| **Transformation Engine**| DataWeave 2.0 (`dw::core`, `dw::util`) | High-performance JSON/Java transformations, cryptographic hashing, and masking. |
| **Secure Properties** | `mule-secure-configuration-property` | Decrypts sensitive configuration keys (DB passwords, JWT secrets) via AES-CBC/GCM. |
| **Object Store** | `mule-objectstore-connector` (v1.2+) | In-memory / CloudHub-backed key-value store for transient token caches and rate-limit counters. |
| **Error Handling** | Global Error Handler (`<error-handler>`) | Standardized interceptor catching `APIKIT:*`, `DB:*`, `HTTP:*`, and custom `PAYFLOW:*` errors. |
| **Logging Subsystem** | Apache Log4j2 Engine | Formats and emits asynchronous, high-throughput structured JSON log records. |

---

## 6. Resilience, Concurrency & High Availability Patterns

### 6.1 Transactional Isolation & Balance Integrity
Financial balance updates present critical race condition risks. To prevent double-spending and ensure ACID consistency:
- All transfer and withdrawal operations wrap database interactions within a **Mule DB Transactional Scope**.
- Wallet records are retrieved using **pessimistic row-level locking**:
  ```sql
  SELECT wallet_id, customer_id, balance, currency, status 
  FROM wallets 
  WHERE wallet_id = :walletId 
  FOR UPDATE;
  ```
- No balance debit is executed without verifying:
  $$\text{balance} - \text{amount} \ge 0$$
- In multi-party transfers, locks are acquired in a consistent deterministic sequence (e.g., ordering by `wallet_id` numerically) to prevent distributed database deadlocks.

### 6.2 External Service Resilience
- **HTTP Timeouts**: All external HTTP requests (Payment and Notification mocks) enforce a strict $3\text{ second}$ connection timeout and $5\text{ second}$ response timeout.
- **Circuit Breaker & Fallback**: If the external Payment Gateway returns continuous 5xx errors or timeouts, calls fail fast to preserve thread resources.
- **Fire-and-Forget Notifications**: Notification dispatches are executed inside an asynchronous scope (`<async>`), ensuring that notification provider latencies or outages never delay or compromise the financial transaction response delivered to the customer.

### 6.3 CloudHub 2.0 Deployment Architecture
- **Stateless Replicas**: PayFlow is deployed across a minimum of two CloudHub 2.0 replicas (vCores: 0.5 or 1.0) behind the CloudHub Ingress Controller / Shared Load Balancer.
- **Zero-Downtime Rolling Updates**: Containerized deployments on CloudHub 2.0 ensure that updates and patches are deployed seamlessly without transaction drops.
- **Health Check Endpoint**: A dedicated unauthenticated endpoint (`GET /api/health`) provides container liveness and database connectivity probes for container orchestrators.

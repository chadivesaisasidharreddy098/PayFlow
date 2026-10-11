# PayFlow – FinTech Payment & Transaction Management API
## Phase 1: Business Requirements & System Scope Specification

---

## 1. Document Overview & Metadata

| Attribute | Details |
| :--- | :--- |
| **Project Name** | PayFlow – FinTech Payment & Transaction Management API |
| **Document** | System Requirements Specification (SRS) |
| **Current Phase** | Phase 1: Requirements, Architecture & Project Design |
| **Architecture Model** | API-Led Connectivity (MuleSoft Runtime 4.x / CloudHub 2.0) |
| **Target Runtime** | MuleSoft Enterprise Runtime 4.4+ / Java 11 / CloudHub 2.0 |
| **Persistence Layer** | MySQL 8.0 (ACID compliant, InnoDB, UTF8mb4) |
| **Authentication** | JSON Web Tokens (JWT) with Role-Based Access Control (RBAC) |
| **Status** | Approved & Baseline Design |

---

## 2. Executive Summary & Business Problem

Modern financial technology ecosystems demand seamless, ultra-reliable, and highly secure transaction processing platforms. Traditional banking infrastructure and monolithic financial backend systems suffer from fragmented architectures, high transaction latency, rigid interface coupling, and inadequate real-time fraud mitigation. 

Furthermore, digital payment systems encounter severe operational challenges:
- **Balance Inconsistency & Race Conditions**: Concurrent financial transactions (e.g., rapid peer-to-peer transfers or double-spend attempts) can result in negative balances or phantom funds if concurrency control is absent.
- **Fragmented Integration Points**: Payment gateway integrations, fraud engines, core banking ledgers, and customer notification channels are often scattered across siloed microservices, creating high maintenance overhead.
- **Regulatory & Security Deficits**: Financial regulations require strict role separation (Customers, Administrators, Compliance/Support Agents), robust cryptographic credential hashing, immutable audit logs, and non-exposure of Sensitive Personal Data (SPD) or Cardholder Data (CHD).
- **Fraud & High-Velocity Abuse**: Without proactive, rule-based fraud detection operating directly in the transaction pipeline, financial platforms are vulnerable to account takeovers, smurfing, and unauthorized bulk transfers.

### The PayFlow Solution
**PayFlow** resolves these challenges by providing an enterprise-grade, centralized API platform built on **MuleSoft** as the primary integration and orchestration backbone. PayFlow abstracts complex financial ledger operations, orchestrates secure wallet deposits, withdrawals, peer-to-peer transfers, merchant checkouts, and refund lifecycles, and enforces real-time fraud detection and role-based security policies at every layer.

PayFlow is designed from inception not as a trivial CRUD application, but as a realistic, mission-critical FinTech engine demonstrating production-level distributed transaction workflows, atomic balance mutations, comprehensive error management, structured observability, and CloudHub 2.0 deployment readiness.

---

## 3. Platform Capabilities & Stakeholder Scope

### 3.1 Customer Capabilities
Customers represent the primary transacting end-users of the PayFlow digital ecosystem. They interact with PayFlow via client interfaces (mobile applications, web portals, or merchant checkouts) communicating through authenticated REST APIs.

* **Identity & Lifecycle Management**:
  - Register a new user account with validated credentials and contact details.
  - Authenticate securely via login and obtain cryptographic JWT tokens with token refresh capabilities.
  - View and update own customer profile information (contact, KYC tier, address).
* **Digital Wallet Operations**:
  - Automatically instantiate and link a digital currency wallet upon onboarding.
  - View own wallet balance, currency, account limits, and operational status (e.g., ACTIVE, FROZEN).
  - Add funds (Deposit) from external payment methods/banks into the wallet.
  - Withdraw funds to registered bank accounts or external disbursement channels.
* **Transfers & Payments**:
  - Execute real-time peer-to-peer (P2P) transfers to other PayFlow wallet holders.
  - Process digital payments for goods/services through external payment gateways.
  - View real-time transaction receipts and statuses.
  - Initiate refund requests for eligible previous merchant payment transactions.
* **History & Transparency**:
  - Search, filter, and view own granular transaction history by date range, transaction type, and status.
  - Receive automated real-time transaction notifications across SMS, email, and in-app feeds.

### 3.2 Administrator Capabilities
Administrators are privileged operators responsible for platform health, compliance, risk management, and operational governance.

* **Customer & Account Oversight**:
  - Inspect all customer profiles, account registration dates, and KYC statuses.
  - Search customer records across the platform.
* **Wallet & Ledger Governance**:
  - Query and inspect all active, frozen, or closed digital wallets across the platform.
  - Override wallet statuses (e.g., manually block/freeze a wallet suspected of fraudulent behavior, or unblock following manual compliance review).
* **Transaction Monitoring & Auditing**:
  - Monitor all financial movements across the platform in real time.
  - Filter transactions across global parameters (date range, transaction status, threshold amounts, customer IDs).
* **Risk & Fraud Operations**:
  - Review flagged transactions in the dedicated fraud alert ledger (`fraud_alerts`).
  - Take administrative action on suspicious transactions (approve, reject, or quarantine).
  - Access comprehensive operational, volume, and fraud metrics reports.

### 3.3 Support Agent Capabilities
Support Agents handle Tier-1 and Tier-2 customer service, dispute investigations, and transactional queries without possessing elevated administrative or balance-modifying privileges.

* **Customer Assistance**:
  - Search and view customer profile details to verify account ownership.
  - View customer KYC level and registered status.
* **Transaction & Payment Inquiries**:
  - Lookup specific transaction IDs, payment statuses, and gateway reference numbers to resolve customer support tickets.
  - Review notification delivery states.
* **Restricted Operational Scope**:
  - Strictly read-only visibility into operational data.
  - Explicitly forbidden from modifying wallet balances, blocking/unblocking accounts, changing credentials, or executing financial transactions on behalf of users.

---

## 4. Users, Roles & Permission Matrix

The platform strictly enforces Role-Based Access Control (RBAC). Three distinct security roles are defined:

1. **`CUSTOMER`**: Default role for transacting users. Bound strictly to resources that match their own authenticated `customerId`.
2. **`ADMIN`**: Privileged system administrators with system-wide read, update, configuration, and fraud-management rights.
3. **`SUPPORT_AGENT`**: Read-only customer care and compliance agents equipped to investigate issues without modification privileges.

### 4.1 Role Permission Matrix

| Module / Operation | Endpoint / Action | CUSTOMER | SUPPORT_AGENT | ADMIN | Constraints & Scope |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **Authentication** | `POST /auth/register` | Public | Public | Public | Unauthenticated onboarding |
| **Authentication** | `POST /auth/login` | Public | Public | Public | Credential validation & JWT generation |
| **Authentication** | `POST /auth/refresh-token` | Public/Auth | Public/Auth | Public/Auth | Token rotation |
| **Customers** | `POST /customers` | Allowed | Denied | Allowed | Creates customer profile linked to user |
| **Customers** | `GET /customers/{customerId}` | Self Only | Allowed | Allowed | Customer can only view own profile |
| **Customers** | `PUT /customers/{customerId}` | Self Only | Denied | Allowed | Customer can only edit own profile |
| **Customers** | `DELETE /customers/{customerId}` | Denied | Denied | Allowed | Soft-delete / account deactivation |
| **Wallets** | `POST /wallets` | Self Only | Denied | Allowed | Instantiates wallet for user |
| **Wallets** | `GET /wallets/{walletId}` | Own Wallet | Allowed | Allowed | Inspect wallet balance & status |
| **Wallets** | `POST /wallets/{walletId}/deposit` | Own Wallet | Denied | Denied | Add funds to own wallet |
| **Wallets** | `POST /wallets/{walletId}/withdraw` | Own Wallet | Denied | Denied | Withdraw funds from own wallet |
| **Transfers** | `POST /transfers` | Own Wallet | Denied | Denied | Execute P2P transfer |
| **Transfers** | `GET /transfers/{transactionId}` | Own Txn | Allowed | Allowed | View transfer details |
| **Transfers** | `GET /customers/{customerId}/transfers` | Self Only | Allowed | Allowed | List customer transfers |
| **Payments** | `POST /payments` | Own Wallet | Denied | Denied | Execute payment to merchant/gateway |
| **Payments** | `GET /payments/{paymentId}` | Own Txn | Allowed | Allowed | Inspect payment status |
| **Payments** | `POST /payments/{paymentId}/refund` | Own Txn | Denied | Allowed | Customer can request; Admin can execute |
| **Transactions** | `GET /transactions/{transactionId}` | Own Txn | Allowed | Allowed | View transaction details |
| **Transactions** | `GET /customers/{customerId}/transactions` | Self Only | Allowed | Allowed | List customer transaction ledger |
| **Transactions** | `GET /transactions?status={status}` | Denied | Allowed | Allowed | Global transaction status search |
| **Transactions** | `GET /transactions?fromDate=...` | Denied | Allowed | Allowed | Global date-range ledger query |
| **Notifications** | `GET /notifications` | Self Only | Allowed | Allowed | Retrieve customer notifications |
| **Notifications** | `GET /notifications/{notificationId}` | Self Only | Allowed | Allowed | Retrieve specific notification |
| **Administration** | `GET /admin/customers` | Denied | Denied | Allowed | Global customer list & analytics |
| **Administration** | `GET /admin/wallets` | Denied | Denied | Allowed | Global wallet status & totals |
| **Administration** | `GET /admin/transactions` | Denied | Denied | Allowed | Global transaction management view |
| **Administration** | `GET /admin/fraud-alerts` | Denied | Allowed | Allowed | View fraud engine security flags |
| **Administration** | `PUT /admin/wallets/{walletId}/status` | Denied | Denied | Allowed | Block/unblock/freeze wallet status |

---

## 5. Non-Functional Requirements (NFRs)

### 5.1 Performance & Latency
- **Target Response Time**: Core API endpoints (Balance Inquiry, Profile Lookup) must achieve a 95th percentile latency ($P_{95}$) under $250\text{ ms}$.
- **Orchestrated Transactions**: Complex composite workflows involving external payment gateway calls, internal fraud checks, and database locking (Transfers, Payments) must complete with a $P_{95}$ latency under $800\text{ ms}$.
- **Database Connection Pooling**: MuleSoft Database Connector must utilize HikariCP connection pooling configured with:
  - Minimum Idle: 5 connections
  - Maximum Pool Size: 25 connections per CloudHub replica
  - Idle Timeout: 30,000 ms
  - Connection Timeout: 5,000 ms

### 5.2 Reliability & Fault Tolerance
- **Graceful External Service Degradation**: Failures in third-party integrations (e.g., Notification Service down or Payment Gateway timeout) must never bring down the MuleSoft runtime or crash active transactions.
- **Circuit Breaking & Timeout Guards**: External HTTP calls must be governed by strict connection timeouts (5 seconds) and read timeouts (10 seconds).
- **Asynchronous Decoupling**: Non-critical side-effects (such as dispatching SMS or email notifications) must be decoupled from the synchronous HTTP request-response thread using asynchronous processing blocks or internal queues.
- **Idempotency**: All payment and transfer operations must support idempotency keys (`Idempotency-Key` header) to prevent double-debiting on network retries.

### 5.3 Scalability & Cloud-Native Deployment
- **Stateless Application Architecture**: All MuleSoft application state must reside externally (MySQL database and JWT claims). No in-memory sticky sessions are permitted.
- **Horizontal Elasticity**: The API design must be fully ready for CloudHub 2.0 multi-replica deployment across availability zones (minimum 2 replicas in production).
- **Database Concurrency Protection**: High-concurrency wallet updates must employ row-level pessimistic locking (`SELECT ... FOR UPDATE`) or optimistic version checks to prevent race conditions during simultaneous deposits and debits.

### 5.4 Security & Data Privacy
- **Transport Layer Security**: All communications must enforce TLS 1.3 (minimum TLS 1.2) over HTTPS.
- **Zero-Trust Token Validation**: Every protected endpoint must validate JWT digital signatures, expiration (`exp`), issuer (`iss`), and role claims prior to business flow execution.
- **PCI-DSS Compliance Alignment**: Under no circumstances shall Plain-Text Credit Card Numbers (PAN), Card Verification Values (CVV/CVC), or Payment Gateway Private Keys be stored in database tables or written to application logs.
- **Password Protection**: User passwords must be salted and hashed using BCrypt with a minimum cost factor of 12.
- **Input Sanitization**: All incoming payloads must be strictly validated against RAML 1.0 schemas, and database queries must exclusively use parameterized SQL to eliminate SQL injection vulnerabilities.

### 5.5 Maintainability & Modular Architecture
- **API-Led Modularity**: Clear separation between API interface routing (APIkit), authentication/authorization interceptors, business domain flows, and integration system adapters.
- **DataWeave 2.0 Standardization**: All data transformations, error response formatting, and payload mappings must utilize dedicated DataWeave scripts (`.dwl`) located in organized package directories.
- **Externalized Configuration**: Environment-specific properties (database host, credentials, ports, external service endpoints) must be externalized using YAML property files secured with the Mule Secure Configuration Properties module (AES-256).

### 5.6 Observability & Auditing
- **Distributed Correlation**: Every inbound request must either adopt an incoming `X-Correlation-ID` header or automatically generate a unique UUID v4. This correlation ID must propagate across every log statement, database transaction, and external mock API call.
- **Structured JSON Logging**: All application logging must be emitted in structured JSON format containing standardized fields: `requestId`, `transactionId`, `customerId`, `endpoint`, `timestamp`, `processingTime`, and `status`.
- **Immutable Audit Trail**: All authentication events, role changes, wallet status overrides, and high-value financial transactions must write an immutable record to the `audit_logs` database entity.

---

## 6. End-to-End Implementation Roadmap

The PayFlow project is governed by a 17-phase delivery roadmap. Each phase delivers a distinct, verified architectural milestone.

| Phase | Phase Title | Status | Scope & Deliverables |
| :---: | :--- | :---: | :--- |
| **0** | **Environment Inspection** | **COMPLETED** | Verified local development environment, tooling, workspace availability, and runtime prerequisites. |
| **1** | **Requirements, Architecture & Design** | **COMPLETED** | Complete end-to-end documentation across requirements, architecture, business workflows, database schemas, API contracts, and security standards. |
| **2** | **MySQL Database Implementation** | **COMPLETED** | Physical DDL scripts, table creation, indexes, foreign keys, triggers, constraints, views, stored procedures, and seed data initialization in [`database/`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/database). |
| **3** | **RAML API Specification** | **COMPLETED** | RAML 1.0 specifications, resource types, traits, data types, examples, and comprehensive API documentation in [`src/main/resources/api/`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/src/main/resources/api). |
| **4** | **APIkit & MuleSoft Project Implementation** | **COMPLETED** | Maven `pom.xml`, `mule-artifact.json`, APIkit router generation, global configurations, standard error handler, and base flows. Verified with `mvn validate` (BUILD SUCCESS). |
| **5** | **Authentication & Customer APIs** | **COMPLETED** | User registration, duplicate checks, login, JWT token generation, refresh token rotation, customer profile CRUD, and history in [`api-auth.xml`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/src/main/mule/api-auth.xml) & [`api-customers.xml`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/src/main/mule/api-customers.xml). |
| **6** | **Wallet APIs** | **COMPLETED** | Wallet creation, balance inquiry, deposit orchestration, withdrawal balance checks, and pessimistic concurrency control (`SELECT ... FOR UPDATE`) in [`api-wallets.xml`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/src/main/mule/api-wallets.xml). |
| **7** | **Transaction & Transfer Processing** | **COMPLETED** | P2P transfer orchestration, two-legged atomic ledger entries, deadlock-free row locking, and transaction filtering in [`api-transfers.xml`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/src/main/mule/api-transfers.xml) & [`api-transactions.xml`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/src/main/mule/api-transactions.xml). |
| **8** | **Payment Integration** | **COMPLETED** | External Payment Gateway mock integration, merchant checkout processing, status reconciliation, and refund flows in [`api-payments.xml`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/src/main/mule/api-payments.xml). |
| **9** | **Notification Integration** | **COMPLETED** | Asynchronous multi-channel notification dispatch (SMS, Email, In-App), database notification ledger, and status tracking in [`api-notifications.xml`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/src/main/mule/api-notifications.xml). |
| **10** | **Fraud Detection Engine** | **COMPLETED** | Rule-based fraud evaluation (thresholds, velocity, blocked status), `fraud_alerts` queue generation, and administrative controls in [`api-admin.xml`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/src/main/mule/api-admin.xml). |
| **11** | **Security, Authorization & Policies** | **COMPLETED** | Native DataWeave HMAC-SHA256 JWT verification, RBAC role-validation policies, secure properties, and sensitive data masking in [`security-policy.xml`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/src/main/mule/security-policy.xml). |
| **12** | **Error Handling & Logging** | **COMPLETED** | Global error handler with uniform JSON responses, HTTP status code mapping, Log4j2 structured JSON logging, and correlation ID propagation in [`global-error-handler.xml`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/src/main/mule/global-error-handler.xml). |
| **13** | **MUnit Testing** | **COMPLETED** | Automated unit and integration test suite asserting health checks, JWT crypto roundtrip, tamper rejection, and notification validation in [`src/test/munit/payflow-api-test-suite.xml`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/src/test/munit/payflow-api-test-suite.xml). |
| **14** | **Postman Testing** | **COMPLETED** | Comprehensive Postman v2.1 collection (26 endpoints across 8 modules), development environment, and automated test scripts in [`postman/`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/postman). |
| **15** | **Documentation & GitHub Repository** | **COMPLETED** | Enterprise documentation across requirements, architecture, business workflows, database schemas, API specs, security, deployment runbook, and root README. |
| **16** | **CloudHub 2.0 Deployment Preparation** | **COMPLETED** | Production configurations (`config-prod.yaml`), `mule-artifact.json` secure properties, CloudHub 2.0 deployment guide, and health check probes in [`docs/deployment.md`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/docs/deployment.md). |

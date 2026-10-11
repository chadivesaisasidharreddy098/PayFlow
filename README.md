# PayFlow – FinTech Payment & Transaction Management API

![MuleSoft](https://img.shields.io/badge/MuleSoft-Runtime%204.4+-00A1E0?logo=mulesoft&logoColor=white)
![RAML](https://img.shields.io/badge/Specification-RAML%201.0-008080)
![MySQL](https://img.shields.io/badge/Database-MySQL%208.0-4479A1?logo=mysql&logoColor=white)
![Security](https://img.shields.io/badge/Security-JWT%20%7C%20RBAC%20%7C%20BCrypt-brightgreen)
![Deployment](https://img.shields.io/badge/CloudHub-2.0%20Ready-blue)
![Phase](https://img.shields.io/badge/Phase%201-Architecture%20%26%20Design-orange)

PayFlow is an enterprise-grade digital payment, transaction management, and digital wallet platform built with **MuleSoft** as the primary integration and orchestration backbone. 

Unlike simple CRUD demonstrations, PayFlow models a realistic, mission-critical FinTech engine with double-entry ledger foundations, atomic balance mutations, concurrency protection (double-spend prevention), real-time rule-based fraud detection, multi-tier role-based access control, resilient mock external integrations, and CloudHub 2.0 deployment readiness.

---

## 1. Project Capabilities & Technical Stack

* **API Layer & Specification**: RAML 1.0, MuleSoft APIkit Router, RESTful JSON interfaces.
* **Orchestration & Transformation**: Mule Runtime 4.4+, DataWeave 2.0, asynchronous notification scopes.
* **Persistence & Concurrency**: MySQL 8.0 (InnoDB), ACID transactional scopes, row-level pessimistic locking (`SELECT ... FOR UPDATE`), decimal monetary precision.
* **Security & Governance**: JWT token generation and validation, BCrypt password hashing (Cost 12), Role-Based Access Control (`CUSTOMER`, `ADMIN`, `SUPPORT_AGENT`), encrypted property vaults, PCI-DSS compliance alignment (data masking).
* **Fraud Detection**: Real-time rule-based risk scoring engine (threshold, velocity, blocked status, failed attempt analysis).
* **Integrations**: Mock Payment Gateway, Mock Multi-Channel Notification Service, pluggable AI/ML fraud scoring interface.
* **Observability & Resilience**: Distributed correlation ID propagation (`X-Correlation-ID`), structured JSON logging, standard error envelopes, idempotency key guarantees (`Idempotency-Key`).
* **Verification & Testing**: MUnit integration test suites, automated Postman test collections.

---

## 2. High-Level Architecture

```
                CLIENT (Mobile / Web / Merchant)
                               |
                               v
                     MuleSoft API Layer
                               |
                         APIkit Router
                               |
                 Authentication / Authorization
                               |
                     Business Processing
                               |
    +--------------------------+--------------------------+
    |                          |                          |
    v                          v                          v
MySQL 8.0               Payment Gateway            Notification Service
(Ledger & Wallets)       (Mock External)              (Mock SMS/Email)
                               |
                               v
                    Fraud Detection Engine
```

---

## 3. Project Documentation Index

Comprehensive design and architectural specifications produced in **Phase 1** are available in the [`docs/`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/docs) directory:

| Document | Description |
| :--- | :--- |
| **[`docs/requirements.md`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/docs/requirements.md)** | Business problem statement, stakeholder capabilities, role definitions, granular permission matrix, non-functional requirements, and complete project roadmap. |
| **[`docs/architecture.md`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/docs/architecture.md)** | High-level logical architecture, component boundaries, API-led connectivity layers (Experience, Process, System), MuleSoft technical building blocks, and CloudHub 2.0 resilience. |
| **[`docs/business-flows.md`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/docs/business-flows.md)** | Step-by-step business workflows with Mermaid sequence diagrams (Registration, Login, Deposit, Withdrawal, P2P Transfer, Payment, Refund), transaction state machine, and double-spend concurrency controls. |
| **[`docs/database-design.md`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/docs/database-design.md)** | Logical database architecture, Mermaid ER diagram, 9 core database entities (`users`, `customers`, `wallets`, `transactions`, `payments`, `beneficiaries`, `notifications`, `audit_logs`, `fraud_alerts`), constraints, and indexing strategy. |
| **[`docs/api-design.md`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/docs/api-design.md)** | Comprehensive REST endpoint catalog across all 8 modules, request/response JSON schemas, standard error structures, HTTP status mappings, and external integration contracts. |
| **[`docs/security.md`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/docs/security.md)** | Zero-trust security model, JWT lifecycle, RBAC enforcement, BCrypt credential protection, data masking standards, rule-based fraud detection engine specifications, and structured logging standards. |

---

## 4. End-to-End Implementation Roadmap

PayFlow follows a structured 17-phase delivery lifecycle:

| Phase | Title | Status | Scope |
| :---: | :--- | :---: | :--- |
| **0** | Environment Inspection | **COMPLETED** | Verified local environment, tooling, and prerequisites. |
| **1** | Requirements, Architecture & Design | **COMPLETED** | Requirements, system architecture, business flows, database design, API design, and security specifications. |
| **2** | MySQL Database Implementation | **COMPLETED** | Physical DDL schemas, constraints, performance indexes, seed fixtures, views, and stored procedures in [`database/`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/database). |
| **3** | RAML API Specification | **COMPLETED** | RAML 1.0 specifications, resource types, traits, data types, and examples in [`src/main/resources/api/`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/src/main/resources/api). |
| **4** | APIkit & MuleSoft Implementation | **COMPLETED** | Maven `pom.xml`, `mule-artifact.json`, APIkit router, global configs, standard error handlers, and base flows. Verified with `mvn validate` (BUILD SUCCESS). |
| **5** | Authentication & Customer APIs | **COMPLETED** | User registration, login, native DataWeave HMAC-SHA256 JWT minting, refresh token rotation, customer CRUD, soft-deactivation, and history in [`api-auth.xml`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/src/main/mule/api-auth.xml) & [`api-customers.xml`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/src/main/mule/api-customers.xml). |
| **6** | Wallet APIs | **COMPLETED** | Wallet creation, balance inquiry, deposit orchestration, withdrawal balance checks, and pessimistic locking (`SELECT ... FOR UPDATE`) in [`api-wallets.xml`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/src/main/mule/api-wallets.xml). |
| **7** | Transaction & Transfer Processing | **COMPLETED** | Atomic P2P transfers, deterministic ascending lock ordering (`ORDER BY wallet_id ASC FOR UPDATE`), double-entry ledger bookkeeping, and filtering in [`api-transfers.xml`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/src/main/mule/api-transfers.xml) & [`api-transactions.xml`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/src/main/mule/api-transactions.xml). |
| **8** | Payment Integration | **COMPLETED** | External Payment Gateway mock integration, merchant checkout charges, status reconciliation, and partial/full refund flows in [`api-payments.xml`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/src/main/mule/api-payments.xml). |
| **9** | Notification Integration | **COMPLETED** | Asynchronous multi-channel notification dispatch (SMS, Email, In-App), database notification ledger, and status inquiries in [`api-notifications.xml`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/src/main/mule/api-notifications.xml). |
| **10** | Fraud Detection Engine | **COMPLETED** | Real-time rule-based fraud evaluation (thresholds, velocity, blocked status), `fraud_alerts` review queue, and admin controls in [`api-admin.xml`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/src/main/mule/api-admin.xml). |
| **11** | Security, Authorization & Policies | **COMPLETED** | Native DataWeave HMAC-SHA256 JWT validation, role-based access control (RBAC), secure properties, and sensitive data masking in [`security-policy.xml`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/src/main/mule/security-policy.xml). |
| **12** | Error Handling & Logging | **COMPLETED** | Global error handler with standardized JSON error payloads, HTTP status mapping, Log4j2 structured JSON logging, and correlation ID propagation in [`global-error-handler.xml`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/src/main/mule/global-error-handler.xml). |
| **13** | MUnit Testing | **COMPLETED** | Automated unit and integration test suite asserting health checks, JWT crypto roundtrip, tamper rejection, and notification validation in [`src/test/munit/payflow-api-test-suite.xml`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/src/test/munit/payflow-api-test-suite.xml). |
| **14** | Postman Testing | **COMPLETED** | Comprehensive Postman v2.1 collection (26 endpoints across 8 modules), development environment, and automated test scripts in [`postman/`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/postman). |
| **15** | Documentation & GitHub Repository | **COMPLETED** | Complete enterprise documentation across requirements, architecture, business workflows, database schemas, API contracts, security standards, and deployment runbooks. |
| **16** | CloudHub 2.0 Deployment Prep | **COMPLETED** | Production configurations (`config-prod.yaml`), `mule-artifact.json` secure properties, CloudHub 2.0 deployment guide, and health check probes in [`docs/deployment.md`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/docs/deployment.md). |

---

## 5. Standard Error Format

PayFlow enforces a uniform error payload across all endpoints:

```json
{
  "success": false,
  "errorCode": "INSUFFICIENT_BALANCE",
  "message": "Insufficient wallet balance",
  "transactionId": "TXN-100234",
  "timestamp": "2026-10-06T17:30:00Z"
}
```

---

## 6. Project Status: All 17 Phases Completed & CloudHub 2.0 Ready

All phases (Phases 0 through 16) are fully implemented, verified with `mvn validate` (BUILD SUCCESS), backed by production MySQL 8.0 schema and stored procedures, documented across 7 design guides in [`docs/`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/docs), and covered by Postman and MUnit test suites.

# PayFlow Database Setup & Migration Guide

This directory houses the physical DDL schemas, indexing strategies, seed fixtures, analytical views, and stored procedures for the **PayFlow** platform.

---

## 1. Directory Structure

| File | Purpose |
| :--- | :--- |
| **[`01_schema.sql`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/database/01_schema.sql)** | DDL script creating `payflow_db`, 9 core tables, foreign keys, and check constraints. |
| **[`02_indexes.sql`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/database/02_indexes.sql)** | Composite and secondary performance indexes for high-throughput queries. |
| **[`03_seed_data.sql`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/database/03_seed_data.sql)** | Seed fixtures: admin, support, customers, wallets, transactions, fraud alerts, and audit logs. |
| **[`04_views_procedures.sql`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/database/04_views_procedures.sql)** | Views (`v_customer_wallet_overview`, `v_transaction_statement`, `v_fraud_alert_queue`) & P2P stored procedure. |
| **[`init_database.sql`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/database/init_database.sql)** | Master runner script executing all scripts in order. |

---

## 2. Quick Execution Guide

### Option A: Execute Master Script via MySQL CLI
From this `database` directory, run:
```powershell
& "C:\Program Files\MySQL\MySQL Server 26.7\bin\mysql.exe" -u root -p < init_database.sql
```
*(Enter your MySQL root password when prompted)*

### Option B: Execute Individual Scripts Sequentially
```powershell
$MYSQL = "C:\Program Files\MySQL\MySQL Server 26.7\bin\mysql.exe"
& $MYSQL -u root -p < 01_schema.sql
& $MYSQL -u root -p < 02_indexes.sql
& $MYSQL -u root -p < 03_seed_data.sql
& $MYSQL -u root -p < 04_views_procedures.sql
```

---

## 3. Seed Users & Test Credentials

All pre-seeded test accounts use the password: `Password#2026` (stored as a BCrypt cost-12 hash).

| Username | Email | Role | Customer Profile | Wallet Number | Balance |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `admin_user` | `admin@payflow.com` | `ADMIN` | N/A (System Operator) | N/A | N/A |
| `support_agent` | `support@payflow.com` | `SUPPORT_AGENT` | N/A (Helpdesk) | N/A | N/A |
| `saisasidhar` | `sasidhar@example.com` | `CUSTOMER` | Sai Sasidhar (ID 101) | `WLT-IN-20261001-0001` | ₹50,000.00 |
| `priyasharma` | `priya@example.com` | `CUSTOMER` | Priya Sharma (ID 102) | `WLT-IN-20261001-0002` | ₹25,000.00 |
| `rahulverma` | `rahul@example.com` | `CUSTOMER` | Rahul Verma (ID 103) | `WLT-IN-20261001-0003` | ₹10,000.00 *(BLOCKED)* |

---

## 4. Verification Queries

Run the following SQL commands to verify database initialization:

```sql
USE payflow_db;

-- 1. Verify tables
SHOW TABLES;

-- 2. Verify customer wallet balances
SELECT * FROM v_customer_wallet_overview;

-- 3. Verify ledger transactions
SELECT * FROM v_transaction_statement ORDER BY created_at DESC;

-- 4. Verify fraud alert queue
SELECT * FROM v_fraud_alert_queue;
```

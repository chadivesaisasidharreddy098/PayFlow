# PayFlow FinTech API – Postman Test Suite & Environment

This directory contains the automated API testing suite and environment configuration for the **PayFlow FinTech Payment & Transaction Management API**.

---

## 1. Files Included

| File | Purpose |
| :--- | :--- |
| **[`PayFlow_FinTech_API.postman_collection.json`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/postman/PayFlow_FinTech_API.postman_collection.json)** | Complete Postman v2.1 collection covering all 8 API modules and 26 endpoints. |
| **[`PayFlow_Dev_Environment.postman_environment.json`](file:///c:/Users/SAI%20SASIDHAR/OneDrive/Desktop/FintechAPI/postman/PayFlow_Dev_Environment.postman_environment.json)** | Local development environment containing URLs, tokens, and test IDs. |

---

## 2. Modules & Endpoints Covered

1. **Module 0: System Health**
   - `GET /health` – Confirms service status `UP`
2. **Module 1: Authentication & Authorization**
   - `POST /auth/register` – Creates new account and auto-extracts `jwt_token`
   - `POST /auth/login` – Authenticates user credentials and stores JWT
   - `POST /auth/refresh` – Rotates expired access tokens
3. **Module 2: Customer Management**
   - `POST /customers` – Profile onboarding
   - `GET /customers/{customerId}` – Profile inquiry
   - `GET /customers/{customerId}/transfers` – Customer transfer ledger
   - `GET /customers/{customerId}/transactions` – Customer transaction log
4. **Module 3: Digital Wallets**
   - `POST /wallets` – Digital wallet creation
   - `GET /wallets/{walletId}` – Real-time balance and limits inquiry
   - `POST /wallets/{walletId}/deposit` – Fund deposit with balance increment
   - `POST /wallets/{walletId}/withdraw` – Bank withdrawal with balance debit
5. **Module 4: Peer-to-Peer (P2P) Transfers**
   - `POST /transfers` – Atomic two-legged transfer with row locking
   - `GET /transfers/{transactionId}` – Transfer lookup
6. **Module 5: Merchant Payments & Refunds**
   - `POST /payments` – Merchant checkout charge
   - `GET /payments/{paymentId}` – Payment status inquiry
   - `POST /payments/{paymentId}/refund` – Partial or full refund credit
7. **Module 6: Transaction Ledger**
   - `GET /transactions` – Filtered and paginated transaction ledger
   - `GET /transactions/{transactionId}` – Single transaction lookup
8. **Module 7: Multi-Channel Notifications**
   - `GET /notifications` – Notification history
   - `GET /notifications/{notificationId}` – Notification detail
9. **Module 8: Administration & Compliance**
   - `GET /admin/customers` – Global customer oversight
   - `GET /admin/wallets` – Global wallet monitoring
   - `GET /admin/transactions` – Financial transaction audit
   - `GET /admin/fraud-alerts` – Rule-based fraud alerts review queue
   - `PUT /admin/wallets/{walletId}/status` – Operational status override (Block/Unblock)

---

## 3. How to Run with Newman CLI

To run the complete automated test suite from the terminal:

```bash
# Install newman globally (if not already installed)
npm install -g newman

# Execute the collection against the local environment
newman run postman/PayFlow_FinTech_API.postman_collection.json \
  -e postman/PayFlow_Dev_Environment.postman_environment.json \
  --reporters cli,json \
  --reporter-json-export target/postman-results.json
```

---

## 4. Automated Token Propagation

The collection includes automated **Pre-request** and **Tests** scripts:
- When running `POST /auth/login` or `POST /auth/register`, the response's `data.accessToken` is automatically persisted into the `{{jwt_token}}` environment variable.
- Subsequent calls automatically include `Authorization: Bearer {{jwt_token}}`.
- Correlation IDs (`X-Correlation-ID`) are dynamically generated per request using `{{$guid}}`.

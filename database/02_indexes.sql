-- ============================================================================
-- PayFlow – FinTech Payment & Transaction Management API
-- Phase 2: Database Indexes & Query Optimization
-- ============================================================================

USE `payflow_db`;

-- ----------------------------------------------------------------------------
-- Indexes for users
-- ----------------------------------------------------------------------------
CREATE INDEX `idx_users_role_status` ON `users` (`role`, `status`);
CREATE INDEX `idx_users_created_at` ON `users` (`created_at`);

-- ----------------------------------------------------------------------------
-- Indexes for customers
-- ----------------------------------------------------------------------------
CREATE INDEX `idx_customers_kyc_status` ON `customers` (`kyc_status`);
CREATE INDEX `idx_customers_name` ON `customers` (`last_name`, `first_name`);
CREATE INDEX `idx_customers_created_at` ON `customers` (`created_at`);

-- ----------------------------------------------------------------------------
-- Indexes for wallets
-- ----------------------------------------------------------------------------
CREATE INDEX `idx_wallets_customer_id` ON `wallets` (`customer_id`);
CREATE INDEX `idx_wallets_cust_curr` ON `wallets` (`customer_id`, `currency`);
CREATE INDEX `idx_wallets_status` ON `wallets` (`status`);

-- ----------------------------------------------------------------------------
-- Indexes for transactions
-- ----------------------------------------------------------------------------
CREATE INDEX `idx_transactions_wallet_date` ON `transactions` (`wallet_id`, `created_at` DESC);
CREATE INDEX `idx_transactions_status` ON `transactions` (`status`);
CREATE INDEX `idx_transactions_type` ON `transactions` (`type`);
CREATE INDEX `idx_transactions_created_at` ON `transactions` (`created_at` DESC);
CREATE INDEX `idx_transactions_related_wallet` ON `transactions` (`related_wallet_id`);
CREATE INDEX `idx_transactions_row_hash` ON `transactions` (`row_hash`);

-- ----------------------------------------------------------------------------
-- Indexes for payments
-- ----------------------------------------------------------------------------
CREATE UNIQUE INDEX `idx_payments_order_merchant` ON `payments` (`merchant_id`, `order_id`);
CREATE INDEX `idx_payments_status` ON `payments` (`status`);
CREATE INDEX `idx_payments_created_at` ON `payments` (`created_at` DESC);

-- ----------------------------------------------------------------------------
-- Indexes for beneficiaries
-- ----------------------------------------------------------------------------
CREATE INDEX `idx_beneficiaries_customer` ON `beneficiaries` (`customer_id`, `status`);

-- ----------------------------------------------------------------------------
-- Indexes for notifications
-- ----------------------------------------------------------------------------
CREATE INDEX `idx_notifications_customer_status` ON `notifications` (`customer_id`, `status`);
CREATE INDEX `idx_notifications_created_at` ON `notifications` (`created_at` DESC);

-- ----------------------------------------------------------------------------
-- Indexes for audit_logs
-- ----------------------------------------------------------------------------
CREATE INDEX `idx_audit_logs_user_id` ON `audit_logs` (`user_id`);
CREATE INDEX `idx_audit_logs_correlation_id` ON `audit_logs` (`correlation_id`);
CREATE INDEX `idx_audit_logs_entity` ON `audit_logs` (`entity_name`, `entity_id`);
CREATE INDEX `idx_audit_logs_created_at` ON `audit_logs` (`created_at` DESC);

-- ----------------------------------------------------------------------------
-- Indexes for fraud_alerts
-- ----------------------------------------------------------------------------
CREATE INDEX `idx_fraud_alerts_status_date` ON `fraud_alerts` (`review_status`, `created_at` DESC);
CREATE INDEX `idx_fraud_alerts_risk_level` ON `fraud_alerts` (`risk_level`);
CREATE INDEX `idx_fraud_alerts_transaction_id` ON `fraud_alerts` (`transaction_id`);

-- ----------------------------------------------------------------------------
-- Indexes for idempotency_keys
-- ----------------------------------------------------------------------------
CREATE INDEX `idx_idempotency_expires_at` ON `idempotency_keys` (`expires_at`);

-- ----------------------------------------------------------------------------
-- Indexes for payee_addresses
-- ----------------------------------------------------------------------------
CREATE INDEX `idx_payee_addresses_wallet_id` ON `payee_addresses` (`wallet_id`);
CREATE INDEX `idx_payee_addresses_customer_id` ON `payee_addresses` (`customer_id`);
CREATE INDEX `idx_payee_addresses_status` ON `payee_addresses` (`status`);

-- ----------------------------------------------------------------------------
-- Indexes for vaults, groups, wallet_locks, payment_requests, and disputes
-- ----------------------------------------------------------------------------
CREATE INDEX `idx_vaults_wallet_id` ON `vaults` (`wallet_id`);
CREATE INDEX `idx_group_members_group_id` ON `group_members` (`group_id`);
CREATE INDEX `idx_group_expenses_group_id` ON `group_expenses` (`group_id`);
CREATE INDEX `idx_wallet_locks_due` ON `wallet_locks` (`status`, `unlock_at`);
CREATE INDEX `idx_wallet_locks_wallet_id` ON `wallet_locks` (`wallet_id`, `status`);
CREATE INDEX `idx_payment_requests_status` ON `payment_requests` (`status`, `expires_at`);
CREATE INDEX `idx_disputes_status_txn` ON `disputes` (`status`, `transaction_id`);

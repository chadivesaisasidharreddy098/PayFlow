-- ============================================================================
-- PayFlow – FinTech Payment & Transaction Management API
-- Phase 2: MySQL Physical Database Schema Definition
-- Engine: MySQL 8.0+ / InnoDB
-- Collation: utf8mb4_unicode_ci
-- ============================================================================

-- Create database if not exists
CREATE DATABASE IF NOT EXISTS `payflow_db`
    CHARACTER SET utf8mb4
    COLLATE utf8mb4_unicode_ci;

USE `payflow_db`;

-- Set session parameters for strict SQL mode and foreign keys
SET FOREIGN_KEY_CHECKS = 0;

-- ----------------------------------------------------------------------------
-- 1. Table: users
-- Purpose: Primary authentication and identity credentials for all platform actors
-- ----------------------------------------------------------------------------
DROP TABLE IF EXISTS `users`;
CREATE TABLE `users` (
    `user_id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `username` VARCHAR(50) NOT NULL,
    `email` VARCHAR(120) NOT NULL,
    `password_hash` VARCHAR(255) NOT NULL,
    `role` ENUM('customer', 'merchant', 'compliance', 'CUSTOMER', 'MERCHANT', 'COMPLIANCE', 'ADMIN', 'SUPPORT_AGENT') NOT NULL DEFAULT 'customer',
    `status` ENUM('ACTIVE', 'SUSPENDED', 'LOCKED', 'DEACTIVATED') NOT NULL DEFAULT 'ACTIVE',
    `failed_login_attempts` INT UNSIGNED NOT NULL DEFAULT 0,
    `last_login_at` TIMESTAMP NULL DEFAULT NULL,
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT `PK_users` PRIMARY KEY (`user_id`),
    CONSTRAINT `UK_users_username` UNIQUE (`username`),
    CONSTRAINT `UK_users_email` UNIQUE (`email`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 2. Table: customers
-- Purpose: Profile attributes, contact details, and KYC status for end-users
-- ----------------------------------------------------------------------------
DROP TABLE IF EXISTS `customers`;
CREATE TABLE `customers` (
    `customer_id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `user_id` BIGINT UNSIGNED NOT NULL,
    `first_name` VARCHAR(60) NOT NULL,
    `last_name` VARCHAR(60) NOT NULL,
    `phone` VARCHAR(20) NOT NULL,
    `kyc_status` ENUM('PENDING', 'VERIFIED', 'REJECTED') NOT NULL DEFAULT 'PENDING',
    `kyc_document_type` VARCHAR(30) NULL DEFAULT NULL,
    `kyc_document_id` VARCHAR(50) NULL DEFAULT NULL,
    `address` TEXT NULL DEFAULT NULL,
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT `PK_customers` PRIMARY KEY (`customer_id`),
    CONSTRAINT `UK_customers_user_id` UNIQUE (`user_id`),
    CONSTRAINT `UK_customers_phone` UNIQUE (`phone`),
    CONSTRAINT `FK_customers_users` FOREIGN KEY (`user_id`)
        REFERENCES `users` (`user_id`)
        ON DELETE RESTRICT
        ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 3. Table: wallets
-- Purpose: Holds digital currency balances, account limits, and operational states
-- ----------------------------------------------------------------------------
DROP TABLE IF EXISTS `wallets`;
CREATE TABLE `wallets` (
    `wallet_id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `customer_id` BIGINT UNSIGNED NOT NULL,
    `wallet_number` VARCHAR(32) NOT NULL,
    `balance` DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
    `currency` VARCHAR(3) NOT NULL DEFAULT 'INR',
    `daily_limit` DECIMAL(15, 2) NOT NULL DEFAULT 100000.00,
    `status` ENUM('ACTIVE', 'FROZEN', 'BLOCKED', 'CLOSED') NOT NULL DEFAULT 'ACTIVE',
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT `PK_wallets` PRIMARY KEY (`wallet_id`),
    CONSTRAINT `UK_wallets_wallet_number` UNIQUE (`wallet_number`),
    CONSTRAINT `CHK_wallets_balance_non_negative` CHECK (`balance` >= 0.00),
    CONSTRAINT `CHK_wallets_daily_limit_positive` CHECK (`daily_limit` >= 0.00),
    CONSTRAINT `FK_wallets_customers` FOREIGN KEY (`customer_id`)
        REFERENCES `customers` (`customer_id`)
        ON DELETE RESTRICT
        ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 4. Table: transactions
-- Purpose: Immutable double-entry financial movement ledger
-- ----------------------------------------------------------------------------
DROP TABLE IF EXISTS `transactions`;
CREATE TABLE `transactions` (
    `transaction_id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `txn_ref` VARCHAR(64) NOT NULL,
    `wallet_id` BIGINT UNSIGNED NOT NULL,
    `type` ENUM('DEPOSIT', 'WITHDRAWAL', 'TRANSFER_DEBIT', 'TRANSFER_CREDIT', 'PAYMENT', 'REFUND', 'VAULT_ROUNDUP', 'LOCK_RELEASE') NOT NULL,
    `amount` DECIMAL(15, 2) NOT NULL,
    `fee` DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
    `currency` VARCHAR(3) NOT NULL DEFAULT 'INR',
    `status` ENUM('PENDING', 'PROCESSING', 'SUCCESS', 'FAILED', 'CANCELLED', 'REFUNDED') NOT NULL DEFAULT 'PENDING',
    `related_wallet_id` BIGINT UNSIGNED NULL DEFAULT NULL,
    `parent_transaction_id` BIGINT UNSIGNED NULL DEFAULT NULL,
    `description` VARCHAR(255) NULL DEFAULT NULL,
    `failure_reason` VARCHAR(255) NULL DEFAULT NULL,
    `prev_hash` CHAR(64) NOT NULL,
    `row_hash` CHAR(64) NOT NULL,
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT `PK_transactions` PRIMARY KEY (`transaction_id`),
    CONSTRAINT `UK_transactions_txn_ref` UNIQUE (`txn_ref`),
    CONSTRAINT `CHK_transactions_amount_positive` CHECK (`amount` > 0.00),
    CONSTRAINT `CHK_transactions_fee_non_negative` CHECK (`fee` >= 0.00),
    CONSTRAINT `FK_transactions_wallets` FOREIGN KEY (`wallet_id`)
        REFERENCES `wallets` (`wallet_id`)
        ON DELETE RESTRICT
        ON UPDATE CASCADE,
    CONSTRAINT `FK_transactions_related_wallets` FOREIGN KEY (`related_wallet_id`)
        REFERENCES `wallets` (`wallet_id`)
        ON DELETE RESTRICT
        ON UPDATE CASCADE,
    CONSTRAINT `FK_transactions_parent` FOREIGN KEY (`parent_transaction_id`)
        REFERENCES `transactions` (`transaction_id`)
        ON DELETE SET NULL
        ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 5. Table: payments
-- Purpose: Records merchant gateway charges, checkouts, and refund statuses
-- ----------------------------------------------------------------------------
DROP TABLE IF EXISTS `payments`;
CREATE TABLE `payments` (
    `payment_id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `payment_ref` VARCHAR(64) NOT NULL,
    `transaction_id` BIGINT UNSIGNED NOT NULL,
    `merchant_id` VARCHAR(64) NOT NULL,
    `order_id` VARCHAR(64) NOT NULL,
    `amount` DECIMAL(15, 2) NOT NULL,
    `refunded_amount` DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
    `payment_method` ENUM('WALLET', 'CARD', 'UPI', 'NETBANKING') NOT NULL DEFAULT 'WALLET',
    `gateway_name` VARCHAR(32) NOT NULL DEFAULT 'MOCK_GATEWAY',
    `gateway_ref` VARCHAR(128) NULL DEFAULT NULL,
    `status` ENUM('PENDING', 'SUCCESS', 'FAILED', 'REFUNDED', 'PENDING_RECONCILIATION') NOT NULL DEFAULT 'PENDING',
    `failure_reason` VARCHAR(255) NULL DEFAULT NULL,
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT `PK_payments` PRIMARY KEY (`payment_id`),
    CONSTRAINT `UK_payments_payment_ref` UNIQUE (`payment_ref`),
    CONSTRAINT `UK_payments_transaction_id` UNIQUE (`transaction_id`),
    CONSTRAINT `CHK_payments_amount_positive` CHECK (`amount` > 0.00),
    CONSTRAINT `CHK_payments_refunded_amount_valid` CHECK (`refunded_amount` >= 0.00 AND `refunded_amount` <= `amount`),
    CONSTRAINT `FK_payments_transactions` FOREIGN KEY (`transaction_id`)
        REFERENCES `transactions` (`transaction_id`)
        ON DELETE RESTRICT
        ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 6. Table: beneficiaries
-- Purpose: Stores trusted recipient accounts and P2P contacts saved by customers
-- ----------------------------------------------------------------------------
DROP TABLE IF EXISTS `beneficiaries`;
CREATE TABLE `beneficiaries` (
    `beneficiary_id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `customer_id` BIGINT UNSIGNED NOT NULL,
    `target_wallet_id` BIGINT UNSIGNED NOT NULL,
    `nickname` VARCHAR(60) NOT NULL,
    `status` ENUM('ACTIVE', 'INACTIVE') NOT NULL DEFAULT 'ACTIVE',
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT `PK_beneficiaries` PRIMARY KEY (`beneficiary_id`),
    CONSTRAINT `UK_beneficiaries_customer_target` UNIQUE (`customer_id`, `target_wallet_id`),
    CONSTRAINT `FK_beneficiaries_customers` FOREIGN KEY (`customer_id`)
        REFERENCES `customers` (`customer_id`)
        ON DELETE CASCADE
        ON UPDATE CASCADE,
    CONSTRAINT `FK_beneficiaries_wallets` FOREIGN KEY (`target_wallet_id`)
        REFERENCES `wallets` (`wallet_id`)
        ON DELETE RESTRICT
        ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 7. Table: notifications
-- Purpose: Multi-channel notifications dispatched to customers
-- ----------------------------------------------------------------------------
DROP TABLE IF EXISTS `notifications`;
CREATE TABLE `notifications` (
    `notification_id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `customer_id` BIGINT UNSIGNED NOT NULL,
    `channel` ENUM('SMS', 'EMAIL', 'IN_APP', 'PUSH') NOT NULL,
    `recipient` VARCHAR(120) NOT NULL,
    `title` VARCHAR(120) NOT NULL,
    `message` TEXT NOT NULL,
    `status` ENUM('PENDING', 'SENT', 'FAILED', 'READ') NOT NULL DEFAULT 'PENDING',
    `sent_at` TIMESTAMP NULL DEFAULT NULL,
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT `PK_notifications` PRIMARY KEY (`notification_id`),
    CONSTRAINT `FK_notifications_customers` FOREIGN KEY (`customer_id`)
        REFERENCES `customers` (`customer_id`)
        ON DELETE CASCADE
        ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 8. Table: audit_logs
-- Purpose: Immutable compliance audit log for user actions and admin operations
-- ----------------------------------------------------------------------------
DROP TABLE IF EXISTS `audit_logs`;
CREATE TABLE `audit_logs` (
    `audit_id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `user_id` BIGINT UNSIGNED NULL DEFAULT NULL,
    `action` VARCHAR(64) NOT NULL,
    `entity_name` VARCHAR(32) NOT NULL,
    `entity_id` VARCHAR(64) NOT NULL,
    `ip_address` VARCHAR(45) NOT NULL,
    `user_agent` VARCHAR(255) NULL DEFAULT NULL,
    `correlation_id` VARCHAR(64) NOT NULL,
    `details` JSON NULL DEFAULT NULL,
    `status` ENUM('SUCCESS', 'FAILURE') NOT NULL DEFAULT 'SUCCESS',
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT `PK_audit_logs` PRIMARY KEY (`audit_id`),
    CONSTRAINT `FK_audit_users` FOREIGN KEY (`user_id`)
        REFERENCES `users` (`user_id`)
        ON DELETE SET NULL
        ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 9. Table: fraud_alerts
-- Purpose: Records transactions flagged or rejected by the rule-based fraud engine
-- ----------------------------------------------------------------------------
DROP TABLE IF EXISTS `fraud_alerts`;
CREATE TABLE `fraud_alerts` (
    `alert_id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `transaction_id` BIGINT UNSIGNED NOT NULL,
    `rule_code` VARCHAR(32) NOT NULL,
    `risk_level` ENUM('LOW', 'MEDIUM', 'HIGH', 'CRITICAL') NOT NULL,
    `score` DECIMAL(5, 2) NOT NULL DEFAULT 0.00,
    `decision` ENUM('NORMAL', 'SUSPICIOUS', 'REJECTED') NOT NULL,
    `reason` VARCHAR(255) NOT NULL,
    `review_status` ENUM('FLAGGED', 'UNDER_REVIEW', 'CLEARED', 'CONFIRMED_FRAUD') NOT NULL DEFAULT 'FLAGGED',
    `reviewed_by` BIGINT UNSIGNED NULL DEFAULT NULL,
    `reviewed_at` TIMESTAMP NULL DEFAULT NULL,
    `reviewer_notes` TEXT NULL DEFAULT NULL,
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT `PK_fraud_alerts` PRIMARY KEY (`alert_id`),
    CONSTRAINT `FK_fraud_transactions` FOREIGN KEY (`transaction_id`)
        REFERENCES `transactions` (`transaction_id`)
        ON DELETE RESTRICT
        ON UPDATE CASCADE,
    CONSTRAINT `FK_fraud_admin` FOREIGN KEY (`reviewed_by`)
        REFERENCES `users` (`user_id`)
        ON DELETE SET NULL
        ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 10. Table: idempotency_keys
-- Purpose: Stores HTTP responses for Idempotency-Key replay protection (24h TTL)
-- ----------------------------------------------------------------------------
DROP TABLE IF EXISTS `idempotency_keys`;
CREATE TABLE `idempotency_keys` (
    `idempotency_id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `idempotency_key` VARCHAR(128) NOT NULL,
    `user_id` BIGINT UNSIGNED NOT NULL,
    `method` VARCHAR(10) NOT NULL,
    `path` VARCHAR(255) NOT NULL,
    `request_hash` CHAR(64) NOT NULL,
    `status_code` INT NOT NULL,
    `response_body` LONGTEXT NOT NULL,
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    `expires_at` TIMESTAMP NOT NULL,
    CONSTRAINT `PK_idempotency_keys` PRIMARY KEY (`idempotency_id`),
    CONSTRAINT `UK_idempotency_scope` UNIQUE (`idempotency_key`, `user_id`, `method`, `path`),
    CONSTRAINT `FK_idempotency_users` FOREIGN KEY (`user_id`)
        REFERENCES `users` (`user_id`)
        ON DELETE CASCADE
        ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 11. Table: payee_addresses
-- Purpose: Virtual Payment Addresses (name@payflow) mapped to wallets & GST metadata
-- ----------------------------------------------------------------------------
DROP TABLE IF EXISTS `payee_addresses`;
CREATE TABLE `payee_addresses` (
    `address_id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `vpa` VARCHAR(128) NOT NULL,
    `wallet_id` BIGINT UNSIGNED NOT NULL,
    `customer_id` BIGINT UNSIGNED NULL DEFAULT NULL,
    `display_name` VARCHAR(128) NOT NULL,
    `entity_type` ENUM('CUSTOMER', 'MERCHANT') NOT NULL DEFAULT 'CUSTOMER',
    `gstin` VARCHAR(15) NULL DEFAULT NULL,
    `state_code` CHAR(2) NOT NULL DEFAULT '36',
    `status` ENUM('ACTIVE', 'INACTIVE') NOT NULL DEFAULT 'ACTIVE',
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT `PK_payee_addresses` PRIMARY KEY (`address_id`),
    CONSTRAINT `UK_payee_addresses_vpa` UNIQUE (`vpa`),
    CONSTRAINT `FK_payee_addresses_wallet` FOREIGN KEY (`wallet_id`)
        REFERENCES `wallets` (`wallet_id`)
        ON DELETE RESTRICT
        ON UPDATE CASCADE,
    CONSTRAINT `FK_payee_addresses_customer` FOREIGN KEY (`customer_id`)
        REFERENCES `customers` (`customer_id`)
        ON DELETE SET NULL
        ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 12. Table: vaults (Round-up savings vaults)
-- ----------------------------------------------------------------------------
DROP TABLE IF EXISTS `vaults`;
CREATE TABLE `vaults` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `wallet_id` BIGINT UNSIGNED NOT NULL,
    `goal_amount` DECIMAL(15, 2) NOT NULL,
    `saved_amount` DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
    `currency` VARCHAR(3) NOT NULL DEFAULT 'INR',
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT `PK_vaults` PRIMARY KEY (`id`),
    CONSTRAINT `CHK_vaults_goal_positive` CHECK (`goal_amount` > 0.00),
    CONSTRAINT `CHK_vaults_saved_non_negative` CHECK (`saved_amount` >= 0.00),
    CONSTRAINT `FK_vaults_wallet` FOREIGN KEY (`wallet_id`)
        REFERENCES `wallets` (`wallet_id`)
        ON DELETE RESTRICT
        ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 13. Tables: groups, group_members, group_expenses, group_expense_shares
-- ----------------------------------------------------------------------------
DROP TABLE IF EXISTS `group_expense_shares`;
DROP TABLE IF EXISTS `group_expenses`;
DROP TABLE IF EXISTS `group_members`;
DROP TABLE IF EXISTS `groups`;

CREATE TABLE `groups` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `name` VARCHAR(128) NOT NULL,
    `created_by_user_id` BIGINT UNSIGNED NOT NULL,
    `currency` VARCHAR(3) NOT NULL DEFAULT 'INR',
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT `PK_groups` PRIMARY KEY (`id`),
    CONSTRAINT `FK_groups_creator` FOREIGN KEY (`created_by_user_id`)
        REFERENCES `users` (`user_id`)
        ON DELETE RESTRICT
        ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `group_members` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `group_id` BIGINT UNSIGNED NOT NULL,
    `customer_id` BIGINT UNSIGNED NULL DEFAULT NULL,
    `display_name` VARCHAR(128) NOT NULL,
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT `PK_group_members` PRIMARY KEY (`id`),
    CONSTRAINT `FK_group_members_group` FOREIGN KEY (`group_id`)
        REFERENCES `groups` (`id`)
        ON DELETE CASCADE
        ON UPDATE CASCADE,
    CONSTRAINT `FK_group_members_customer` FOREIGN KEY (`customer_id`)
        REFERENCES `customers` (`customer_id`)
        ON DELETE SET NULL
        ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `group_expenses` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `group_id` BIGINT UNSIGNED NOT NULL,
    `paid_by_member_id` BIGINT UNSIGNED NOT NULL,
    `description` VARCHAR(255) NOT NULL,
    `total_amount` DECIMAL(15, 2) NOT NULL,
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT `PK_group_expenses` PRIMARY KEY (`id`),
    CONSTRAINT `CHK_group_expenses_positive` CHECK (`total_amount` > 0.00),
    CONSTRAINT `FK_group_expenses_group` FOREIGN KEY (`group_id`)
        REFERENCES `groups` (`id`)
        ON DELETE CASCADE
        ON UPDATE CASCADE,
    CONSTRAINT `FK_group_expenses_payer` FOREIGN KEY (`paid_by_member_id`)
        REFERENCES `group_members` (`id`)
        ON DELETE RESTRICT
        ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `group_expense_shares` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `expense_id` BIGINT UNSIGNED NOT NULL,
    `member_id` BIGINT UNSIGNED NOT NULL,
    `share_amount` DECIMAL(15, 2) NOT NULL,
    CONSTRAINT `PK_group_expense_shares` PRIMARY KEY (`id`),
    CONSTRAINT `CHK_group_share_non_negative` CHECK (`share_amount` >= 0.00),
    CONSTRAINT `FK_group_shares_expense` FOREIGN KEY (`expense_id`)
        REFERENCES `group_expenses` (`id`)
        ON DELETE CASCADE
        ON UPDATE CASCADE,
    CONSTRAINT `FK_group_shares_member` FOREIGN KEY (`member_id`)
        REFERENCES `group_members` (`id`)
        ON DELETE CASCADE
        ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 14. Table: wallet_locks (Time-locked & goal-locked funds)
-- ----------------------------------------------------------------------------
DROP TABLE IF EXISTS `wallet_locks`;
CREATE TABLE `wallet_locks` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `wallet_id` BIGINT UNSIGNED NOT NULL,
    `amount` DECIMAL(15, 2) NOT NULL,
    `unlock_at` TIMESTAMP NULL DEFAULT NULL,
    `unlock_on_goal_id` BIGINT UNSIGNED NULL DEFAULT NULL,
    `status` ENUM('LOCKED', 'UNLOCKED', 'CANCELLED') NOT NULL DEFAULT 'LOCKED',
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    `unlocked_at` TIMESTAMP NULL DEFAULT NULL,
    CONSTRAINT `PK_wallet_locks` PRIMARY KEY (`id`),
    CONSTRAINT `CHK_wallet_locks_positive` CHECK (`amount` > 0.00),
    CONSTRAINT `FK_wallet_locks_wallet` FOREIGN KEY (`wallet_id`)
        REFERENCES `wallets` (`wallet_id`)
        ON DELETE RESTRICT
        ON UPDATE CASCADE,
    CONSTRAINT `FK_wallet_locks_vault` FOREIGN KEY (`unlock_on_goal_id`)
        REFERENCES `vaults` (`id`)
        ON DELETE SET NULL
        ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 15. Tables: payment_requests & payment_request_payments
-- ----------------------------------------------------------------------------
DROP TABLE IF EXISTS `payment_request_payments`;
DROP TABLE IF EXISTS `payment_requests`;

CREATE TABLE `payment_requests` (
    `id` VARCHAR(64) NOT NULL,
    `creator_wallet_id` BIGINT UNSIGNED NOT NULL,
    `amount` DECIMAL(15, 2) NOT NULL,
    `currency` VARCHAR(3) NOT NULL DEFAULT 'INR',
    `description` VARCHAR(255) NULL DEFAULT NULL,
    `expires_at` TIMESTAMP NULL DEFAULT NULL,
    `max_uses` INT UNSIGNED NOT NULL DEFAULT 1,
    `uses` INT UNSIGNED NOT NULL DEFAULT 0,
    `status` ENUM('ACTIVE', 'PAID', 'EXPIRED', 'EXHAUSTED') NOT NULL DEFAULT 'ACTIVE',
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT `PK_payment_requests` PRIMARY KEY (`id`),
    CONSTRAINT `CHK_payment_requests_amount` CHECK (`amount` > 0.00),
    CONSTRAINT `FK_payment_requests_wallet` FOREIGN KEY (`creator_wallet_id`)
        REFERENCES `wallets` (`wallet_id`)
        ON DELETE RESTRICT
        ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `payment_request_payments` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `request_id` VARCHAR(64) NOT NULL,
    `payer_wallet_id` BIGINT UNSIGNED NOT NULL,
    `payer_customer_id` BIGINT UNSIGNED NULL DEFAULT NULL,
    `transaction_id` BIGINT UNSIGNED NOT NULL,
    `amount` DECIMAL(15, 2) NOT NULL,
    `paid_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT `PK_payment_request_payments` PRIMARY KEY (`id`),
    CONSTRAINT `FK_prp_request` FOREIGN KEY (`request_id`)
        REFERENCES `payment_requests` (`id`)
        ON DELETE CASCADE
        ON UPDATE CASCADE,
    CONSTRAINT `FK_prp_payer_wallet` FOREIGN KEY (`payer_wallet_id`)
        REFERENCES `wallets` (`wallet_id`)
        ON DELETE RESTRICT
        ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 16. Table: disputes (Dispute resolution workflow)
-- ----------------------------------------------------------------------------
DROP TABLE IF EXISTS `disputes`;
CREATE TABLE `disputes` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `transaction_id` BIGINT UNSIGNED NOT NULL,
    `opened_by_user_id` BIGINT UNSIGNED NOT NULL,
    `reason` VARCHAR(255) NOT NULL,
    `status` ENUM('completed', 'disputed', 'under_review', 'refunded', 'rejected') NOT NULL DEFAULT 'completed',
    `resolution_notes` TEXT NULL DEFAULT NULL,
    `resolved_by_user_id` BIGINT UNSIGNED NULL DEFAULT NULL,
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT `PK_disputes` PRIMARY KEY (`id`),
    CONSTRAINT `FK_disputes_transaction` FOREIGN KEY (`transaction_id`)
        REFERENCES `transactions` (`transaction_id`)
        ON DELETE RESTRICT
        ON UPDATE CASCADE,
    CONSTRAINT `FK_disputes_opener` FOREIGN KEY (`opened_by_user_id`)
        REFERENCES `users` (`user_id`)
        ON DELETE RESTRICT
        ON UPDATE CASCADE,
    CONSTRAINT `FK_disputes_resolver` FOREIGN KEY (`resolved_by_user_id`)
        REFERENCES `users` (`user_id`)
        ON DELETE SET NULL
        ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET FOREIGN_KEY_CHECKS = 1;

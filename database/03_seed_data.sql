-- ============================================================================
-- PayFlow – FinTech Payment & Transaction Management API
-- Phase 2: Comprehensive Seed Data & Test Fixtures
-- Password for all test users: 'Password#2026'
-- BCrypt Hash (Cost 12): $2a$12$K1rS2B6N4/Z0i1s4E2fO6ee4pG9eH2WvK8M5yT1aB0dE3fG6hI7jK
-- ============================================================================

USE `payflow_db`;

SET FOREIGN_KEY_CHECKS = 0;

-- ----------------------------------------------------------------------------
-- 1. Seed: users
-- ----------------------------------------------------------------------------
INSERT INTO `users` (`user_id`, `username`, `email`, `password_hash`, `role`, `status`, `created_at`) VALUES
(1, 'compliance_officer', 'compliance@payflow.com', '$2a$12$K1rS2B6N4/Z0i1s4E2fO6ee4pG9eH2WvK8M5yT1aB0dE3fG6hI7jK', 'compliance', 'ACTIVE', '2026-10-01 10:00:00'),
(2, 'merchant_aws', 'merchant@aws.example.com', '$2a$12$K1rS2B6N4/Z0i1s4E2fO6ee4pG9eH2WvK8M5yT1aB0dE3fG6hI7jK', 'merchant', 'ACTIVE', '2026-10-01 10:00:00'),
(3, 'saisasidhar', 'sasidhar@example.com', '$2a$12$K1rS2B6N4/Z0i1s4E2fO6ee4pG9eH2WvK8M5yT1aB0dE3fG6hI7jK', 'customer', 'ACTIVE', '2026-10-01 10:30:00'),
(4, 'priyasharma', 'priya@example.com', '$2a$12$K1rS2B6N4/Z0i1s4E2fO6ee4pG9eH2WvK8M5yT1aB0dE3fG6hI7jK', 'customer', 'ACTIVE', '2026-10-01 11:00:00'),
(5, 'rahulverma', 'rahul@example.com', '$2a$12$K1rS2B6N4/Z0i1s4E2fO6ee4pG9eH2WvK8M5yT1aB0dE3fG6hI7jK', 'customer', 'ACTIVE', '2026-10-01 11:30:00');

-- ----------------------------------------------------------------------------
-- 2. Seed: customers
-- ----------------------------------------------------------------------------
INSERT INTO `customers` (`customer_id`, `user_id`, `first_name`, `last_name`, `phone`, `kyc_status`, `kyc_document_type`, `kyc_document_id`, `address`, `created_at`) VALUES
(101, 3, 'Sai', 'Sasidhar', '+919876543210', 'VERIFIED', 'AADHAAR', 'XXXX-XXXX-9123', 'Flat 402, HighTech City, Hyderabad, Telangana 500081', '2026-10-01 10:30:00'),
(102, 4, 'Priya', 'Sharma', '+919876543211', 'VERIFIED', 'PAN', 'ABCPS1234F', 'B-12, Indiranagar, Bengaluru, Karnataka 560038', '2026-10-01 11:00:00'),
(103, 5, 'Rahul', 'Verma', '+919876543212', 'PENDING', 'PASSPORT', 'Z9876543', '104, Marine Drive, Mumbai, Maharashtra 400020', '2026-10-01 11:30:00');

-- ----------------------------------------------------------------------------
-- 3. Seed: wallets
-- ----------------------------------------------------------------------------
INSERT INTO `wallets` (`wallet_id`, `customer_id`, `wallet_number`, `balance`, `currency`, `daily_limit`, `status`, `created_at`) VALUES
(201, 101, 'WLT-IN-20261001-0001', 50000.00, 'INR', 100000.00, 'ACTIVE', '2026-10-01 10:35:00'),
(202, 102, 'WLT-IN-20261001-0002', 25000.00, 'INR', 100000.00, 'ACTIVE', '2026-10-01 11:05:00'),
(203, 103, 'WLT-IN-20261001-0003', 10000.00, 'INR', 50000.00, 'BLOCKED', '2026-10-01 11:35:00');

-- ----------------------------------------------------------------------------
-- 4. Seed: beneficiaries
-- ----------------------------------------------------------------------------
INSERT INTO `beneficiaries` (`beneficiary_id`, `customer_id`, `target_wallet_id`, `nickname`, `status`, `created_at`) VALUES
(1, 101, 202, 'Priya - Colleague', 'ACTIVE', '2026-10-02 14:00:00'),
(2, 102, 201, 'Sai Sasidhar', 'ACTIVE', '2026-10-02 14:30:00');

-- ----------------------------------------------------------------------------
-- 5. Seed: transactions
-- ----------------------------------------------------------------------------
INSERT INTO `transactions` (`transaction_id`, `txn_ref`, `wallet_id`, `type`, `amount`, `fee`, `currency`, `status`, `related_wallet_id`, `description`, `prev_hash`, `row_hash`, `created_at`) VALUES
-- Deposit into Wallet 201
(1001, 'TXN-20261002-DEP01', 201, 'DEPOSIT', 50000.00, 0.00, 'INR', 'SUCCESS', NULL, 'Initial wallet funding via UPI', '0000000000000000000000000000000000000000000000000000000000000000', 'a638218bdcb186db0aa4e9df4cc5a76a3007e114d9cddd0ce4b76bbfe551443d', '2026-10-02 12:00:00'),

-- Deposit into Wallet 202
(1002, 'TXN-20261002-DEP02', 202, 'DEPOSIT', 25000.00, 0.00, 'INR', 'SUCCESS', NULL, 'Initial wallet funding via NetBanking', 'a638218bdcb186db0aa4e9df4cc5a76a3007e114d9cddd0ce4b76bbfe551443d', 'b30981ec7a2e18a0ec4ae77c67b7f67818b34edbda28c6e5425a2357bca51711', '2026-10-02 12:15:00'),

-- P2P Transfer from 201 to 202
(1003, 'TXN-20261003-XFER-DEBIT', 201, 'TRANSFER_DEBIT', 2000.00, 0.00, 'INR', 'SUCCESS', 202, 'Transfer to Priya Sharma', 'b30981ec7a2e18a0ec4ae77c67b7f67818b34edbda28c6e5425a2357bca51711', '6595b1eef84ed7c227dfee1280a835a02c6597abb73325417533f7e326ec11d7', '2026-10-03 15:30:00'),
(1004, 'TXN-20261003-XFER-CREDIT', 202, 'TRANSFER_CREDIT', 2000.00, 0.00, 'INR', 'SUCCESS', 201, 'Transfer from Sai Sasidhar', '6595b1eef84ed7c227dfee1280a835a02c6597abb73325417533f7e326ec11d7', '87502825f4ac6c72e0918257bcfe68f804ff2306e1a9de16ad056a2ff2c9aabd', '2026-10-03 15:30:00'),

-- Merchant Payment from Wallet 201
(1005, 'TXN-20261004-PAY01', 201, 'PAYMENT', 3499.00, 0.00, 'INR', 'SUCCESS', NULL, 'Payment for Amazon Order ORD-8821948', '87502825f4ac6c72e0918257bcfe68f804ff2306e1a9de16ad056a2ff2c9aabd', '83cdde3f001ecd14c3cfc2495856b6408d5c4dd01143d7c7d0dfa2b70595839d', '2026-10-04 18:00:00'),

-- High-Value Transaction Flagged for Review
(1006, 'TXN-20261005-HIGH01', 201, 'TRANSFER_DEBIT', 150000.00, 0.00, 'INR', 'PROCESSING', 202, 'High value asset purchase', '83cdde3f001ecd14c3cfc2495856b6408d5c4dd01143d7c7d0dfa2b70595839d', '655e3712784eb6b8b83222b8328bc81588e396b7f658e7a99e840853c6883c51', '2026-10-05 09:00:00');

-- ----------------------------------------------------------------------------
-- 6. Seed: payments
-- ----------------------------------------------------------------------------
INSERT INTO `payments` (`payment_id`, `payment_ref`, `transaction_id`, `merchant_id`, `order_id`, `amount`, `refunded_amount`, `payment_method`, `gateway_name`, `gateway_ref`, `status`, `created_at`) VALUES
(501, 'PAY-20261004-001', 1005, 'MERCHANT-AMAZON-01', 'ORD-8821948', 3499.00, 0.00, 'WALLET', 'MOCK_GATEWAY', 'GW-MOCK-991823', 'SUCCESS', '2026-10-04 18:00:00');

-- ----------------------------------------------------------------------------
-- 7. Seed: notifications
-- ----------------------------------------------------------------------------
INSERT INTO `notifications` (`notification_id`, `customer_id`, `channel`, `recipient`, `title`, `message`, `status`, `sent_at`, `created_at`) VALUES
(1, 101, 'SMS', '+919876543210', 'Deposit Successful', 'Your PayFlow wallet has been credited with INR 50,000.00. Ref: TXN-20261002-DEP01.', 'SENT', '2026-10-02 12:00:05', '2026-10-02 12:00:00'),
(2, 101, 'EMAIL', 'sasidhar@example.com', 'Payment Receipt', 'Payment of INR 3,499.00 to MERCHANT-AMAZON-01 was successful. Order ID: ORD-8821948.', 'SENT', '2026-10-04 18:00:05', '2026-10-04 18:00:00');

-- ----------------------------------------------------------------------------
-- 8. Seed: fraud_alerts
-- ----------------------------------------------------------------------------
INSERT INTO `fraud_alerts` (`alert_id`, `transaction_id`, `rule_code`, `risk_level`, `score`, `decision`, `reason`, `review_status`, `reviewed_by`, `created_at`) VALUES
(1, 1006, 'RULE_HIGH_AMOUNT', 'HIGH', 85.00, 'SUSPICIOUS', 'Transaction amount 150,000.00 INR exceeds threshold 100,000.00 INR', 'FLAGGED', NULL, '2026-10-05 09:00:02');

-- ----------------------------------------------------------------------------
-- 9. Seed: audit_logs
-- ----------------------------------------------------------------------------
INSERT INTO `audit_logs` (`audit_id`, `user_id`, `action`, `entity_name`, `entity_id`, `ip_address`, `user_agent`, `correlation_id`, `details`, `status`, `created_at`) VALUES
(1, 1, 'SYSTEM_INIT', 'system', '0', '127.0.0.1', 'Migration Script', 'c0000000-0000-0000-0000-000000000001', '{"event": "DATABASE_INITIALIZATION"}', 'SUCCESS', '2026-10-01 09:00:00'),
(2, 3, 'LOGIN_SUCCESS', 'users', '3', '103.21.144.12', 'Mozilla/5.0 Mobile', 'c0000000-0000-0000-0000-000000000002', '{"method": "PASSWORD"}', 'SUCCESS', '2026-10-02 11:55:00'),
(3, 1, 'WALLET_STATUS_UPDATED', 'wallets', '203', '10.0.0.5', 'Admin Dashboard', 'c0000000-0000-0000-0000-000000000003', '{"previous": "ACTIVE", "new": "BLOCKED", "reason": "KYC Document Verification Failed"}', 'SUCCESS', '2026-10-02 16:00:00');

-- ----------------------------------------------------------------------------
-- 10. Seed: payee_addresses
-- ----------------------------------------------------------------------------
INSERT INTO `payee_addresses` (`address_id`, `vpa`, `wallet_id`, `customer_id`, `display_name`, `entity_type`, `gstin`, `state_code`, `status`, `created_at`) VALUES
(1, 'sai@payflow', 201, 101, 'Sai Sasidhar', 'CUSTOMER', NULL, '36', 'ACTIVE', '2026-10-01 10:40:00'),
(2, 'priya@payflow', 202, 102, 'Priya Sharma', 'CUSTOMER', NULL, '29', 'ACTIVE', '2026-10-01 11:10:00'),
(3, 'rahul@payflow', 203, 103, 'Rahul Verma', 'CUSTOMER', NULL, '27', 'INACTIVE', '2026-10-01 11:40:00'),
(4, 'aws@payflow', 200, 100, 'AWS Cloud Infrastructure', 'MERCHANT', '29AABCA1234D1Z5', '29', 'ACTIVE', '2026-10-01 12:00:00'),
(5, 'payflow@payflow', 200, 100, 'PayFlow Treasury', 'MERCHANT', '36AABCP9999K1Z2', '36', 'ACTIVE', '2026-10-01 12:05:00');

SET FOREIGN_KEY_CHECKS = 1;

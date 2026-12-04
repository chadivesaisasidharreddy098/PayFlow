-- ============================================================================
-- PayFlow – FinTech Payment & Transaction Management API
-- Phase 2: Analytical Views & Stored Procedures
-- ============================================================================

USE `payflow_db`;

-- ----------------------------------------------------------------------------
-- View 1: v_customer_wallet_overview
-- Consolidates customer profiles with their digital wallets and balances
-- ----------------------------------------------------------------------------
DROP VIEW IF EXISTS `v_customer_wallet_overview`;
CREATE VIEW `v_customer_wallet_overview` AS
SELECT 
    c.customer_id,
    u.user_id,
    u.username,
    u.email,
    CONCAT(c.first_name, ' ', c.last_name) AS full_name,
    c.phone,
    c.kyc_status,
    w.wallet_id,
    w.wallet_number,
    w.balance,
    w.currency,
    w.daily_limit,
    w.status AS wallet_status,
    w.created_at AS wallet_created_at
FROM `customers` c
JOIN `users` u ON c.user_id = u.user_id
LEFT JOIN `wallets` w ON c.customer_id = w.customer_id;

-- ----------------------------------------------------------------------------
-- View 2: v_transaction_statement
-- Detailed transaction statement with counterparty and payment information
-- ----------------------------------------------------------------------------
DROP VIEW IF EXISTS `v_transaction_statement`;
CREATE VIEW `v_transaction_statement` AS
SELECT 
    t.transaction_id,
    t.txn_ref,
    t.wallet_id,
    w.customer_id,
    CONCAT(c.first_name, ' ', c.last_name) AS customer_name,
    t.type,
    t.amount,
    t.fee,
    t.currency,
    t.status,
    t.related_wallet_id,
    t.description,
    p.merchant_id,
    p.order_id,
    p.payment_method,
    p.gateway_ref,
    t.created_at
FROM `transactions` t
JOIN `wallets` w ON t.wallet_id = w.wallet_id
JOIN `customers` c ON w.customer_id = c.customer_id
LEFT JOIN `payments` p ON t.transaction_id = p.transaction_id;

-- ----------------------------------------------------------------------------
-- View 3: v_fraud_alert_queue
-- Queue for Compliance and Administrators to triage flagged transactions
-- ----------------------------------------------------------------------------
DROP VIEW IF EXISTS `v_fraud_alert_queue`;
CREATE VIEW `v_fraud_alert_queue` AS
SELECT 
    fa.alert_id,
    fa.transaction_id,
    t.txn_ref,
    t.wallet_id,
    w.customer_id,
    CONCAT(c.first_name, ' ', c.last_name) AS customer_name,
    t.amount,
    t.type AS transaction_type,
    fa.rule_code,
    fa.risk_level,
    fa.score,
    fa.decision,
    fa.reason,
    fa.review_status,
    fa.created_at AS flagged_at,
    fa.reviewed_at,
    admin_u.username AS reviewer_username
FROM `fraud_alerts` fa
JOIN `transactions` t ON fa.transaction_id = t.transaction_id
JOIN `wallets` w ON t.wallet_id = w.wallet_id
JOIN `customers` c ON w.customer_id = c.customer_id
LEFT JOIN `users` admin_u ON fa.reviewed_by = admin_u.user_id;

-- ----------------------------------------------------------------------------
-- Stored Procedure: sp_execute_p2p_transfer
-- Atomic stored procedure executing P2P wallet transfer with deadlock prevention
-- ----------------------------------------------------------------------------
DELIMITER $$

DROP PROCEDURE IF EXISTS `sp_execute_p2p_transfer`$$
CREATE PROCEDURE `sp_execute_p2p_transfer`(
    IN  p_sender_wallet_id   BIGINT UNSIGNED,
    IN  p_receiver_wallet_id BIGINT UNSIGNED,
    IN  p_amount             DECIMAL(15, 2),
    IN  p_note               VARCHAR(255),
    OUT p_out_status         VARCHAR(32),
    OUT p_out_message        VARCHAR(255),
    OUT p_out_txn_ref        VARCHAR(64)
)
proc_label: BEGIN
    DECLARE v_sender_balance    DECIMAL(15, 2);
    DECLARE v_sender_limit      DECIMAL(15, 2);
    DECLARE v_spent_today       DECIMAL(15, 2) DEFAULT 0.00;
    DECLARE v_sender_status     VARCHAR(32);
    DECLARE v_receiver_status   VARCHAR(32);
    DECLARE v_sender_txn_ref    VARCHAR(64);
    DECLARE v_receiver_txn_ref  VARCHAR(64);
    DECLARE v_debit_txn_id      BIGINT UNSIGNED;
    DECLARE v_credit_txn_id     BIGINT UNSIGNED;
    DECLARE v_created_at        DATETIME;
    DECLARE v_prev_hash         CHAR(64);
    DECLARE v_debit_row_hash    CHAR(64);
    DECLARE v_credit_row_hash   CHAR(64);
    DECLARE v_first_lock_id     BIGINT UNSIGNED;
    DECLARE v_second_lock_id    BIGINT UNSIGNED;
    DECLARE v_lock1_balance     DECIMAL(15, 2);
    DECLARE v_lock1_limit       DECIMAL(15, 2);
    DECLARE v_lock1_status      VARCHAR(32);
    DECLARE v_lock2_balance     DECIMAL(15, 2);
    DECLARE v_lock2_limit       DECIMAL(15, 2);
    DECLARE v_lock2_status      VARCHAR(32);

    -- Error handler for unexpected SQL exceptions
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        ROLLBACK;
        SET p_out_status = 'ERROR';
        SET p_out_message = 'Internal database exception during transfer execution';
        SET p_out_txn_ref = NULL;
    END;

    -- Basic input validation
    IF p_amount <= 0 THEN
        SET p_out_status = 'INVALID_AMOUNT';
        SET p_out_message = 'Transfer amount must be strictly greater than zero';
        SET p_out_txn_ref = NULL;
        LEAVE proc_label;
    END IF;

    IF p_sender_wallet_id = p_receiver_wallet_id THEN
        SET p_out_status = 'SELF_TRANSFER_PROHIBITED';
        SET p_out_message = 'Sender and receiver wallets cannot be identical';
        SET p_out_txn_ref = NULL;
        LEAVE proc_label;
    END IF;

    -- Deterministic ascending lock order to prevent deadlock
    IF p_sender_wallet_id < p_receiver_wallet_id THEN
        SET v_first_lock_id = p_sender_wallet_id;
        SET v_second_lock_id = p_receiver_wallet_id;
    ELSE
        SET v_first_lock_id = p_receiver_wallet_id;
        SET v_second_lock_id = p_sender_wallet_id;
    END IF;

    START TRANSACTION;

    -- Acquire row locks strictly in ascending wallet_id order
    SELECT balance, daily_limit, status
    INTO v_lock1_balance, v_lock1_limit, v_lock1_status
    FROM `wallets`
    WHERE `wallet_id` = v_first_lock_id
    FOR UPDATE;

    SELECT balance, daily_limit, status
    INTO v_lock2_balance, v_lock2_limit, v_lock2_status
    FROM `wallets`
    WHERE `wallet_id` = v_second_lock_id
    FOR UPDATE;

    IF p_sender_wallet_id < p_receiver_wallet_id THEN
        SET v_sender_balance = v_lock1_balance;
        SET v_sender_limit   = v_lock1_limit;
        SET v_sender_status  = v_lock1_status;
        SET v_receiver_status = v_lock2_status;
    ELSE
        SET v_sender_balance = v_lock2_balance;
        SET v_sender_limit   = v_lock2_limit;
        SET v_sender_status  = v_lock2_status;
        SET v_receiver_status = v_lock1_status;
    END IF;

    -- Validate sender wallet exists and is active
    IF v_sender_status IS NULL THEN
        ROLLBACK;
        SET p_out_status = 'SENDER_NOT_FOUND';
        SET p_out_message = 'Sender wallet does not exist';
        LEAVE proc_label;
    ELSEIF v_sender_status != 'ACTIVE' THEN
        ROLLBACK;
        SET p_out_status = 'SENDER_SUSPENDED';
        SET p_out_message = CONCAT('Sender wallet is not active. Status: ', v_sender_status);
        LEAVE proc_label;
    END IF;

    -- Validate receiver wallet exists and is active
    IF v_receiver_status IS NULL THEN
        ROLLBACK;
        SET p_out_status = 'RECEIVER_NOT_FOUND';
        SET p_out_message = 'Receiver wallet does not exist';
        LEAVE proc_label;
    ELSEIF v_receiver_status != 'ACTIVE' THEN
        ROLLBACK;
        SET p_out_status = 'RECEIVER_SUSPENDED';
        SET p_out_message = CONCAT('Receiver wallet is not active. Status: ', v_receiver_status);
        LEAVE proc_label;
    END IF;

    -- Verify sufficient funds
    IF v_sender_balance < p_amount THEN
        ROLLBACK;
        SET p_out_status = 'INSUFFICIENT_BALANCE';
        SET p_out_message = 'Insufficient funds in sender wallet';
        LEAVE proc_label;
    END IF;

    -- Verify daily debit limit
    SELECT COALESCE(SUM(amount), 0.00) INTO v_spent_today
    FROM `transactions`
    WHERE `wallet_id` = p_sender_wallet_id
      AND `type` IN ('WITHDRAWAL', 'TRANSFER_DEBIT', 'PAYMENT')
      AND `status` = 'SUCCESS'
      AND DATE(`created_at`) = CURDATE();

    IF (v_spent_today + p_amount) > v_sender_limit THEN
        ROLLBACK;
        SET p_out_status = 'DAILY_LIMIT_EXCEEDED';
        SET p_out_message = 'Transfer exceeds wallet daily debit limit';
        LEAVE proc_label;
    END IF;

    -- Generate collision-resistant unique transaction references
    SET v_sender_txn_ref = CONCAT('TXN-', DATE_FORMAT(NOW(), '%Y%m%d%H%i%s'), '-DEB-', REPLACE(SUBSTRING(UUID(), 1, 8), '-', ''));
    SET v_receiver_txn_ref = CONCAT('TXN-', DATE_FORMAT(NOW(), '%Y%m%d%H%i%s'), '-CRE-', REPLACE(SUBSTRING(UUID(), 1, 8), '-', ''));

    -- Debit sender wallet
    UPDATE `wallets`
    SET `balance` = `balance` - p_amount, `updated_at` = NOW()
    WHERE `wallet_id` = p_sender_wallet_id;

    -- Credit receiver wallet
    UPDATE `wallets`
    SET `balance` = `balance` + p_amount, `updated_at` = NOW()
    WHERE `wallet_id` = p_receiver_wallet_id;

    -- Insert paired double-entry ledger records with SHA-256 hash chain inside same transaction
    SET v_created_at = UTC_TIMESTAMP();
    SET v_prev_hash = REPEAT('0', 64);

    SELECT `row_hash` INTO v_prev_hash
    FROM `transactions`
    ORDER BY `transaction_id` DESC
    LIMIT 1
    FOR UPDATE;

    INSERT INTO `transactions` (`txn_ref`, `wallet_id`, `type`, `amount`, `fee`, `currency`, `status`, `related_wallet_id`, `description`, `prev_hash`, `row_hash`, `created_at`)
    VALUES (v_sender_txn_ref, p_sender_wallet_id, 'TRANSFER_DEBIT', p_amount, 0.00, 'INR', 'SUCCESS', p_receiver_wallet_id, p_note, v_prev_hash, REPEAT('0', 64), v_created_at);

    SET v_debit_txn_id = LAST_INSERT_ID();
    SET v_debit_row_hash = SHA2(CONCAT_WS('|', v_debit_txn_id, p_sender_wallet_id, CAST(p_amount AS DECIMAL(15, 2)), 'INR', 'TRANSFER_DEBIT', DATE_FORMAT(v_created_at, '%Y-%m-%d %H:%i:%s'), v_prev_hash), 256);

    UPDATE `transactions`
    SET `row_hash` = v_debit_row_hash
    WHERE `transaction_id` = v_debit_txn_id;

    INSERT INTO `transactions` (`txn_ref`, `wallet_id`, `type`, `amount`, `fee`, `currency`, `status`, `related_wallet_id`, `parent_transaction_id`, `description`, `prev_hash`, `row_hash`, `created_at`)
    VALUES (v_receiver_txn_ref, p_receiver_wallet_id, 'TRANSFER_CREDIT', p_amount, 0.00, 'INR', 'SUCCESS', p_sender_wallet_id, v_debit_txn_id, p_note, v_debit_row_hash, REPEAT('0', 64), v_created_at);

    SET v_credit_txn_id = LAST_INSERT_ID();
    SET v_credit_row_hash = SHA2(CONCAT_WS('|', v_credit_txn_id, p_receiver_wallet_id, CAST(p_amount AS DECIMAL(15, 2)), 'INR', 'TRANSFER_CREDIT', DATE_FORMAT(v_created_at, '%Y-%m-%d %H:%i:%s'), v_debit_row_hash), 256);

    UPDATE `transactions`
    SET `row_hash` = v_credit_row_hash
    WHERE `transaction_id` = v_credit_txn_id;

    COMMIT;

    SET p_out_status = 'SUCCESS';
    SET p_out_message = 'Transfer completed successfully';
    SET p_out_txn_ref = v_sender_txn_ref;
END proc_label$$

DELIMITER ;

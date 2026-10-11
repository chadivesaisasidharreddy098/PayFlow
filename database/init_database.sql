-- ============================================================================
-- PayFlow – FinTech Payment & Transaction Management API
-- Master Database Initialization Script
-- Execution:
--   mysql -u <username> -p < init_database.sql
-- ============================================================================

SELECT '>>> Initializing PayFlow Database...' AS status;

-- 1. Create Schema and Tables
SOURCE 01_schema.sql;

-- 2. Create Indexes
SOURCE 02_indexes.sql;

-- 3. Load Seed Data
SOURCE 03_seed_data.sql;

-- 4. Create Analytical Views and Stored Procedures
SOURCE 04_views_procedures.sql;

SELECT '>>> PayFlow Database Initialization Completed Successfully!' AS status;

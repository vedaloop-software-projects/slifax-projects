-- Save the Product Master cost update preference with each GRN.
SET @grn_cost_exists = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'grns' AND COLUMN_NAME = 'update_product_master_prices');
SET @grn_cost_ddl = IF(@grn_cost_exists = 0, 'ALTER TABLE `grns` ADD COLUMN `update_product_master_prices` TINYINT NOT NULL DEFAULT 0 AFTER `credit_note_expected`', 'SELECT 1');
PREPARE grn_cost_statement FROM @grn_cost_ddl;
EXECUTE grn_cost_statement;
DEALLOCATE PREPARE grn_cost_statement;

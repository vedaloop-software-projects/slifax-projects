SET @column_exists = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'kot_temp_tran' AND COLUMN_NAME = 'discount_components');
SET @ddl = IF(@column_exists = 0, 'ALTER TABLE `kot_temp_tran` ADD COLUMN `discount_components` JSON NULL', 'SELECT 1');
PREPARE kot_discount_components_statement FROM @ddl;
EXECUTE kot_discount_components_statement;
DEALLOCATE PREPARE kot_discount_components_statement;

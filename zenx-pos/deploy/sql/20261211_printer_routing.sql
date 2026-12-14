SET @column_exists = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hardware_settings' AND COLUMN_NAME = 'kot_printer_routing');
SET @ddl = IF(@column_exists = 0, 'ALTER TABLE hardware_settings ADD COLUMN kot_printer_routing VARCHAR(16) NULL', 'SELECT 1');
PREPARE printer_settings_statement FROM @ddl;
EXECUTE printer_settings_statement;
DEALLOCATE PREPARE printer_settings_statement;

SET @column_exists = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hardware_settings' AND COLUMN_NAME = 'bill_item_grouping');
SET @ddl = IF(@column_exists = 0, 'ALTER TABLE hardware_settings ADD COLUMN bill_item_grouping VARCHAR(16) NULL', 'SELECT 1');
PREPARE printer_settings_statement FROM @ddl;
EXECUTE printer_settings_statement;
DEALLOCATE PREPARE printer_settings_statement;

-- Purchase UOM on purchase order and GRN lines.
--
-- purchase_unit: the unit the supplier sells in, e.g. Box or Bag (from the product's purchase settings).
-- case_qty: base units in one purchase unit, e.g. 24 pieces in a Box. Line quantities stay in base units;
-- the purchase-unit quantity is qty / case_qty.
SET @po_unit_exists = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'purchase_order_lines' AND COLUMN_NAME = 'purchase_unit');
SET @po_unit_ddl = IF(@po_unit_exists = 0, 'ALTER TABLE `purchase_order_lines` ADD COLUMN `purchase_unit` VARCHAR(30) NULL, ADD COLUMN `case_qty` DECIMAL(15,3) NOT NULL DEFAULT 1', 'SELECT 1');
PREPARE po_unit_statement FROM @po_unit_ddl;
EXECUTE po_unit_statement;
DEALLOCATE PREPARE po_unit_statement;

SET @grn_unit_exists = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'grn_lines' AND COLUMN_NAME = 'purchase_unit');
SET @grn_unit_ddl = IF(@grn_unit_exists = 0, 'ALTER TABLE `grn_lines` ADD COLUMN `purchase_unit` VARCHAR(30) NULL, ADD COLUMN `case_qty` DECIMAL(15,3) NOT NULL DEFAULT 1', 'SELECT 1');
PREPARE grn_unit_statement FROM @grn_unit_ddl;
EXECUTE grn_unit_statement;
DEALLOCATE PREPARE grn_unit_statement;

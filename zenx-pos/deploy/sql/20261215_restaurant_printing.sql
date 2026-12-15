-- Direct KOTs have no dining table or occupancy record.
ALTER TABLE kot_mast MODIFY table_id BIGINT UNSIGNED NULL, MODIFY table_session_id BIGINT UNSIGNED NULL;

SET @ddl = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='kot_settings' AND COLUMN_NAME='printing'), 'SELECT 1', 'ALTER TABLE kot_settings ADD COLUMN printing TEXT NULL');
PREPARE printing_statement FROM @ddl;
EXECUTE printing_statement;
DEALLOCATE PREPARE printing_statement;

SET @ddl = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='kot_mast' AND COLUMN_NAME='printing'), 'SELECT 1', 'ALTER TABLE kot_mast ADD COLUMN printing TEXT NULL');
PREPARE printing_statement FROM @ddl;
EXECUTE printing_statement;
DEALLOCATE PREPARE printing_statement;

SET @ddl = IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='kot_mast' AND COLUMN_NAME='direct_bill_id'), 'SELECT 1', 'ALTER TABLE kot_mast ADD COLUMN direct_bill_id BIGINT UNSIGNED NULL');
PREPARE printing_statement FROM @ddl;
EXECUTE printing_statement;
DEALLOCATE PREPARE printing_statement;

SET @ddl = IF(EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='kot_mast' AND INDEX_NAME='kot_mast_direct_bill'), 'SELECT 1', 'CREATE UNIQUE INDEX kot_mast_direct_bill ON kot_mast(client_id,direct_bill_id)');
PREPARE printing_statement FROM @ddl;
EXECUTE printing_statement;
DEALLOCATE PREPARE printing_statement;

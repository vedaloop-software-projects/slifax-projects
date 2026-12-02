CREATE TABLE IF NOT EXISTS reservation_dining_settings (client_id BIGINT UNSIGNED NOT NULL PRIMARY KEY, policy JSON NOT NULL);

SET @column_exists = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'table_sessions' AND COLUMN_NAME = 'dining_policy');
SET @ddl = IF(@column_exists = 0, 'ALTER TABLE table_sessions ADD COLUMN dining_policy JSON NULL', 'SELECT 1');
PREPARE reservation_ddl FROM @ddl;
EXECUTE reservation_ddl;
DEALLOCATE PREPARE reservation_ddl;

SET @column_exists = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'table_sessions' AND COLUMN_NAME = 'guest_count');
SET @ddl = IF(@column_exists = 0, 'ALTER TABLE table_sessions ADD COLUMN guest_count INT NULL', 'SELECT 1');
PREPARE reservation_ddl FROM @ddl;
EXECUTE reservation_ddl;
DEALLOCATE PREPARE reservation_ddl;

SET @column_exists = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'table_sessions' AND COLUMN_NAME = 'departed_at');
SET @ddl = IF(@column_exists = 0, 'ALTER TABLE table_sessions ADD COLUMN departed_at DATETIME NULL', 'SELECT 1');
PREPARE reservation_ddl FROM @ddl;
EXECUTE reservation_ddl;
DEALLOCATE PREPARE reservation_ddl;

SET @column_exists = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'table_sessions' AND COLUMN_NAME = 'cleaned_at');
SET @ddl = IF(@column_exists = 0, 'ALTER TABLE table_sessions ADD COLUMN cleaned_at DATETIME NULL', 'SELECT 1');
PREPARE reservation_ddl FROM @ddl;
EXECUTE reservation_ddl;
DEALLOCATE PREPARE reservation_ddl;

SET @column_exists = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'table_sessions' AND COLUMN_NAME = 'request_key');
SET @ddl = IF(@column_exists = 0, 'ALTER TABLE table_sessions ADD COLUMN request_key VARCHAR(100) NULL', 'SELECT 1');
PREPARE reservation_ddl FROM @ddl;
EXECUTE reservation_ddl;
DEALLOCATE PREPARE reservation_ddl;

SET @column_exists = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'table_reservations' AND COLUMN_NAME = 'dining_policy');
SET @ddl = IF(@column_exists = 0, 'ALTER TABLE table_reservations ADD COLUMN dining_policy JSON NULL', 'SELECT 1');
PREPARE reservation_ddl FROM @ddl;
EXECUTE reservation_ddl;
DEALLOCATE PREPARE reservation_ddl;

SET @column_exists = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'table_reservations' AND COLUMN_NAME = 'arrived_at');
SET @ddl = IF(@column_exists = 0, 'ALTER TABLE table_reservations ADD COLUMN arrived_at DATETIME NULL', 'SELECT 1');
PREPARE reservation_ddl FROM @ddl;
EXECUTE reservation_ddl;
DEALLOCATE PREPARE reservation_ddl;

SET @column_exists = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'table_reservations' AND COLUMN_NAME = 'hold_until');
SET @ddl = IF(@column_exists = 0, 'ALTER TABLE table_reservations ADD COLUMN hold_until DATETIME NULL', 'SELECT 1');
PREPARE reservation_ddl FROM @ddl;
EXECUTE reservation_ddl;
DEALLOCATE PREPARE reservation_ddl;

SET @column_exists = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'table_reservations' AND COLUMN_NAME = 'request_key');
SET @ddl = IF(@column_exists = 0, 'ALTER TABLE table_reservations ADD COLUMN request_key VARCHAR(100) NULL', 'SELECT 1');
PREPARE reservation_ddl FROM @ddl;
EXECUTE reservation_ddl;
DEALLOCATE PREPARE reservation_ddl;

SET @index_exists = (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'table_reservations' AND INDEX_NAME = 'table_reservations_client_request_key');
SET @ddl = IF(@index_exists = 0, 'ALTER TABLE table_reservations ADD UNIQUE INDEX table_reservations_client_request_key (client_id, request_key)', 'SELECT 1');
PREPARE reservation_ddl FROM @ddl;
EXECUTE reservation_ddl;
DEALLOCATE PREPARE reservation_ddl;

SET @index_exists = (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'table_sessions' AND INDEX_NAME = 'table_sessions_client_request_key');
SET @ddl = IF(@index_exists = 0, 'ALTER TABLE table_sessions ADD UNIQUE INDEX table_sessions_client_request_key (client_id, request_key)', 'SELECT 1');
PREPARE reservation_ddl FROM @ddl;
EXECUTE reservation_ddl;
DEALLOCATE PREPARE reservation_ddl;

-- Per-client ZenxPOS AI switch and Purchase limits, set by super admin. Safe to rerun on MySQL 8.0+.

-- users.ai_enabled: 1 = the store may use ZenxPOS AI with its daily credits
-- (users.ai_daily_credits, or the platform default); 0 = AI is off for the store.
SET @ai_enabled_exists = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'ai_enabled');
SET @ai_enabled_ddl = IF(@ai_enabled_exists = 0, 'ALTER TABLE `users` ADD COLUMN `ai_enabled` TINYINT NOT NULL DEFAULT 1', 'SELECT 1');
PREPARE ai_statement FROM @ai_enabled_ddl; EXECUTE ai_statement; DEALLOCATE PREPARE ai_statement;

-- client_purchase_access: which purchase screens a store may use, with view / add / edit for
-- each (area: dashboard, analytics, suppliers, orders, grn, invoices, returns, notes, payments,
-- outstanding, ledger, reports). A store without rows may use every screen; a screen without a
-- row is also open. Roles (Access Levels → Purchase) get at most what the store has, and the
-- store's admin is limited by it too. The store's plan still decides whether Purchase opens.
CREATE TABLE IF NOT EXISTS `client_purchase_access` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `client_id` BIGINT UNSIGNED NOT NULL,
  `area` VARCHAR(30) NOT NULL,
  `is_view` TINYINT NOT NULL DEFAULT 0,
  `is_add` TINYINT NOT NULL DEFAULT 0,
  `is_edit` TINYINT NOT NULL DEFAULT 0,
  `updated_by` BIGINT UNSIGNED NULL,
  `created_at` TIMESTAMP NULL,
  `updated_at` TIMESTAMP NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `client_purchase_access_area` (`client_id`, `area`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

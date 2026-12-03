-- Subscription plans, managed in super admin and shown on the website and in the app.
--
-- subscription_plans: one row per plan. mrp and offer_price are per month, in rupees.
-- modules: JSON array of the paid modules the plan includes, e.g. ["purchase"]. A module
-- not listed is locked for stores on the plan.
-- features: the plan's selling points, one per line.
-- users.plan_id: the store's plan. NULL means no plan is set and nothing is locked.
--
-- Starts with Basic (no purchase module) and Premium (with purchase module). Every
-- existing store is put on Premium so no store loses the purchase module.
CREATE TABLE IF NOT EXISTS `subscription_plans` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `plan_name` VARCHAR(60) NOT NULL,
  `tagline` VARCHAR(160) NULL,
  `mrp` DECIMAL(10,2) NOT NULL DEFAULT 0,
  `offer_price` DECIMAL(10,2) NOT NULL DEFAULT 0,
  `modules` JSON NOT NULL,
  `features` TEXT NULL,
  `price_note` VARCHAR(255) NULL,
  `sort_order` INT NOT NULL DEFAULT 1,
  `status` TINYINT NOT NULL DEFAULT 1,
  `trash` TINYINT NOT NULL DEFAULT 0,
  `created_by` BIGINT UNSIGNED NOT NULL DEFAULT 0,
  `updated_by` BIGINT UNSIGNED NOT NULL DEFAULT 0,
  `created_at` TIMESTAMP NULL,
  `updated_at` TIMESTAMP NULL,
  PRIMARY KEY (`id`),
  KEY `subscription_plans_listing` (`trash`, `status`, `sort_order`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET @plan_column_exists = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'plan_id');
SET @plan_column_ddl = IF(@plan_column_exists = 0, 'ALTER TABLE `users` ADD COLUMN `plan_id` BIGINT UNSIGNED NULL', 'SELECT 1');
PREPARE plan_column_statement FROM @plan_column_ddl;
EXECUTE plan_column_statement;
DEALLOCATE PREPARE plan_column_statement;

INSERT INTO `subscription_plans` (`plan_name`, `tagline`, `mrp`, `offer_price`, `modules`, `features`, `price_note`, `sort_order`, `status`, `trash`, `created_at`, `updated_at`)
SELECT 'Basic', 'Everything a counter needs to bill, track stock and grow.', 399.00, 249.00, JSON_ARRAY(),
  'GST billing and invoices\nProducts, variants and stock\nCustomers, coupons and offers\nSales and stock reports\nDay close and expenses\nStaff logins and access control',
  'Per month. WhatsApp messages and ZenxPOS AI credits are charged separately.', 1, 1, 0, NOW(), NOW()
WHERE NOT EXISTS (SELECT 1 FROM `subscription_plans`);

INSERT INTO `subscription_plans` (`plan_name`, `tagline`, `mrp`, `offer_price`, `modules`, `features`, `price_note`, `sort_order`, `status`, `trash`, `created_at`, `updated_at`)
SELECT 'Premium', 'Basic plus the full purchase module.', 699.00, 499.00, JSON_ARRAY('purchase'),
  'Everything in Basic\nPurchase orders and auto PO\nGoods receipt (GRN) and purchase invoices\nSupplier payments, ledger and outstanding\nPurchase returns, debit and credit notes\nPurchase reports',
  'Per month. WhatsApp messages and ZenxPOS AI credits are charged separately.', 2, 1, 0, NOW(), NOW()
WHERE (SELECT COUNT(*) FROM `subscription_plans`) = 1;

UPDATE `users`
SET `plan_id` = (SELECT `id` FROM `subscription_plans` WHERE `plan_name` = 'Premium' AND `trash` = 0 ORDER BY `id` LIMIT 1)
WHERE `plan_id` IS NULL;

-- Plan requests and platform defaults for ZenxPOS AI credits and WhatsApp free messages.
--
-- plan_requests: a store's request to start or change its plan, sent from the app and
-- approved or rejected in super admin. status: pending, approved, rejected or cancelled
-- (a newer request from the same store replaces a pending one). On approval the plan
-- starts that day in the store's time zone and runs 12 months; days left on the old plan
-- are not carried forward.
--
-- users.ai_daily_credits and users.whatsapp_monthly_quota become nullable: NULL means the
-- store uses the platform default (platform_settings ai_daily_credits and
-- whatsapp_monthly_quota). Stores still on the old built-in values (50 credits a day,
-- 0 free messages) move to the platform default, which starts at the same values.
CREATE TABLE IF NOT EXISTS `plan_requests` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `client_id` BIGINT UNSIGNED NOT NULL,
  `plan_id` BIGINT UNSIGNED NOT NULL,
  `current_plan_id` BIGINT UNSIGNED NULL,
  `status` VARCHAR(20) NOT NULL DEFAULT 'pending',
  `note` VARCHAR(500) NULL,
  `review_note` VARCHAR(500) NULL,
  `requested_by` BIGINT UNSIGNED NOT NULL DEFAULT 0,
  `reviewed_by` BIGINT UNSIGNED NULL,
  `reviewed_at` TIMESTAMP NULL,
  `starts_on` DATE NULL,
  `ends_on` DATE NULL,
  `created_at` TIMESTAMP NULL,
  `updated_at` TIMESTAMP NULL,
  PRIMARY KEY (`id`),
  KEY `plan_requests_client` (`client_id`, `status`),
  KEY `plan_requests_queue` (`status`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE `users` MODIFY COLUMN `ai_daily_credits` INT UNSIGNED NULL;
ALTER TABLE `users` MODIFY COLUMN `whatsapp_monthly_quota` INT UNSIGNED NULL;
UPDATE `users` SET `ai_daily_credits` = NULL WHERE `ai_daily_credits` = 50;
UPDATE `users` SET `whatsapp_monthly_quota` = NULL WHERE `whatsapp_monthly_quota` = 0;

-- users.plan_trial_ends_at: when the store's one free trial of the paid modules (today the
-- purchase module) ends. NULL means the trial was never started. A trial runs 24 hours
-- from when the store's primary admin starts it in the app; a store gets one trial.
SET @trial_column_exists = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'plan_trial_ends_at');
SET @trial_column_ddl = IF(@trial_column_exists = 0, 'ALTER TABLE `users` ADD COLUMN `plan_trial_ends_at` DATETIME NULL', 'SELECT 1');
PREPARE trial_column_statement FROM @trial_column_ddl;
EXECUTE trial_column_statement;
DEALLOCATE PREPARE trial_column_statement;

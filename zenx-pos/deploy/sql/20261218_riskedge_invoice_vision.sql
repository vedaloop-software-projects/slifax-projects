-- RiskEdge Invoice Vision: a store opens Invoice Vision from Purchase (one-time sign-in link) and
-- exports the supplier bills it read back to ZenxPOS, one signed webhook call per bill.
--
-- Each exported bill is kept here as an import (draft number PI-DRAFT-n, which Invoice Vision shows
-- the cashier). The owner checks the supplier and products and turns it into a draft GRN; stock and
-- supplier balances change only when that GRN is posted, as for any GRN.
--
-- Super admin switches it on per store in Integrations with the store's client code, sign-in
-- secret and export signing secret from RiskEdge (kept encrypted in tenant_integrations).
INSERT INTO `integration_providers` (`code`,`name`,`category`,`description`,`credential_schema`,`status`,`created_at`,`updated_at`)
VALUES ('riskedge','RiskEdge Invoice Vision','invoice_extraction','Reads supplier bills (photos or PDFs) and sends them to Purchase as GRN drafts',
  JSON_ARRAY(
    JSON_OBJECT('key','clientCode','label','Client Code','secret',false,'required',true),
    JSON_OBJECT('key','ssoSecret','label','SSO Sign-in Secret','secret',true,'required',true),
    JSON_OBJECT('key','webhookSecret','label','POS Export Signing Secret','secret',true,'required',true)
  ),1,NOW(),NOW())
ON DUPLICATE KEY UPDATE `name`=VALUES(`name`),`category`=VALUES(`category`),`description`=VALUES(`description`),`credential_schema`=VALUES(`credential_schema`),`status`=1,`updated_at`=NOW();

CREATE TABLE IF NOT EXISTS `purchase_invoice_imports` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `client_id` BIGINT UNSIGNED NOT NULL,
  `source` VARCHAR(20) NOT NULL DEFAULT 'riskedge',
  `document_id` VARCHAR(64) NOT NULL,
  `draft_number` BIGINT UNSIGNED NOT NULL,
  `content_hash` CHAR(64) NOT NULL,
  `status` VARCHAR(20) NOT NULL DEFAULT 'pending',
  `supplier_name` VARCHAR(150) NOT NULL,
  `supplier_gstin` VARCHAR(15) NULL,
  `supplier_id` BIGINT UNSIGNED NULL,
  `supplier_invoice_no` VARCHAR(50) NOT NULL,
  `supplier_invoice_date` DATE NULL,
  `grand_total` DECIMAL(15,2) NOT NULL DEFAULT 0,
  `line_count` INT UNSIGNED NOT NULL DEFAULT 0,
  `flags` JSON NOT NULL,
  `payload` JSON NOT NULL,
  `matches` JSON NOT NULL,
  `exported_by` VARCHAR(64) NULL,
  `exported_at` TIMESTAMP NULL DEFAULT NULL,
  `received_count` INT UNSIGNED NOT NULL DEFAULT 1,
  `grn_id` BIGINT UNSIGNED NULL,
  `handled_by` BIGINT UNSIGNED NULL,
  `created_at` TIMESTAMP NOT NULL,
  `updated_at` TIMESTAMP NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `purchase_invoice_imports_document_unique` (`client_id`,`source`,`document_id`),
  UNIQUE KEY `purchase_invoice_imports_draft_unique` (`client_id`,`draft_number`),
  KEY `purchase_invoice_imports_client_status_index` (`client_id`,`status`),
  KEY `purchase_invoice_imports_bill_index` (`client_id`,`supplier_invoice_no`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

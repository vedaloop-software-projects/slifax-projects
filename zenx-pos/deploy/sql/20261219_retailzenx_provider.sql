-- RetailZenx (the desktop POS) sync: masters and products come in from RetailZenx, ZenxPOS bills go out
-- to it. No new tables: each store's settings and the hash of its sync key live in tenant_integrations.
--
-- status 0 keeps it out of the store app's integration list: only super admin switches it on, from
-- Client Management -> RetailZenx (which also generates the store sync key). The key is made by
-- ZenxPOS, so the provider has no credential fields for an admin to type in.
INSERT INTO `integration_providers` (`code`,`name`,`category`,`description`,`credential_schema`,`status`,`created_at`,`updated_at`)
VALUES ('retailzenx','RetailZenx','pos_sync','Sync with the RetailZenx desktop POS: products and masters in, ZenxPOS bills out',JSON_ARRAY(),0,NOW(),NOW())
ON DUPLICATE KEY UPDATE `name`=VALUES(`name`),`category`=VALUES(`category`),`description`=VALUES(`description`),`credential_schema`=VALUES(`credential_schema`),`status`=0,`updated_at`=NOW();

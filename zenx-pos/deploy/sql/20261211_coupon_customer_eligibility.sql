SET @column_exists = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'coupons' AND COLUMN_NAME = 'customer_eligibility');
SET @ddl = IF(@column_exists = 0, 'ALTER TABLE coupons ADD COLUMN customer_eligibility JSON NULL', 'SELECT 1');
PREPARE coupon_eligibility_statement FROM @ddl;
EXECUTE coupon_eligibility_statement;
DEALLOCATE PREPARE coupon_eligibility_statement;

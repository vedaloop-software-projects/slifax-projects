-- WhatsApp bill message: sent from Billing to the customer after a sale. Safe to rerun.
-- category 'bill' marks it as the bill message (it is not offered for campaigns). {{bill_no}},
-- {{bill_date}} and {{amount}} come from the saved bill; provider_template must be approved at
-- the WhatsApp provider with its parameters in this body order. Super admin can edit it.
INSERT INTO `whatsapp_templates` (`name`, `category`, `body`, `provider_template`, `language`, `status`, `sort_order`, `created_at`, `updated_at`)
SELECT 'Bill receipt', 'bill', 'Hi {{customer_name}}, thank you for shopping at {{store_name}}. Your bill no. {{bill_no}} dated {{bill_date}} is Rs. {{amount}}. Visit again!', 'zenxpos_bill_receipt', 'en', 1, 5, NOW(), NOW()
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM `whatsapp_templates` WHERE `category` = 'bill');

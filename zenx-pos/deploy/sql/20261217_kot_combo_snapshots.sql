ALTER TABLE kot_tran ADD COLUMN combo_snapshot JSON NULL;
ALTER TABLE kot_bill_tran ADD COLUMN combo_snapshot JSON NULL;
ALTER TABLE kot_temp_tran ADD COLUMN combo_snapshot JSON NULL;
ALTER TABLE suspended_items ADD COLUMN combo_snapshot JSON NULL;

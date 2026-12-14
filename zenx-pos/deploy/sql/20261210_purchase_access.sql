-- Purchase in Access Levels: one "Purchase" feature with a sub-feature per purchase screen,
-- each with add / edit / view like the sales features. The store's plan decides whether
-- Purchase opens at all; these rows decide which purchase screens each role may use. Purchase
-- has no client_features rows: it is not a super-admin feature choice.
--
-- Roles of primary admins get every purchase screen. Other roles get none until the store's
-- admin allows them in Access Levels (only possible while the plan includes Purchase).
INSERT INTO features (feature, status, trash, priority, created_by, updated_by, created_at, updated_at)
SELECT 'Purchase', 1, 0, 13, 0, 0, UTC_TIMESTAMP(), UTC_TIMESTAMP() FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM features WHERE feature = 'Purchase' AND trash = 0);

INSERT INTO sub_features (feature_id, sub_feature, status, trash, priority, created_by, updated_by, created_at, updated_at)
SELECT f.id, s.name, 1, 0, s.priority, 0, 0, UTC_TIMESTAMP(), UTC_TIMESTAMP()
FROM features f
CROSS JOIN (
  SELECT 'Purchase Dashboard' AS name, 1 AS priority
  UNION ALL SELECT 'Purchase Analytics', 2
  UNION ALL SELECT 'Supplier Masters', 3
  UNION ALL SELECT 'Purchase Orders', 4
  UNION ALL SELECT 'GRN', 5
  UNION ALL SELECT 'Purchase Invoices', 6
  UNION ALL SELECT 'Purchase Returns', 7
  UNION ALL SELECT 'Credit/Debit Notes', 8
  UNION ALL SELECT 'Supplier Payments', 9
  UNION ALL SELECT 'Supplier Outstanding', 10
  UNION ALL SELECT 'Supplier Ledger', 11
  UNION ALL SELECT 'Purchase Reports', 12
) s
WHERE f.feature = 'Purchase' AND f.status = 1 AND f.trash = 0
  AND NOT EXISTS (SELECT 1 FROM sub_features e WHERE e.feature_id = f.id AND e.sub_feature = s.name);

INSERT INTO client_role_features (client_id, role_id, feature_id, sub_feature_id, is_add, is_edit, is_view, status, trash, created_by, updated_by, created_at, updated_at)
SELECT DISTINCT u.client_id, u.role_id, s.feature_id, s.id, 1, 1, 1, 1, 0, 0, 0, UTC_TIMESTAMP(), UTC_TIMESTAMP()
FROM client_users u
JOIN features f ON f.feature = 'Purchase' AND f.status = 1 AND f.trash = 0
JOIN sub_features s ON s.feature_id = f.id AND s.status = 1 AND s.trash = 0
WHERE u.is_admin = 1 AND u.trash = 0
  AND NOT EXISTS (SELECT 1 FROM client_role_features r WHERE r.client_id = u.client_id AND r.role_id = u.role_id AND r.feature_id = s.feature_id AND r.sub_feature_id = s.id);

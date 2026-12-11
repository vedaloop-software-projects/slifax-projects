import type { Prisma, PrismaClient } from '@prisma/client'

// Purchase in Access Levels. The store's plan decides whether Purchase works at all (see
// routes/plans); these rows decide which purchase screens each role may use. Purchase is not a
// super-admin feature choice, so it has no client_features rows and never shows in the sales
// menu permissions (listPermissions). Rows are created by deploy/sql/20261210_purchase_access.sql.
export const PURCHASE_FEATURE = 'Purchase'

// One sub-feature per purchase screen, in menu order.
export const PURCHASE_AREAS = [
  { key: 'dashboard', name: 'Purchase Dashboard' },
  { key: 'analytics', name: 'Purchase Analytics' },
  { key: 'suppliers', name: 'Supplier Masters' },
  { key: 'orders', name: 'Purchase Orders' },
  { key: 'grn', name: 'GRN' },
  { key: 'invoices', name: 'Purchase Invoices' },
  { key: 'returns', name: 'Purchase Returns' },
  { key: 'notes', name: 'Credit/Debit Notes' },
  { key: 'payments', name: 'Supplier Payments' },
  { key: 'outstanding', name: 'Supplier Outstanding' },
  { key: 'ledger', name: 'Supplier Ledger' },
  { key: 'reports', name: 'Purchase Reports' },
] as const

export type PurchaseArea = typeof PURCHASE_AREAS[number]['key']
export type PurchaseGrant = { view: number; add: number; edit: number }
// Only areas the role may use are present.
export type PurchaseAccess = Partial<Record<PurchaseArea, PurchaseGrant>>

export const purchaseAreaName = (key: PurchaseArea) => PURCHASE_AREAS.find(area => area.key === key)!.name
export const purchaseAreaOf = (subFeature: string | null | undefined): PurchaseArea | null => {
  const name = (subFeature ?? '').trim().toLowerCase()
  return PURCHASE_AREAS.find(area => area.name.toLowerCase() === name)?.key ?? null
}

type Db = PrismaClient | Prisma.TransactionClient

export async function purchaseFeature(db: Db) {
  const feature = await db.features.findFirst({ where: { feature: PURCHASE_FEATURE, status: 1, trash: 0 }, orderBy: { id: 'asc' } })
  if (!feature) return null
  const subFeatures = await db.subFeatures.findMany({ where: { feature_id: feature.id, status: 1, trash: 0 }, orderBy: { priority: 'asc' } })
  return { feature, subFeatures }
}

// The purchase screens a role may use, with add / edit / view for each.
export async function loadPurchaseAccess(db: Db, clientId: bigint, roleId: bigint): Promise<PurchaseAccess> {
  const purchase = await purchaseFeature(db)
  if (!purchase) return {}
  const grants = await db.clientRoleFeatures.findMany({ where: { client_id: clientId, role_id: roleId, feature_id: purchase.feature.id, status: 1, trash: 0 } })
  const access: PurchaseAccess = {}
  for (const grant of grants) {
    const area = purchaseAreaOf(purchase.subFeatures.find(sub => sub.id === grant.sub_feature_id)?.sub_feature)
    if (area && (grant.is_view || grant.is_add || grant.is_edit)) access[area] = { view: grant.is_view, add: grant.is_add, edit: grant.is_edit }
  }
  return access
}

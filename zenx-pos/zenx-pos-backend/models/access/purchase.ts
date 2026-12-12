import type { Prisma, PrismaClient } from '@prisma/client'

// Purchase in Access Levels. The store's plan decides whether Purchase works at all (see
// routes/plans). Super admin may limit the purchase screens a store gets (client_purchase_access);
// within that, Access Levels rows decide which screens each role may use. Purchase has no
// client_features rows, so it never shows in the sales menu permissions (listPermissions).
// Rows are created by deploy/sql/20261210_purchase_access.sql.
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

const FULL: PurchaseGrant = { view: 1, add: 1, edit: 1 }
const bit = (value: number) => (value === 1 ? 1 : 0)
const opens = (grant: PurchaseGrant | undefined) => Boolean(grant && (grant.view || grant.add || grant.edit))

// What super admin allows the store, for every purchase screen. A store without rows, or a
// screen without a row, is fully open.
export async function loadClientPurchaseLimit(db: Db, clientId: bigint): Promise<Record<PurchaseArea, PurchaseGrant>> {
  const rows = await db.clientPurchaseAccess.findMany({ where: { client_id: clientId } })
  const saved = new Map(rows.map(row => [row.area, { view: bit(row.is_view), add: bit(row.is_add), edit: bit(row.is_edit) }]))
  return Object.fromEntries(PURCHASE_AREAS.map(area => [area.key, saved.get(area.key) ?? FULL])) as Record<PurchaseArea, PurchaseGrant>
}

// Saves the store's limit for all purchase screens. Add or edit includes view.
export async function saveClientPurchaseLimit(db: Db, clientId: bigint, limit: Record<PurchaseArea, PurchaseGrant>, actor: bigint, now = new Date()) {
  for (const area of PURCHASE_AREAS) {
    const grant = limit[area.key], add = bit(grant.add), edit = bit(grant.edit), view = add || edit ? 1 : bit(grant.view)
    const data = { is_view: view, is_add: add, is_edit: edit, updated_by: actor, updated_at: now }
    await db.clientPurchaseAccess.upsert({ where: { client_id_area: { client_id: clientId, area: area.key } }, update: data, create: { client_id: clientId, area: area.key, ...data, created_at: now } })
  }
}

// The purchase screens a user may use, with add / edit / view for each: the role's access
// (the store's primary admin: everything) within what super admin allows the store.
export async function loadPurchaseAccess(db: Db, clientId: bigint, roleId: bigint, isAdmin = false): Promise<PurchaseAccess> {
  const [purchase, limit] = await Promise.all([purchaseFeature(db), loadClientPurchaseLimit(db, clientId)])
  if (!purchase) return {}
  const role: PurchaseAccess = {}
  if (isAdmin) for (const area of PURCHASE_AREAS) role[area.key] = FULL
  else {
    const grants = await db.clientRoleFeatures.findMany({ where: { client_id: clientId, role_id: roleId, feature_id: purchase.feature.id, status: 1, trash: 0 } })
    for (const grant of grants) {
      const area = purchaseAreaOf(purchase.subFeatures.find(sub => sub.id === grant.sub_feature_id)?.sub_feature)
      if (area) role[area] = { view: bit(grant.is_view), add: bit(grant.is_add), edit: bit(grant.is_edit) }
    }
  }
  const access: PurchaseAccess = {}
  for (const area of PURCHASE_AREAS) {
    const mine = role[area.key], cap = limit[area.key]
    if (!mine) continue
    const grant = { view: mine.view & cap.view, add: mine.add & cap.add, edit: mine.edit & cap.edit }
    if (opens(grant)) access[area.key] = grant
  }
  return access
}

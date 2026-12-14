import assert from 'node:assert/strict'
import test from 'node:test'
import { loadPurchaseAccess, PURCHASE_AREAS } from '../../../models/access/purchase.ts'
import { ClientPurchaseAdminService } from '../client-admin.ts'

type Row = { client_id: bigint; area: string; is_view: number; is_add: number; is_edit: number }

// A database with the Purchase feature (30) and its screens (301 Purchase Orders, 302 GRN, ...).
function database(limit: Row[] = [], grants: { sub_feature_id: bigint; is_view: number; is_add: number; is_edit: number }[] = []) {
  const subFeatures = PURCHASE_AREAS.map((area, index) => ({ id: BigInt(300 + index), feature_id: 30n, sub_feature: area.name }))
  const db = {
    limit,
    features: { findFirst: async () => ({ id: 30n, feature: 'Purchase' }) },
    subFeatures: { findMany: async () => subFeatures },
    clientRoleFeatures: { findMany: async () => grants.map(grant => ({ ...grant, feature_id: 30n, status: 1, trash: 0 })) },
    clientPurchaseAccess: {
      findMany: async () => db.limit,
      count: async () => db.limit.length,
      upsert: async ({ where, update, create }: { where: { client_id_area: { client_id: bigint; area: string } }; update: Omit<Row, 'client_id' | 'area'>; create: Row }) => {
        const found = db.limit.find(row => row.client_id === where.client_id_area.client_id && row.area === where.client_id_area.area)
        if (found) Object.assign(found, update); else db.limit.push({ ...create })
      },
    },
    users: {
      findFirst: async () => ({ plan_id: 5n, plan_trial_ends_at: null }),
      count: async () => 1,
    },
    subscriptionPlans: { findFirst: async () => ({ plan_name: 'Premium', modules: ['purchase'] }) },
    $transaction: async (run: (transaction: unknown) => Promise<unknown>) => run(db),
  }
  return db
}
const subId = (key: string) => BigInt(300 + PURCHASE_AREAS.findIndex(area => area.key === key))

test('a store without a super admin limit keeps every purchase screen', async () => {
  const db = database()
  const admin = await loadPurchaseAccess(db as never, 1n, 9n, true)
  assert.equal(Object.keys(admin).length, PURCHASE_AREAS.length)
  assert.deepEqual(admin.orders, { view: 1, add: 1, edit: 1 })
  const staff = await loadPurchaseAccess(database([], [{ sub_feature_id: subId('grn'), is_view: 1, is_add: 1, is_edit: 0 }]) as never, 1n, 9n)
  assert.deepEqual(staff, { grn: { view: 1, add: 1, edit: 0 } })
})

test('the super admin limit caps the store admin and every role', async () => {
  const limit: Row[] = [
    { client_id: 1n, area: 'orders', is_view: 1, is_add: 0, is_edit: 0 },
    { client_id: 1n, area: 'grn', is_view: 0, is_add: 0, is_edit: 0 },
  ]
  const admin = await loadPurchaseAccess(database(limit) as never, 1n, 9n, true)
  assert.deepEqual(admin.orders, { view: 1, add: 0, edit: 0 }, 'view only')
  assert.equal(admin.grn, undefined, 'switched off')
  assert.deepEqual(admin.invoices, { view: 1, add: 1, edit: 1 }, 'a screen without a row stays open')
  const staff = await loadPurchaseAccess(database(limit, [
    { sub_feature_id: subId('orders'), is_view: 1, is_add: 1, is_edit: 1 },
    { sub_feature_id: subId('grn'), is_view: 1, is_add: 1, is_edit: 1 },
  ]) as never, 1n, 9n)
  assert.deepEqual(staff, { orders: { view: 1, add: 0, edit: 0 } })
})

test('super admin sees and saves a store\'s purchase screens', async () => {
  const db = database()
  const service = new ClientPurchaseAdminService(db as never, () => new Date('2026-12-11T06:00:00Z'))
  const before = await service.settings(1n)
  assert.equal(before.custom, false)
  assert.deepEqual(before.plan, { name: 'Premium', includesPurchase: true, trialActive: false })
  assert.equal(before.areas.length, PURCHASE_AREAS.length)
  assert.ok(before.areas.every(area => area.view === 1 && area.add === 1 && area.edit === 1))

  const after = await service.save(1n, { areas: [{ key: 'orders', view: 0, add: 1, edit: 0 }, { key: 'reports', view: true, add: false, edit: false }] }, 7n)
  assert.equal(after.custom, true)
  assert.deepEqual(after.areas.find(area => area.key === 'orders'), { key: 'orders', name: 'Purchase Orders', view: 1, add: 1, edit: 0 }, 'add includes view')
  assert.deepEqual(after.areas.find(area => area.key === 'reports'), { key: 'reports', name: 'Purchase Reports', view: 1, add: 0, edit: 0 })
  assert.deepEqual(after.areas.find(area => area.key === 'grn'), { key: 'grn', name: 'GRN', view: 0, add: 0, edit: 0 }, 'left out means off')
  assert.equal(db.limit.length, PURCHASE_AREAS.length)

  await assert.rejects(service.save(1n, { areas: [{ key: 'nope', view: 1, add: 0, edit: 0 }] }, 7n), /Unknown purchase screen/)
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Response } from 'express'
import type { AccessSave, AccessStore, FeatureAccess } from '../../../models/access/contracts.ts'
import type { PurchaseAccess } from '../../../models/access/purchase.ts'
import type { Account, AuthStore, PermissionRow } from '../../../models/auth/contracts.ts'
import { AccessService } from '../../access/service.ts'
import type { AuthService } from '../../auth/service.ts'
import type { PurchaseService } from '../service.ts'
import { purchaseAllowed, purchaseRule, requirePurchaseAccess } from '../access.ts'
import { createPurchaseRouter } from '../router.ts'

const account = (isAdmin = 0): Account => ({
  user: { id: 5n, clientId: 7n, name: 'Ravi', mobile: null, email: null, passwordHash: null, roleId: 4, isAdmin, updatedAt: null },
  client: { id: 7n, businessTypeId: 1, businessName: 'Store', logo: null, address: '', city: '', startDate: null, endDate: null, planId: 2n, timeZone: 'Asia/Kolkata' },
  businessType: 'Retail', roleTitle: 'Cashier',
})

test('every purchase route belongs to a purchase screen with view, add or edit', () => {
  const auth = { verify: async () => account() } as unknown as AuthService
  assert.doesNotThrow(() => createPurchaseRouter(auth, {} as PurchaseService, undefined, async () => ({})))
  const rule = (method: 'GET' | 'POST', path: string) => { const value = purchaseRule(method, path); return [value.areas, value.action] }
  assert.deepEqual(rule('GET', '/purchase/orders'), [['orders', 'grn'], 'view'], 'a GRN is made from a purchase order')
  assert.deepEqual(rule('POST', '/purchase/orders'), [['orders'], 'add'])
  assert.deepEqual(rule('POST', '/purchase/orders/:id/:action'), [['orders'], 'edit'])
  assert.deepEqual(rule('GET', '/purchase/grns/:id'), [['grn', 'invoices', 'returns'], 'view'])
  assert.deepEqual(rule('POST', '/purchase/grns/:id/post'), [['grn'], 'edit'])
  assert.deepEqual(rule('POST', '/purchase/auto-po/suggest'), [['orders'], 'view'])
  assert.deepEqual(rule('POST', '/purchase/suppliers/import/preview'), [['suppliers'], 'add'])
  assert.deepEqual(rule('POST', '/purchase/product-settings'), [['suppliers'], 'edit'])
  assert.deepEqual(rule('GET', '/purchase/suppliers/:id/ledger'), [['ledger'], 'view'])
  assert.deepEqual(rule('GET', '/purchase/suppliers/:id/open-items'), [['payments'], 'view'])
  assert.deepEqual(rule('GET', '/purchase/products'), ['any', 'view'])
  assert.throws(() => purchaseRule('GET', '/purchase/unknown'), /No purchase access rule/)
})

test('staff use only the purchase screens their role allows; the primary admin uses all', async () => {
  const grnOnly: PurchaseAccess = { grn: { view: 1, add: 1, edit: 0 } }
  assert.equal(purchaseAllowed(account(), grnOnly, purchaseRule('GET', '/purchase/orders')), true, 'GRN users pick the purchase order')
  assert.equal(purchaseAllowed(account(), grnOnly, purchaseRule('POST', '/purchase/orders')), false)
  assert.equal(purchaseAllowed(account(), grnOnly, purchaseRule('POST', '/purchase/grns')), true)
  assert.equal(purchaseAllowed(account(), grnOnly, purchaseRule('POST', '/purchase/grns/:id/post')), false, 'no edit')
  assert.equal(purchaseAllowed(account(), grnOnly, purchaseRule('GET', '/purchase/products')), true)
  assert.equal(purchaseAllowed(account(), {}, purchaseRule('GET', '/purchase/products')), false)
  assert.equal(purchaseAllowed(account(1), {}, purchaseRule('POST', '/purchase/payments')), true)

  const run = async (who: Account, access: PurchaseAccess, method: 'GET' | 'POST', path: string) => {
    let loaded = 0
    const error = await new Promise<unknown>((resolve) => requirePurchaseAccess(async () => { loaded += 1; return access }, purchaseRule(method, path))({} as never, { locals: { account: who } } as unknown as Response, resolve))
    return { error: error as { status?: number; message?: string; details?: { code?: string } } | undefined, loaded }
  }
  const denied = await run(account(), grnOnly, 'POST', '/purchase/payments')
  assert.equal(denied.error?.status, 403)
  assert.equal(denied.error?.details?.code, 'PURCHASE_ACCESS_DENIED')
  assert.match(denied.error?.message ?? '', /create in Supplier Payments/)
  assert.deepEqual(await run(account(), grnOnly, 'POST', '/purchase/grns'), { error: undefined, loaded: 1 })
  assert.deepEqual(await run(account(1), {}, 'POST', '/purchase/payments'), { error: undefined, loaded: 0 }, 'the primary admin is not looked up')
})

// Access Levels with a Purchase entry; feature 30 is Purchase, 31 and 32 its screens.
class Roles implements AccessStore {
  purchaseView = 1
  saved?: { value: AccessSave; keep: bigint[] }
  async getRoleAccess() {
    const sub = (subFeatureId: bigint, subFeatureName: string, on: number) => ({ subFeatureId, subFeatureName, status: on, isAdd: 0, isEdit: 0, isView: on })
    const features: FeatureAccess[] = [
      { featureId: 10n, featureName: 'Masters', status: 1, isAdd: 1, isEdit: 1, isView: 1, subFeatures: [] },
      { featureId: 30n, featureName: 'Purchase', module: 'purchase', status: this.purchaseView, isAdd: 0, isEdit: 0, isView: 0, subFeatures: [sub(31n, 'Purchase Orders', this.purchaseView), sub(32n, 'GRN', 0)] },
    ]
    return { billingAccess: { allowDiscount: 0, allowPriceOverride: 0, allowRefund: 0 }, features }
  }
  async saveRoleAccess(_account: Account, value: AccessSave, keep: bigint[] = []) { this.saved = { value, keep }; return 'saved' as const }
}
class Staff implements Pick<AuthStore, 'listPermissions'> {
  async listPermissions(): Promise<PermissionRow[]> { return [{ featureId: 2n, feature: 'User Access', featurePriority: 1, subFeatureId: 30n, subFeature: 'Access Levels', subFeaturePriority: 1, view: 1, add: 1, edit: 1 }] }
}

test('without Premium the Purchase entry is greyed out and its saved access is kept, not changed', async () => {
  let premium = false
  const roles = new Roles(), plans = { hasModule: async () => premium, plansWith: async () => ['Premium'] }
  const service = new AccessService(roles, new Staff() as unknown as AuthStore, plans)
  const read = await service.get(account(1), { roleId: 4 })
  const purchase = read.features.find(feature => feature.featureName === 'Purchase') as Record<string, unknown>
  assert.deepEqual([purchase.locked, purchase.lockedMessage], [true, 'Upgrade to Premium to access the Purchase module.'])
  assert.equal('locked' in read.features[0]!, false, 'sales features are unchanged')

  const grant = (subFeatureId: number, on: number) => ({ subFeatureId, status: on, isAdd: 0, isEdit: 0, isView: on })
  const body = (orders: number, grn: number) => ({ roleId: 4, billingAccess: { allowDiscount: 0, allowPriceOverride: 0, allowRefund: 0 }, features: [
    { featureId: 10, status: 1, isAdd: 1, isEdit: 1, isView: 1, subFeatures: [] },
    { featureId: 30, status: orders || grn ? 1 : 0, isAdd: 0, isEdit: 0, isView: 0, subFeatures: [grant(31, orders), grant(32, grn)] },
  ] })
  await assert.rejects(() => service.save(account(1), body(1, 1)), (error: { status: number; message: string }) => error.status === 403 && /Upgrade to Premium/.test(error.message))
  await service.save(account(1), body(1, 0))
  assert.deepEqual([roles.saved?.value.features.map(feature => feature.featureId), roles.saved?.keep], [[10n], [30n]], 'sent back as saved: Purchase rows kept as they are')

  premium = true
  await service.save(account(1), body(0, 1))
  assert.deepEqual([roles.saved?.value.features.map(feature => feature.featureId), roles.saved?.keep], [[10n, 30n], []], 'with Premium the change is saved')
  await service.save(account(1), { ...body(0, 0), features: body(0, 0).features.slice(0, 1) })
  assert.deepEqual(roles.saved?.keep, [30n], 'Purchase left out of the request is kept')
})

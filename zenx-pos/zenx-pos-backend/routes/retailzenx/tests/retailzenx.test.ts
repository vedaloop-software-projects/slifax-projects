import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { CredentialVault } from '../../../models/integrations/credential-vault.ts'
import type { BillRow, ItemResult, ProductResult, StoreLink } from '../../../models/retailzenx/prisma-store.ts'
import { decodeCursor, encodeCursor, generateKey, keyMatches, parseKey, productSchema, variantsOf, type BillCursor, type MasterKind, type ProductPayload } from '../../../models/retailzenx/sync.ts'
import { ApiError } from '../../auth/service.ts'
import { createApp } from '../../system/app.ts'
import { createRetailZenxRouter } from '../router.ts'
import { RetailZenxService } from '../service.ts'

const NOW = new Date('2026-12-19T06:00:00Z')
const settings = { posMachineNo: 90, userCode: 'ZX01', billModes: { sale: 'S', refund: 'R', cancelled: 'C' }, paymentCodes: { cash: 'CA', upi: 'UP' } }

class MemoryStore {
  links = new Map<bigint, StoreLink>()
  masters: Array<{ kind: MasterKind; items: unknown[] }> = []
  products: ProductPayload[] = []
  productResult: (product: ProductPayload) => ProductResult = product => ({ skuCode: product.SkuCode, status: 'created', productId: 50n, variants: [{ pluCode: product.SkuCode, variantId: 501n }] })
  billRows: BillRow[] = []
  billCalls: Array<{ cursor: BillCursor | null; from: Date; limit: number }> = []
  async link(clientId: bigint) { const link = this.links.get(clientId); return link ? structuredClone(link) : null }
  async saveLink(clientId: bigint, _adminId: bigint, input: { environment?: 'sandbox' | 'production'; encryptedCredentials?: string; publicConfig?: Record<string, unknown>; status?: string }) {
    const link = this.links.get(clientId)!
    const current = link.integration ?? { status: 'pending', environment: 'sandbox' as const, encryptedCredentials: '', publicConfig: {}, createdAt: NOW }
    link.integration = { ...current, ...(input.environment ? { environment: input.environment } : {}), ...(input.encryptedCredentials !== undefined ? { encryptedCredentials: input.encryptedCredentials } : {}), ...(input.status ? { status: input.status } : {}), publicConfig: { ...current.publicConfig, ...(input.publicConfig ?? {}) } }
  }
  async upsertMasters(_clientId: bigint, kind: MasterKind, items: Array<{ code: string }>): Promise<ItemResult[]> { this.masters.push({ kind, items }); return items.map(item => ({ code: item.code, status: 'created' })) }
  async masterIds() { return {} as never }
  async upsertProduct(_clientId: bigint, product: ProductPayload): Promise<ProductResult> { this.products.push(product); return this.productResult(product) }
  async paymentModes() { return [{ name: 'Cash', active: true }, { name: 'Card', active: true }] }
  async billsAfter(_clientId: bigint, cursor: BillCursor | null, from: Date, limit: number) { this.billCalls.push({ cursor, from, limit }); return { rows: this.billRows, more: false } }
}

const retailStore = (): StoreLink => ({ clientId: 7n, businessName: 'FreshMart Supermarket', businessType: 'Retail', timeZone: 'Asia/Kolkata', storeActive: true, integration: null })

function setup() {
  const store = new MemoryStore(), vault = new CredentialVault(randomBytes(32).toString('base64')), bumps: string[] = []
  store.links.set(7n, retailStore())
  const cache = { increment: async (key: string) => { bumps.push(key); return 1 } } as never
  return { store, bumps, service: new RetailZenxService(store as never, vault, cache, () => NOW) }
}
async function linked() {
  const ctx = setup()
  const generated = await ctx.service.generateKey(7n, 1n, { environment: 'sandbox' })
  await ctx.service.adminSave(7n, 1n, { enabled: true, settings })
  return { ...ctx, key: generated.key, auth: `Bearer ${generated.key}` }
}

const bill = (overrides: Partial<BillRow> = {}): BillRow => ({
  table: 'bill', billNum: 315, billDate: new Date('2026-12-18T10:12:10Z'), updatedAt: new Date('2026-12-18T10:12:11Z'), userId: 3n, smCode: 'S12', customerMobile: '919000000012',
  totalAmount: 540, subTotal: 514.29, netAmount: 540, discountPercent: 0, discountValue: 0, otherCharges: 0, roundOff: 0, gstAmount: 25.71, exclusiveNet: 514.29, billMode: 1, refundAgainst: null, narration: null,
  lines: [{ lineNum: 1, skuCode: '100245', pluCode: '100245-01', categoryCode: 'GRO1', taxCode: 'B', qty: 3, salePrice: 180, priceOverride: 0, discountPercent: 0, discountValue: 0, voidFlag: 0, billMode: 1, gstPercent: 5, gstAmount: 25.71, costPrice: 147, smCode: 'S12' }],
  payments: [{ mode: 'Cash', amount: 500, tenderedChange: 0 }, { mode: 'Card', amount: 40, tenderedChange: 0 }], ...overrides,
})

// ---------------------------------------------------------------- key

test('key: store id inside, only its hash compared, test and live told apart', () => {
  const key = generateKey(7n, 'sandbox')
  assert.match(key.key, /^rzx_test_7_[A-Za-z0-9_-]{43}$/)
  assert.equal(key.last4, key.key.slice(-4))
  assert.deepEqual(parseKey(`Bearer ${key.key}`), { key: key.key, environment: 'sandbox', clientId: 7n })
  assert.equal(parseKey(`Bearer ${generateKey(9n, 'production').key}`)?.environment, 'production')
  assert.equal(parseKey('Bearer eyJhbGciOiJIUzI1NiJ9.x.y'), null)
  assert.equal(parseKey(undefined), null)
  assert.equal(keyMatches(key.key, key.hash), true)
  assert.equal(keyMatches(generateKey(7n, 'sandbox').key, key.hash), false)
  assert.equal(keyMatches(key.key, undefined), false)
})

test('admin: the key is shown once, kept only as a hash, and a new key replaces the old one', async () => {
  const { service, store } = setup()
  await assert.rejects(service.adminSave(7n, 1n, { enabled: true, settings }), /Generate a sync key/)
  const first = await service.generateKey(7n, 1n, { environment: 'sandbox' })
  const saved = store.links.get(7n)!.integration!
  assert.equal(saved.status, 'active')
  assert.equal(saved.encryptedCredentials.includes(first.key), false)
  assert.equal(saved.publicConfig.keyLast4, first.key.slice(-4))
  assert.equal(saved.publicConfig.goLiveAt, NOW.toISOString())
  assert.equal(first.hasKey, true)
  assert.equal('key' in (await service.adminView(7n)), false)
  await service.authenticate(`Bearer ${first.key}`)
  const second = await service.generateKey(7n, 1n, { environment: 'sandbox' })
  await assert.rejects(service.authenticate(`Bearer ${first.key}`), (error: unknown) => error instanceof ApiError && error.status === 401)
  await service.authenticate(`Bearer ${second.key}`)
  assert.equal(store.links.get(7n)!.integration!.publicConfig.goLiveAt, NOW.toISOString())
})

test('auth: wrong key, wrong environment, switched off, inactive store and restaurants are refused', async () => {
  const { service, store, key } = await linked()
  await assert.rejects(service.authenticate(undefined), (error: unknown) => error instanceof ApiError && error.status === 401)
  await assert.rejects(service.authenticate(`Bearer ${key.replace('rzx_test_', 'rzx_live_')}`), (error: unknown) => error instanceof ApiError && error.status === 401)
  await assert.rejects(service.authenticate(`Bearer ${key.replace('_7_', '_8_')}`), (error: unknown) => error instanceof ApiError && error.status === 401)
  await service.adminSave(7n, 1n, { enabled: false, settings })
  await assert.rejects(service.authenticate(`Bearer ${key}`), (error: unknown) => error instanceof ApiError && error.status === 403 && /switched off/.test(error.message))
  await service.adminSave(7n, 1n, { enabled: true, settings })
  store.links.get(7n)!.storeActive = false
  await assert.rejects(service.authenticate(`Bearer ${key}`), /inactive/)
  store.links.get(7n)!.storeActive = true
  store.links.get(7n)!.businessType = 'Food & Beverage'
  await assert.rejects(service.authenticate(`Bearer ${key}`), /retail stores only/)
})

// ---------------------------------------------------------------- masters and products

test('masters: unknown kind refused, each item checked, duplicates and bad rows reported per row', async () => {
  const { service, store, auth, bumps } = await linked()
  const ctx = await service.authenticate(auth)
  await assert.rejects(service.masters(ctx, 'departments', { items: [{ code: 'D1', name: 'Dept' }] }), /Unknown master kind/)
  const reply = await service.masters(ctx, 'taxes', { items: [{ code: 'B', name: 'GST 5%', percent: '5' }, { code: 'B', name: 'again', percent: 5 }, { code: 'C', name: 'GST 12%' }, { code: 12, name: 'GST 12', percent: 12 }] })
  assert.deepEqual(reply.results.map(row => row.status), ['created', 'error', 'error', 'created'])
  assert.match(reply.results[1]!.message!, /sent twice/)
  assert.equal(reply.results[2]!.message, 'percent is missing.')
  assert.deepEqual(store.masters[0]!.items.map(item => (item as { code: string }).code), ['B', '12'])
  assert.deepEqual(bumps, ['products-version:7', 'master-version:7'])
  await assert.rejects(service.masters(ctx, 'brands', { items: [] }), /at least one item/)
})

test('products: SkuMaster and PLUs read, the path SkuCode wins, store errors become 422', async () => {
  const { service, store, auth } = await linked()
  const ctx = await service.authenticate(auth)
  const saved = await service.product(ctx, '100245', { SkuCode: 'ignored', SkuDesc: 'Sunflower Oil 1L', CatgCode: 'GRO1', TaxCode: 'B', Price: '170', MRP: 180, OpenRate: 'Y', plus: [{ PluCode: '100245-01', SalePrice: 170 }] })
  assert.equal(saved.status, 'created')
  assert.equal(store.products[0]!.SkuCode, '100245')
  assert.equal(store.products[0]!.Price, 170)
  assert.equal(store.products[0]!.OpenRate, true)
  await assert.rejects(service.product(ctx, '100246', { SkuDesc: 'No category', TaxCode: 'B' }), (error: unknown) => error instanceof ApiError && error.status === 422 && error.message === 'CatgCode is missing.')
  store.productResult = product => ({ skuCode: product.SkuCode, status: 'error', message: 'CatgCode GRO9 is not in ZenxPOS yet. Send the category first.' })
  await assert.rejects(service.product(ctx, '100247', { SkuDesc: 'x', CatgCode: 'GRO9', TaxCode: 'B' }), /GRO9 is not in ZenxPOS yet/)
})

test('products: a SKU without PLUs is one variant named after the SKU; PLU prices fall back to the SKU', () => {
  const single = productSchema.parse({ SkuCode: 100245, SkuDesc: 'Oil', CatgCode: 'G', TaxCode: 'B', Price: 170, MRP: 180, CostPrice: 147, Lastcost: 140, PackSize: '1 L' })
  assert.equal(single.SkuCode, '100245')
  assert.deepEqual(variantsOf(single).map(v => [v.variantCode, v.salePrice, v.mrp, v.basicCost, v.packSize]), [['100245', 170, 180, 140, '1 L']])
  const withPlus = productSchema.parse({ SkuCode: 'S1', SkuDesc: 'Shirt', CatgCode: 'G', TaxCode: 'B', Price: 500, MRP: 600, plus: [{ PluCode: 'S1-M', SalePrice: 520 }, { PluCode: 'S1-L' }] })
  assert.deepEqual(variantsOf(withPlus).map(v => [v.variantCode, v.salePrice, v.mrp, v.priority]), [['S1-M', 520, 600, 1], ['S1-L', 500, 600, 2]])
  assert.equal(productSchema.safeParse({ SkuCode: 'S1', SkuDesc: 'x', CatgCode: 'G', TaxCode: 'B', plus: [{ PluCode: 'A' }, { PluCode: 'a' }] }).success, false)
})

test('bulk: each product stands alone; counts and per-row results in input order', async () => {
  const { service, store, auth } = await linked()
  const ctx = await service.authenticate(auth)
  store.productResult = product => product.SkuCode === 'B' ? { skuCode: 'B', status: 'updated' } : { skuCode: product.SkuCode, status: 'created' }
  const reply = await service.bulk(ctx, { products: [
    { SkuCode: 'A', SkuDesc: 'A', CatgCode: 'G', TaxCode: 'T' }, { SkuCode: 'B', SkuDesc: 'B', CatgCode: 'G', TaxCode: 'T' },
    { SkuCode: 'C', SkuDesc: 'C', TaxCode: 'T' }, { SkuCode: 'a', SkuDesc: 'dup', CatgCode: 'G', TaxCode: 'T' },
  ] })
  assert.deepEqual({ created: reply.created, updated: reply.updated, failed: reply.failed }, { created: 1, updated: 1, failed: 2 })
  assert.deepEqual(reply.results.map(row => [row.skuCode, row.status]), [['A', 'created'], ['B', 'updated'], ['C', 'error'], ['a', 'error']])
  await assert.rejects(service.bulk(ctx, { products: new Array(501).fill({}) }), /At most 500/)
})

// ---------------------------------------------------------------- bills

test('bills: RetailZenx shape, store-local BillDate, mapped codes and a cursor that moves on', async () => {
  const { service, store, auth } = await linked()
  const ctx = await service.authenticate(auth)
  store.billRows = [bill(), bill({ billNum: 316, billMode: 4, refundAgainst: '315', updatedAt: new Date('2026-12-18T10:20:00Z'), payments: [{ mode: 'UPI', amount: 180, tenderedChange: 1 }] })]
  const reply = await service.bills(ctx, {})
  assert.equal(store.billCalls[0]!.cursor, null)
  assert.equal(store.billCalls[0]!.from.toISOString(), NOW.toISOString())
  assert.equal(store.billCalls[0]!.limit, 100)
  const first = reply.bills[0]!
  assert.deepEqual({ ...first.billMast }, {
    BillNo: 315, BillDate: '2026-12-18T15:42:10', PosMachineNo: 90, UserId: 'ZX01', ShiftNo: 1, SalesmanCode: 'S12', GrossTotal: 540, SubTotal: 514.29, NettTotal: 540, MdiscountPer: 0, MdiscountAmount: 0,
    OtherCharges: 0, TaxAmount: 25.71, TaxExcludedAmount: 514.29, ExclGstSales: 514.29, RoundValue: 0, BillMode: 'S', RefundAgainstReceipt: null, VipCode: '9000000012', Narration: null,
  })
  assert.equal(first.billTran[0]!.SkuCode, '100245')
  assert.equal(first.billTran[0]!.ReportSKU, '100245-01')
  assert.equal(first.billTran[0]!.VoidFlag, 'N')
  // Card has no mapping, so it falls back to its first letters; super admin shows that so it can be mapped.
  assert.deepEqual(first.billPay.map(pay => pay.PaymentCode), ['CA', 'CA'])
  assert.deepEqual((await service.adminView(7n)).paymentModes, [{ name: 'Cash', active: true, code: 'CA', mapped: true }, { name: 'Card', active: true, code: 'CA', mapped: false }])
  assert.equal(reply.bills[1]!.billMast.BillMode, 'R')
  assert.equal(reply.bills[1]!.billMast.RefundAgainstReceipt, 315)
  assert.equal(reply.bills[1]!.billPay[0]!.PaymentCode, 'UP')
  assert.equal(reply.bills[1]!.billPay[0]!.TenderedChange, 'Y')
  assert.deepEqual(decodeCursor(reply.nextCursor!), { updatedAt: new Date('2026-12-18T10:20:00Z'), billDate: new Date('2026-12-18T10:12:10Z'), billNum: 316 })
  store.billRows = []
  const empty = await service.bills(ctx, { cursor: reply.nextCursor, limit: '20' })
  assert.deepEqual(store.billCalls[1]!.cursor, decodeCursor(reply.nextCursor!))
  assert.equal(store.billCalls[1]!.limit, 20)
  assert.equal(empty.nextCursor, reply.nextCursor)
  await assert.rejects(service.bills(ctx, { cursor: 'not-a-cursor' }), (error: unknown) => error instanceof ApiError && error.status === 422)
})

test('bills: cancelled bills map to the cancel code, and no POS number means no bills', async () => {
  const { service, store, auth } = await linked()
  const ctx = await service.authenticate(auth)
  store.billRows = [bill({ billMode: 5 })]
  assert.equal((await service.bills(ctx, {})).bills[0]!.billMast.BillMode, 'C')
  await service.adminSave(7n, 1n, { enabled: true, settings: { ...settings, posMachineNo: null } })
  await assert.rejects(service.bills(await service.authenticate(auth), {}), (error: unknown) => error instanceof ApiError && error.status === 409)
  const cursor = { updatedAt: new Date('2026-12-18T10:00:00Z'), billDate: new Date('2026-12-18T09:00:00Z'), billNum: 4 }
  assert.deepEqual(decodeCursor(encodeCursor(cursor)), cursor)
})

// ---------------------------------------------------------------- HTTP

test('HTTP: key required, PUT bodies read, errors in the { errors } shape', async () => {
  const { service, auth } = await linked()
  const server = createServer(createApp(undefined, [createRetailZenxRouter(service)]))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/retailzenx/v1`
  try {
    const anonymous = await fetch(`${base}/status`)
    assert.equal(anonymous.status, 401)
    assert.match((await anonymous.json() as { errors: string }).errors, /store sync key/)
    const status = await fetch(`${base}/status`, { headers: { Authorization: auth } })
    assert.equal(status.status, 200)
    assert.equal((await status.json() as { data: { posMachineNo: number } }).data.posMachineNo, 90)
    const put = await fetch(`${base}/masters/brands`, { method: 'PUT', headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ items: [{ code: 'FRDM', name: 'Freedom' }] }) })
    assert.equal(put.status, 200)
    assert.equal((await put.json() as { data: { results: Array<{ status: string }> } }).data.results[0]!.status, 'created')
    const product = await fetch(`${base}/products/100245`, { method: 'PUT', headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ SkuDesc: 'Oil', CatgCode: 'G', TaxCode: 'B' }) })
    assert.equal(product.status, 200)
    const bulk = await fetch(`${base}/products/bulk`, { method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ products: [{ SkuCode: 'X', SkuDesc: 'X', CatgCode: 'G', TaxCode: 'B' }] }) })
    assert.equal((await bulk.json() as { data: { created: number } }).data.created, 1)
  } finally { server.close() }
})

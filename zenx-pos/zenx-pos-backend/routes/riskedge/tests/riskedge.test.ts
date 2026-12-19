import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import type { Account } from '../../../models/auth/contracts.ts'
import { CredentialVault } from '../../../models/integrations/credential-vault.ts'
import type { IntegrationEnvironment, IntegrationStore } from '../../../models/integrations/contracts.ts'
import { RiskEdgeGateway } from '../../../models/riskedge/gateway.ts'
import { clientIdOfShop, expiryDate, exportSchema, firstProblem, matchLine, recalculatedTotal, reviewFlags, verifySignature, type CatalogVariant } from '../../../models/riskedge/invoice.ts'
import type { ImportContent, ImportRow, InvoiceImportStore } from '../../../models/riskedge/prisma-store.ts'
import { ApiError, type AuthService } from '../../auth/service.ts'
import { createApp } from '../../system/app.ts'
import { createRiskEdgeRouter } from '../router.ts'
import { posUserId, RiskEdgeService } from '../service.ts'

const SECRET = 'test-webhook-secret', NOW = new Date('2026-12-18T10:00:00Z'), TS = String(Math.floor(NOW.getTime() / 1000))
const account = { user: { id: 12n, mobile: '9000000012', isAdmin: 1 }, client: { id: 7n } } as Account

const bill = (overrides: Record<string, unknown> = {}) => ({
  event: 'invoice.exported', documentId: 're_doc_81f2-p1', externalShopId: 'zenx-7', exportedBy: '9000000012', exportedAt: '2026-12-18T09:59:00Z',
  source: { fileName: 'SBT_0412.pdf', pages: [1], pageConfidence: [0.94] },
  invoice: { documentType: 'Tax Invoice', number: 'SBT/2526/0412', date: '2026-12-17', dueDate: null, poNumber: null, poDate: null, ewayBillNo: null, vehicleNo: 'TS09EA1234', transporter: null, placeOfSupply: '36-Telangana', irn: null },
  supplier: { name: 'Sri Balaji Traders', address: null, gstin: '36AAACS1234K1Z2', state: 'Telangana', stateCode: '36', pan: null, phone: null, email: null, fssai: null, drugLicence: null },
  buyer: { name: 'FreshMart', address: null, gstin: '36ABCDE1234F1Z5', state: null, stateCode: null, pan: null, phone: null, email: null, fssai: null, drugLicence: null },
  consignee: null,
  lines: [{ serial: 1, description: 'Sunflower Oil 1L', hsn: '1512', ean: '8901234567890', itemCode: 'SO1L', batch: 'B2611', expiry: '2027-05', mrp: 175, qty: 120, freeQty: 6, unit: 'PCS', packSize: '1 L', rate: 142.5, rateInclTax: null, gross: 17100, discountPercent: 0, discountAmount: 0, schemeAmount: 0, taxable: 17100, gstPercent: 5, cgstPercent: 2.5, cgst: 427.5, sgstPercent: 2.5, sgst: 427.5, igstPercent: 0, igst: 0, cess: 0, net: 17955 }],
  taxSummary: [], totals: { subtotal: 17100, taxable: 17100, totalTax: 855, cgst: 427.5, sgst: 427.5, igst: 0, cess: 0, freight: 0, otherCharges: [], discount: 0, tcs: 0, roundOff: 0, grandTotal: 17955, totalQty: 126, itemCount: 1 },
  other: null, annotations: [], extra: [], ...overrides,
})
const sign = (raw: Buffer, timestamp = TS, secret = SECRET) => `sha256=${createHmac('sha256', secret).update(`${timestamp}.`).update(raw).digest('hex')}`

const OIL: CatalogVariant = { productId: 50n, variantId: 501n, name: 'Sunflower Oil 1L', shortName: 'SF Oil 1L', productCode: 'P-OIL', variantCode: 'V-OIL', ean: '8901234567890', hsn: '15121910', variantCount: 1 }

class MemoryImports implements InvoiceImportStore {
  rows: Array<ImportRow & { clientId: bigint }> = []
  supplierId: bigint | null = 3n
  catalogRows: CatalogVariant[] = [OIL]
  entered: string | null = null
  gstin: string | null = '36ABCDE1234F1Z5'
  next = 0n
  async findByDocument(clientId: bigint, documentId: string) { return this.rows.find(row => row.clientId === clientId && row.documentId === documentId) ?? null }
  async findSameBill(clientId: bigint, input: { supplierInvoiceNo: string; supplierGstin: string | null; supplierName: string; documentId: string }) {
    return this.rows.find(row => row.clientId === clientId && row.supplierInvoiceNo === input.supplierInvoiceNo && row.status !== 'discarded' && row.documentId !== input.documentId && row.supplierGstin === input.supplierGstin) ?? null
  }
  async enteredBill() { return this.entered }
  async storeGstin() { return this.gstin }
  async matchSupplier() { return this.supplierId }
  async catalog() { return this.catalogRows }
  async variants(_clientId: bigint, ids: bigint[]) {
    return new Map(ids.filter(id => id === 501n).map(id => [id, { productId: 50n, variantId: id, name: 'Sunflower Oil 1L', shortName: 'SF Oil', productCode: 'P-OIL', variantCode: 'V-OIL', eanCode: '8901234567890', packSize: '1 L', mrp: 180, basicCost: 140, costPrice: 147, salePrice: 170, taxPercent: 5, stock: 3, categoryId: 1n, subCategoryId: null, brandId: null, hsn: '15121910', baseUnit: 'PCS' }]))
  }
  async create(clientId: bigint, documentId: string, content: ImportContent, now: Date) {
    this.next += 1n
    this.rows.push({ ...content, clientId, id: this.next * 10n, documentId, draftNumber: this.next, status: 'pending', receivedCount: 1, grnId: null, createdAt: now, updatedAt: now })
    return this.next
  }
  async replace(clientId: bigint, id: bigint, content: ImportContent, now: Date) {
    const row = this.rows.find(item => item.clientId === clientId && item.id === id && item.status !== 'converted')
    if (!row) return false
    Object.assign(row, content, { status: 'pending', receivedCount: row.receivedCount + 1, updatedAt: now })
    return true
  }
  async touch(_clientId: bigint, id: bigint) { const row = this.rows.find(item => item.id === id); if (row) row.receivedCount += 1 }
  async list(clientId: bigint, status: string | null) { return this.rows.filter(row => row.clientId === clientId && (!status || row.status === status)) }
  async get(clientId: bigint, id: bigint) { return this.rows.find(row => row.clientId === clientId && row.id === id) ?? null }
  async claim(clientId: bigint, id: bigint) { const row = await this.get(clientId, id); if (!row || row.status !== 'pending') return false; row.status = 'converted'; return true }
  async finish(clientId: bigint, id: bigint, grnId: bigint) { const row = await this.get(clientId, id); if (row) row.grnId = grnId }
  async release(clientId: bigint, id: bigint) { const row = await this.get(clientId, id); if (row && row.status === 'converted' && !row.grnId) row.status = 'pending' }
  async discard(clientId: bigint, id: bigint) { const row = await this.get(clientId, id); if (!row || row.status !== 'pending') return false; row.status = 'discarded'; return true }
}

function setup(options: { credentials?: Record<string, string> | null; environment?: IntegrationEnvironment; fetch?: typeof globalThis.fetch; saveGrn?: () => Promise<{ id: bigint; number: string; status: string }> } = {}) {
  const vault = new CredentialVault(randomBytes(32).toString('base64'))
  const credentials = options.credentials === undefined ? { clientCode: 'FMS_TEST', ssoSecret: 'sso-test-secret', webhookSecret: SECRET } : options.credentials
  const integrations = { listForTenant: async () => [{ code: 'riskedge', requestStatus: credentials ? 'configured' : 'requested' }], findActive: async (clientId: bigint, code: string) => credentials && clientId === 7n && code === 'riskedge' ? { environment: options.environment ?? 'sandbox', encryptedCredentials: vault.encrypt(credentials, 7n, 'riskedge'), publicConfig: {} } : null } as unknown as IntegrationStore
  const imports = new MemoryImports(), saved: unknown[] = []
  const grns = { saveGrn: async (_account: Account, _id: bigint | null, body: unknown) => { saved.push(body); return options.saveGrn ? options.saveGrn() : { id: 900n, number: 'GRN-00045', status: 'draft' } } }
  const gateway = new RiskEdgeGateway(options.fetch ?? (async () => { throw new Error('no network in tests') }))
  return { service: new RiskEdgeService(imports, integrations, grns, vault, gateway, () => NOW), imports, saved }
}
const send = (service: RiskEdgeService, body: unknown, headers: { timestamp?: string; signature?: string; event?: string } = {}) => {
  const raw = Buffer.from(JSON.stringify(body))
  return service.receive(raw, { timestamp: TS, signature: sign(raw), event: 'invoice.exported', ...headers })
}

// ---------------------------------------------------------------- pure rules

test('signature: exact bytes, constant secret and a 5 minute window', () => {
  const raw = Buffer.from('{"a":1}')
  assert.equal(verifySignature(raw, TS, sign(raw), SECRET, NOW.getTime()), true)
  assert.equal(verifySignature(raw, TS, sign(raw).toUpperCase().replace('SHA256=', 'sha256='), SECRET, NOW.getTime()), true)
  assert.equal(verifySignature(Buffer.from('{"a": 1}'), TS, sign(raw), SECRET, NOW.getTime()), false)
  assert.equal(verifySignature(raw, TS, sign(raw, TS, 'other'), SECRET, NOW.getTime()), false)
  const old = String(Number(TS) - 301)
  assert.equal(verifySignature(raw, old, sign(raw, old), SECRET, NOW.getTime()), false)
  assert.equal(verifySignature(raw, undefined, sign(raw), SECRET, NOW.getTime()), false)
})

test('shop id, expiry months and owner-worded problems', () => {
  assert.equal(clientIdOfShop('zenx-7'), 7n)
  assert.equal(clientIdOfShop('zenx-07'), null)
  assert.equal(clientIdOfShop('shop-7'), null)
  assert.equal(expiryDate('2027-05'), '2027-05-31')
  assert.equal(expiryDate('2028-02'), '2028-02-29')
  assert.equal(expiryDate('2027-13'), null)
  assert.equal(expiryDate('2027-02-30'), null)
  const lines = bill().lines.map((line, index) => index === 0 ? { ...line, qty: null } : line)
  const parsed = exportSchema.safeParse(bill({ lines: [...lines, ...lines] }))
  assert.equal(parsed.success, false)
  assert.equal(firstProblem(parsed.error!), 'Line 1: qty is missing.')
  const noRate = exportSchema.safeParse(bill({ lines: [{ ...bill().lines[0], rate: null, taxable: null }] }))
  assert.equal(firstProblem(noRate.error!), 'Line 1: rate or taxable is missing.')
  const badDate = exportSchema.safeParse(bill({ invoice: { ...bill().invoice, date: '2026-02-30' } }))
  assert.equal(firstProblem(badDate.error!), 'invoice.date is not a valid date (YYYY-MM-DD).')
})

test('matching: EAN, then item code, then name with HSN; ambiguous stays unmatched', () => {
  const line = exportSchema.parse(bill()).lines[0]!
  assert.equal(matchLine(line, [OIL])?.matchedBy, 'ean')
  assert.equal(matchLine({ ...line, ean: null }, [OIL])?.matchedBy, 'name') // the supplier's own item code is not ours
  assert.equal(matchLine({ ...line, ean: null, itemCode: 'v-oil' }, [OIL])?.matchedBy, 'item_code')
  assert.equal(matchLine({ ...line, ean: null, itemCode: null, description: '  sunflower  oil 1l ' }, [OIL])?.matchedBy, 'name')
  assert.equal(matchLine({ ...line, ean: null, itemCode: null, hsn: '2201' }, [OIL]), null)
  const twin = { ...OIL, productId: 51n, variantId: 511n, ean: '8901234567890' }
  assert.equal(matchLine({ ...line, itemCode: null }, [OIL, twin]), null)
  assert.equal(matchLine({ ...line, ean: null, itemCode: null }, [{ ...OIL, variantCount: 2 }]), null)
})

test('totals and flags', () => {
  const invoice = exportSchema.parse(bill())
  assert.equal(recalculatedTotal(invoice), 17955)
  assert.deepEqual(reviewFlags(invoice, { supplierMatched: true, matches: [{ productId: '50', variantId: '501', name: 'Oil', matchedBy: 'ean' }], storeGstin: '36abcde1234f1z5' }), [])
  const off = exportSchema.parse(bill({ totals: { ...bill().totals, grandTotal: 17960 }, source: { fileName: 'x.pdf', pages: [1], pageConfidence: [0.7] }, invoice: { ...bill().invoice, documentType: 'Credit Note' } }))
  assert.deepEqual(reviewFlags(off, { supplierMatched: false, matches: [null], storeGstin: '29AAAAA0000A1Z5' }), ['new_supplier', 'unmatched_lines', 'totals_mismatch', 'low_confidence', 'buyer_gstin_mismatch', 'credit_note'])
  // No net printed: taxable + GST % (+ freight, TCS, round-off, less bill discount).
  const computed = exportSchema.parse(bill({ lines: [{ ...bill().lines[0], net: null, cgst: null, sgst: null, igst: null, taxable: null, gross: null, discountAmount: null, discountPercent: 10 }], totals: { ...bill().totals, freight: 100, tcs: 5, roundOff: -0.25, discount: 50 } }))
  assert.equal(recalculatedTotal(computed), Math.round((120 * 142.5 * 0.9 * 1.05 + 100 + 5 - 0.25 - 50) * 100) / 100)
})

// ---------------------------------------------------------------- webhook

test('webhook: created, duplicate, updated, then refused once it is a GRN', async () => {
  const { service, imports } = setup()
  assert.deepEqual(await send(service, bill()), { status: 201, body: { status: 'created', draftNumber: 'PI-DRAFT-00001', flags: [] } })
  assert.deepEqual(await send(service, bill({ exportedAt: '2026-12-18T09:59:30Z' })), { status: 200, body: { status: 'duplicate', draftNumber: 'PI-DRAFT-00001' } })
  const changed = await send(service, bill({ lines: [{ ...bill().lines[0], qty: 100, gross: 14250, taxable: 14250, cgst: 356.25, sgst: 356.25, net: 14962.5 }], totals: { ...bill().totals, grandTotal: 14962.5 } }))
  assert.deepEqual(changed, { status: 200, body: { status: 'updated', draftNumber: 'PI-DRAFT-00001', flags: [] } })
  assert.equal(imports.rows.length, 1)
  assert.equal(imports.rows[0]!.receivedCount, 3)
  await service.createGrn(account, imports.rows[0]!.id, { any: 'grn body' })
  const late = await send(service, bill({ totals: { ...bill().totals, roundOff: 0.4, grandTotal: 17955.4 } }))
  assert.equal(late.status, 409)
  assert.equal((late.body.error as { code: string }).code, 'already_posted')
})

test('webhook: the same bill under a new documentId is refused, as is one already entered', async () => {
  const { service, imports } = setup()
  await send(service, bill())
  const again = await send(service, bill({ documentId: 're_doc_new' }))
  assert.equal(again.status, 409)
  assert.match((again.body.error as { message: string }).message, /already sent to ZenxPOS as PI-DRAFT-00001/)
  imports.entered = 'GRN-00012'
  const entered = await send(service, bill({ documentId: 're_doc_other', invoice: { ...bill().invoice, number: 'SBT/2526/0499' } }))
  assert.equal(entered.status, 409)
  assert.match((entered.body.error as { message: string }).message, /already entered in ZenxPOS as GRN-00012/)
})

test('webhook: signature, shop, event and body are checked before anything is saved', async () => {
  const { service, imports } = setup()
  assert.equal((await send(service, bill(), { signature: 'sha256=00' })).status, 401)
  assert.deepEqual((await send(service, bill(), { timestamp: String(Number(TS) - 600) })).body, { error: { code: 'invalid_signature', message: 'Could not send. Contact support.' } })
  assert.equal((await send(service, bill({ externalShopId: 'zenx-8' }))).status, 404)
  assert.equal((await send(service, bill(), { event: 'invoice.deleted' })).status, 400)
  const missing = await send(service, bill({ supplier: { ...bill().supplier, name: '' } }))
  assert.deepEqual(missing, { status: 422, body: { error: { code: 'invalid_invoice', message: 'supplier.name is missing.' } } })
  assert.equal((await service.receive(Buffer.from('not json'), { timestamp: TS, signature: 'x', event: 'invoice.exported' })).status, 400)
  assert.equal(imports.rows.length, 0)
  const unlinked = setup({ credentials: null })
  assert.equal((await send(unlinked.service, bill())).status, 404)
})

test('webhook: new supplier and unmatched lines are flagged, and a discarded bill comes back', async () => {
  const { service, imports } = setup()
  imports.supplierId = null
  imports.catalogRows = []
  const reply = await send(service, bill())
  assert.deepEqual(reply.body.flags, ['new_supplier', 'unmatched_lines'])
  await service.discard(account, imports.rows[0]!.id)
  assert.equal(imports.rows[0]!.status, 'discarded')
  assert.equal((await send(service, bill())).body.status, 'updated')
  assert.equal(imports.rows[0]!.status, 'pending')
})

// ---------------------------------------------------------------- app side

test('review: GRN form values from the bill, and saving it once', async () => {
  const { service, imports, saved } = setup()
  await send(service, bill({ totals: { ...bill().totals, freight: 50, tcs: 2, grandTotal: 18007 } }))
  const id = imports.rows[0]!.id
  const detail = await service.get(account, id)
  assert.equal(detail.draftNumber, 'PI-DRAFT-00001')
  assert.equal(detail.grnDraft.supplierId, 3n)
  assert.equal(detail.grnDraft.supplierInvoiceDate, '17-12-2026')
  assert.equal(detail.supplierInvoiceDate, '17-12-2026')
  assert.match(detail.grnDraft.remarks, /Freight 50, TCS 2/)
  assert.deepEqual(detail.grnDraft.lines[0], {
    variantId: '501', matchedBy: 'ean',
    product: { productId: '50', productName: 'Sunflower Oil 1L', productCode: 'P-OIL', variantCode: 'V-OIL', eanCode: '8901234567890', packSize: '1 L', hsn: '15121910', baseUnit: 'PCS', taxPercent: 5, mrp: 180, salePrice: 170 },
    description: 'Sunflower Oil 1L', hsn: '1512', ean: '8901234567890', itemCode: 'SO1L', unit: 'PCS', packSize: '1 L', gstPercent: 5,
    receivedQty: 120, freeQty: 6, rate: 142.5, mrp: 175, discountPercent: 0, schemeAmount: 0, batchNo: 'B2611', expiryDate: '31-05-2027', taxable: 17100, net: 17955,
  })
  assert.deepEqual(Object.keys(await service.list(account, {})), ['enabled', 'requested', 'rows'])
  assert.equal((await service.list(account, {})).requested, false)
  assert.deepEqual(await setup({ credentials: null }).service.list(account, {}), { enabled: false, requested: true, rows: [] })
  assert.equal((await service.list(account, {})).enabled, true)
  assert.equal((await service.list(account, {})).rows.length, 1)
  const grn = await service.createGrn(account, id, { supplierId: '3', lines: [] })
  assert.deepEqual(grn, { id: 900n, number: 'GRN-00045', status: 'draft', draftNumber: 'PI-DRAFT-00001' })
  assert.equal(saved.length, 1)
  assert.equal(imports.rows[0]!.grnId, 900n)
  await assert.rejects(service.createGrn(account, id, {}), (error: unknown) => error instanceof ApiError && error.status === 409)
  await assert.rejects(service.discard(account, id), (error: unknown) => error instanceof ApiError && error.status === 409)
  assert.equal((await service.list(account, {})).rows.length, 0)
  assert.equal((await service.list(account, { status: 'converted' })).rows.length, 1)
})

test('review: a printed discount amount becomes Disc %, and an inactive product is picked again', async () => {
  const { service, imports } = setup()
  imports.catalogRows = [{ ...OIL, variantId: 777n }]
  await send(service, bill({ lines: [{ ...bill().lines[0], discountPercent: null, discountAmount: 855 }] }))
  const line = (await service.get(account, imports.rows[0]!.id)).grnDraft.lines[0]!
  assert.equal(line.discountPercent, 5)
  assert.equal(line.variantId, null)
  assert.equal(line.product, null)
})

test('review: a GRN that fails to save leaves the bill pending', async () => {
  const { service, imports } = setup({ saveGrn: async () => { throw new ApiError(422, 'Add at least one product.') } })
  await send(service, bill())
  await assert.rejects(service.createGrn(account, imports.rows[0]!.id, {}), /Add at least one product/)
  assert.equal(imports.rows[0]!.status, 'pending')
})

// ---------------------------------------------------------------- sign-in link

test('launch: asks RiskEdge for a one-time link with the store client code and the cashier id', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fetch = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response(JSON.stringify({ url: 'https://invoice-vision-staging.riskedgesolutions.com/sso#t=abc', expires_in: 60, expires_at: '2026-12-18T10:01:00Z' }), { status: 200 }) }) as unknown as typeof globalThis.fetch
  const { service } = setup({ fetch })
  const link = await service.launch(account)
  assert.deepEqual(link, { url: 'https://invoice-vision-staging.riskedgesolutions.com/sso#t=abc', expiresAt: '2026-12-18T10:01:00Z', externalShopId: 'zenx-7' })
  assert.equal(calls[0]!.url, 'https://ocr-server-staged.riskedgesolutions.com/v1/sso/launch-link')
  assert.equal((calls[0]!.init.headers as Record<string, string>).Authorization, 'Bearer sso-test-secret')
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), { client_code: 'FMS_TEST', pos_user_id: '9000000012' })
  const production = setup({ fetch, environment: 'production' })
  await production.service.launch(account)
  assert.equal(calls[1]!.url, 'https://ocr-server.riskedgesolutions.com/v1/sso/launch-link')
})

test('launch: not switched on, RiskEdge errors and the cashier id fallback', async () => {
  await assert.rejects(setup({ credentials: null }).service.launch(account), (error: unknown) => error instanceof ApiError && error.status === 409 && /not switched on/.test(error.message))
  const refused = (async () => new Response(JSON.stringify({ detail: 'Unknown POS user' }), { status: 404 })) as unknown as typeof globalThis.fetch
  await assert.rejects(setup({ fetch: refused }).service.launch(account), (error: unknown) => error instanceof ApiError && error.status === 502 && error.message === 'Invoice Vision could not open: Unknown POS user')
  await assert.rejects(setup().service.launch(account), /did not answer/)
  assert.equal(posUserId({ user: { id: 4n, mobile: null }, client: { id: 7n } } as Account), 'zenx-7-u4')
})

// ---------------------------------------------------------------- over HTTP

test('HTTP: the webhook is verified over the raw bytes and answers in RiskEdge error shape', async () => {
  const { service, imports } = setup()
  const server = createServer(createApp(undefined, [createRiskEdgeRouter({} as AuthService, service)]))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address() as { port: number }
  const url = `http://127.0.0.1:${address.port}/api/integrations/riskedge/webhook`
  try {
    // Spacing the JSON parser would drop: the signature must still match the bytes sent.
    const raw = Buffer.from(JSON.stringify(bill(), null, 2))
    const post = (body: Buffer, signature: string) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-RiskEdge-Event': 'invoice.exported', 'X-RiskEdge-Timestamp': TS, 'X-RiskEdge-Signature': signature }, body: new Uint8Array(body) })
    const created = await post(raw, sign(raw))
    assert.equal(created.status, 201)
    assert.deepEqual(await created.json(), { status: 'created', draftNumber: 'PI-DRAFT-00001', flags: [] })
    const forged = await post(raw, sign(Buffer.from(JSON.stringify(bill()))))
    assert.equal(forged.status, 401)
    assert.deepEqual(await forged.json(), { error: { code: 'invalid_signature', message: 'Could not send. Contact support.' } })
    assert.equal(imports.rows.length, 1)
  } finally { server.close() }
})

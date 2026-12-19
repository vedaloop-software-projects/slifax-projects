import { z } from 'zod'
import type { JsonCache } from '../../models/cache/cache-aside.ts'
import { masterVersionKey, productVersionKey } from '../../models/cache/cache-aside.ts'
import type { CredentialVault } from '../../models/integrations/credential-vault.ts'
import type { IntegrationEnvironment } from '../../models/integrations/contracts.ts'
import type { ItemResult, PrismaRetailZenxStore, ProductResult, StoreLink } from '../../models/retailzenx/prisma-store.ts'
import {
  billModeCode, bulkSchema, decodeCursor, DEFAULT_SETTINGS, encodeCursor, generateKey, isMasterKind, keyMatches, masterItemSchemas, mastersBodySchema, MASTER_KINDS,
  MAX_BILLS, parseKey, paymentCode, problem, PROVIDER, productSchema, readSettings, settingsSchema, type ProductPayload, type RetailZenxSettings,
} from '../../models/retailzenx/sync.ts'
import { DEFAULT_TIME_ZONE, validTimeZone, zonedParts } from '../../models/system/business-time.ts'
import { ApiError, isRestaurantBusinessType } from '../auth/service.ts'

export type SyncContext = { link: StoreLink; settings: RetailZenxSettings; zone: string }
type Store = Pick<PrismaRetailZenxStore, 'link' | 'saveLink' | 'upsertMasters' | 'masterIds' | 'upsertProduct' | 'billsAfter' | 'paymentModes'>

const adminSchema = z.object({ enabled: z.boolean({ error: 'Choose whether RetailZenx sync is on.' }), settings: settingsSchema })
const keySchema = z.object({ environment: z.enum(['sandbox', 'production'], { error: 'Choose a test or live key.' }) })
const limitSchema = z.coerce.number().int().min(1).max(MAX_BILLS).catch(MAX_BILLS)

// "2026-12-18T15:42:10": a store-local date and time, as RetailZenx's SQL Server datetime keeps it.
const localDateTime = (value: Date, zone: string) => { const p = zonedParts(value, zone); return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}` }

export class RetailZenxService {
  private readonly store: Store
  private readonly vault?: CredentialVault
  private readonly cache?: JsonCache
  private readonly clock: () => Date
  constructor(store: Store, vault?: CredentialVault, cache?: JsonCache, clock: () => Date = () => new Date()) { this.store = store; this.vault = vault; this.cache = cache; this.clock = clock }

  // ---------------------------------------------------------------- sync key (every RetailZenx call)

  async authenticate(header: string | undefined): Promise<SyncContext> {
    const parsed = parseKey(header)
    if (!parsed) throw new ApiError(401, 'Send the store sync key as: Authorization: Bearer rzx_...')
    if (!this.vault) throw new ApiError(503, 'Integration security is not configured on the server. Contact ZenxPOS support.')
    const link = await this.store.link(parsed.clientId)
    const integration = link?.integration
    let hash: string | undefined
    try { hash = integration?.encryptedCredentials ? this.vault.decrypt(integration.encryptedCredentials, parsed.clientId, PROVIDER).keyHash : undefined } catch { hash = undefined }
    if (!link || !integration || integration.environment !== parsed.environment || !keyMatches(parsed.key, hash)) throw new ApiError(401, 'This store sync key is not valid. Generate a new one in ZenxPOS super admin.')
    if (integration.status !== 'active') throw new ApiError(403, 'RetailZenx sync is switched off for this store in ZenxPOS.')
    if (!link.storeActive) throw new ApiError(403, 'This store is inactive in ZenxPOS.')
    if (isRestaurantBusinessType(link.businessType)) throw new ApiError(403, 'RetailZenx sync is for retail stores only.')
    return { link, settings: readSettings(integration.publicConfig), zone: validTimeZone(link.timeZone) ?? DEFAULT_TIME_ZONE }
  }

  status(context: SyncContext) {
    return { store: context.link.businessName, timeZone: context.zone, serverTime: this.clock().toISOString(), posMachineNo: context.settings.posMachineNo }
  }

  private async changed(clientId: bigint, masters: boolean) {
    // Cached product and master lists are keyed by these versions; a bump makes the app read fresh rows.
    await this.cache?.increment(productVersionKey(clientId))
    if (masters) await this.cache?.increment(masterVersionKey(clientId))
  }

  // ---------------------------------------------------------------- flow A: masters and products

  async masters(context: SyncContext, kind: string, body: unknown) {
    if (!isMasterKind(kind)) throw new ApiError(422, `Unknown master kind "${kind}". Use one of: ${MASTER_KINDS.join(', ')}.`)
    const parsed = mastersBodySchema.safeParse(body)
    if (!parsed.success) throw new ApiError(422, problem(parsed.error))
    const schema = masterItemSchemas[kind] as z.ZodType<Record<string, unknown> & { code: string; name: string; inactive: boolean }>
    const results: Array<ItemResult | null> = [], valid: Array<{ index: number; item: Record<string, unknown> & { code: string; name: string; inactive: boolean } }> = []
    const seen = new Set<string>()
    parsed.data.items.forEach((raw, index) => {
      const item = schema.safeParse(raw)
      const code = typeof (raw as { code?: unknown } | null)?.code === 'string' ? (raw as { code: string }).code : ''
      if (!item.success) { results[index] = { code, status: 'error', message: problem(item.error) }; return }
      if (seen.has(item.data.code.toLowerCase())) { results[index] = { code: item.data.code, status: 'error', message: `Code ${item.data.code} is sent twice in this call.` }; return }
      seen.add(item.data.code.toLowerCase()); valid.push({ index, item: item.data }); results[index] = null
    })
    if (valid.length) {
      const saved = await this.store.upsertMasters(context.link.clientId, kind, valid.map(entry => entry.item), this.clock())
      valid.forEach((entry, position) => { results[entry.index] = saved[position]! })
      if (saved.some(result => result.status === 'created' || result.status === 'updated')) await this.changed(context.link.clientId, true)
    }
    return { kind, results: results as ItemResult[] }
  }

  async product(context: SyncContext, skuCode: string, body: unknown) {
    const parsed = productSchema.safeParse({ ...(body && typeof body === 'object' ? body : {}), SkuCode: skuCode })
    if (!parsed.success) throw new ApiError(422, problem(parsed.error))
    const result = await this.saveProducts(context, [parsed.data])
    if (result[0]!.status === 'error') throw new ApiError(422, result[0]!.message!)
    return result[0]!
  }

  async bulk(context: SyncContext, body: unknown) {
    const parsed = bulkSchema.safeParse(body)
    if (!parsed.success) throw new ApiError(422, problem(parsed.error))
    const results: ProductResult[] = new Array(parsed.data.products.length), valid: Array<{ index: number; product: ProductPayload }> = [], seen = new Set<string>()
    parsed.data.products.forEach((raw, index) => {
      const product = productSchema.safeParse(raw)
      const skuCode = typeof (raw as { SkuCode?: unknown } | null)?.SkuCode === 'string' ? (raw as { SkuCode: string }).SkuCode : ''
      if (!product.success) { results[index] = { skuCode, status: 'error', message: problem(product.error) }; return }
      if (seen.has(product.data.SkuCode.toLowerCase())) { results[index] = { skuCode, status: 'error', message: `SkuCode ${skuCode} is sent twice in this call.` }; return }
      seen.add(product.data.SkuCode.toLowerCase()); valid.push({ index, product: product.data })
    })
    const saved = valid.length ? await this.saveProducts(context, valid.map(entry => entry.product)) : []
    valid.forEach((entry, position) => { results[entry.index] = saved[position]! })
    const count = (status: string) => results.filter(result => result.status === status).length
    return { created: count('created'), updated: count('updated'), unchanged: 0, failed: count('error'), results: results.map(({ skuCode, status, message }) => ({ skuCode, status, ...(message ? { message } : {}) })) }
  }

  private async saveProducts(context: SyncContext, products: ProductPayload[]) {
    const masters = await this.store.masterIds(context.link.clientId, products), results: ProductResult[] = []
    for (const product of products) {
      try { results.push(await this.store.upsertProduct(context.link.clientId, product, masters, this.clock())) }
      catch (error) { console.error('RetailZenx product save failed:', product.SkuCode, error instanceof Error ? error.message : error); results.push({ skuCode: product.SkuCode, status: 'error', message: 'ZenxPOS could not save this product. Try again.' }) }
    }
    if (results.some(result => result.status !== 'error')) await this.changed(context.link.clientId, false)
    return results
  }

  // ---------------------------------------------------------------- flow B: bills

  async bills(context: SyncContext, query: unknown) {
    const settings = context.settings
    if (!settings.posMachineNo) throw new ApiError(409, 'Set the POS number reserved for ZenxPOS bills in ZenxPOS super admin first.')
    const raw = (query ?? {}) as { cursor?: unknown; limit?: unknown }
    const cursorText = typeof raw.cursor === 'string' && raw.cursor.trim() ? raw.cursor.trim() : null
    const cursor = cursorText ? decodeCursor(cursorText) : null
    if (cursorText && !cursor) throw new ApiError(422, 'The cursor is not valid. Send back the nextCursor from the last answer, or no cursor to start again.')
    const config = context.link.integration!.publicConfig
    // No cursor: from the day the store was linked (when its first key was generated).
    const from = typeof config.goLiveAt === 'string' && !Number.isNaN(Date.parse(config.goLiveAt)) ? new Date(config.goLiveAt) : context.link.integration!.createdAt ?? this.clock()
    const { rows, more } = await this.store.billsAfter(context.link.clientId, cursor, from, limitSchema.parse(raw.limit))
    const pos = settings.posMachineNo, zone = context.zone
    const bills = rows.map(row => {
      const billDate = localDateTime(row.billDate, zone), mode = billModeCode(row.billMode, settings)
      return {
        billMast: {
          BillNo: row.billNum, BillDate: billDate, PosMachineNo: pos, UserId: settings.userCode, ShiftNo: 1, SalesmanCode: row.smCode?.slice(0, 4) ?? null,
          GrossTotal: row.totalAmount, SubTotal: row.subTotal, NettTotal: row.netAmount, MdiscountPer: row.discountPercent, MdiscountAmount: row.discountValue,
          OtherCharges: row.otherCharges, TaxAmount: row.gstAmount, TaxExcludedAmount: row.exclusiveNet, ExclGstSales: row.exclusiveNet, RoundValue: row.roundOff,
          BillMode: mode, RefundAgainstReceipt: row.refundAgainst && /^\d+$/.test(row.refundAgainst) ? Number(row.refundAgainst) : null,
          VipCode: row.customerMobile?.slice(-10) ?? null, Narration: row.narration?.slice(0, 100) ?? null,
        },
        billTran: row.lines.map(line => ({
          BillNo: row.billNum, BillDate: billDate, LineNo: line.lineNum, ReportSKU: line.pluCode, SkuCode: line.skuCode, CatgCode: line.categoryCode, Qty: line.qty, Price: line.salePrice,
          PriceOverride: line.priceOverride, MdiscountPercent: line.discountPercent, MdiscountAmount: line.discountValue, VoidFlag: line.voidFlag ? 'Y' : 'N', BillMode: billModeCode(line.billMode, settings),
          Gst: line.taxCode, GstPercent: line.gstPercent, GstAmount: line.gstAmount, CostPrice: line.costPrice, PosNo: pos, ShiftNo: 1, BSMCode: line.smCode?.slice(0, 4) ?? null,
        })),
        billPay: row.payments.map(payment => ({ BillNo: row.billNum, BillDate: billDate, PaymentCode: paymentCode(payment.mode, settings), Amount: payment.amount, TenderedChange: payment.tenderedChange ? 'Y' : 'N', PosNo: pos, ShiftNo: 1 })),
      }
    })
    const last = rows[rows.length - 1]
    return { bills, nextCursor: last ? encodeCursor({ updatedAt: last.updatedAt, billDate: last.billDate, billNum: last.billNum }) : cursorText, more }
  }

  // ---------------------------------------------------------------- super admin

  async adminView(clientId: bigint) {
    const link = await this.store.link(clientId)
    if (!link) throw new ApiError(404, 'Client not found.')
    const integration = link.integration, config = integration?.publicConfig ?? {}
    const current = integration ? readSettings(config) : DEFAULT_SETTINGS
    // Each payment mode of the store with the code RetailZenx gets; unmapped ones use their first two letters.
    const paymentModes = (await this.store.paymentModes(clientId)).map(mode => ({ ...mode, code: paymentCode(mode.name, current), mapped: mode.name.trim().toLowerCase() in current.paymentCodes }))
    return {
      businessName: link.businessName, retail: !isRestaurantBusinessType(link.businessType), enabled: integration?.status === 'active',
      hasKey: Boolean(config.keyLast4), keyLast4: typeof config.keyLast4 === 'string' ? config.keyLast4 : null, keyCreatedAt: typeof config.keyCreatedAt === 'string' ? config.keyCreatedAt : null,
      environment: integration?.environment ?? null, goLiveAt: typeof config.goLiveAt === 'string' ? config.goLiveAt : null,
      settings: current, paymentModes,
    }
  }

  async adminSave(clientId: bigint, adminId: bigint, body: unknown) {
    const parsed = adminSchema.safeParse(body)
    if (!parsed.success) throw new ApiError(422, problem(parsed.error))
    const current = await this.adminView(clientId)
    if (parsed.data.enabled && !current.hasKey) throw new ApiError(422, 'Generate a sync key before switching RetailZenx sync on.')
    if (parsed.data.enabled && !current.retail) throw new ApiError(422, 'RetailZenx sync is for retail stores only.')
    await this.store.saveLink(clientId, adminId, { publicConfig: { settings: parsed.data.settings }, status: parsed.data.enabled ? 'active' : current.hasKey ? 'disabled' : 'pending' }, this.clock())
    return this.adminView(clientId)
  }

  // A new key replaces the old one at once. The key is returned only here, once.
  async generateKey(clientId: bigint, adminId: bigint, body: unknown) {
    if (!this.vault) throw new ApiError(503, 'Integration credential encryption is not configured on the server.')
    const parsed = keySchema.safeParse(body)
    if (!parsed.success) throw new ApiError(422, problem(parsed.error))
    const current = await this.adminView(clientId)
    if (!current.retail) throw new ApiError(422, 'RetailZenx sync is for retail stores only.')
    const environment = parsed.data.environment as IntegrationEnvironment, now = this.clock(), key = generateKey(clientId, environment)
    await this.store.saveLink(clientId, adminId, {
      environment, encryptedCredentials: this.vault.encrypt({ keyHash: key.hash }, clientId, PROVIDER),
      publicConfig: { keyLast4: key.last4, keyCreatedAt: now.toISOString(), ...(current.goLiveAt ? {} : { goLiveAt: now.toISOString() }), ...(current.hasKey ? {} : { settings: current.settings }) },
      status: current.enabled || !current.hasKey ? 'active' : 'disabled',
    }, now)
    return { key: key.key, ...(await this.adminView(clientId)) }
  }
}

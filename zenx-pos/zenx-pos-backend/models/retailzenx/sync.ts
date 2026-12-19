import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import type { IntegrationEnvironment } from '../integrations/contracts.ts'

// RetailZenx (the desktop POS) syncs with ZenxPOS one way per flow:
//   masters and products: RetailZenx -> ZenxPOS (written into our own catalogue tables)
//   sales bills:          ZenxPOS -> RetailZenx (read from bill_master / prev_bill_master)
// No sync tables: the store's settings and key hash live in tenant_integrations.

export const PROVIDER = 'retailzenx'
export const MAX_MASTERS = 1000
export const MAX_BULK_PRODUCTS = 500
export const MAX_BILLS = 100

// ------------------------------------------------------------------ store sync key
// rzx_live_<client id>_<32 random bytes, base64url>; rzx_test_ on staging. Only its SHA-256 is kept.

export const keyPrefix = (environment: IntegrationEnvironment) => environment === 'production' ? 'rzx_live_' : 'rzx_test_'
export const hashKey = (key: string) => createHash('sha256').update(key, 'utf8').digest('hex')

export function generateKey(clientId: bigint, environment: IntegrationEnvironment) {
  const key = `${keyPrefix(environment)}${clientId}_${randomBytes(32).toString('base64url')}`
  return { key, hash: hashKey(key), last4: key.slice(-4) }
}

// The store a key belongs to, or null when it is not a RetailZenx key.
export function parseKey(header: string | undefined) {
  const match = header ? /^Bearer (rzx_(live|test)_([1-9]\d{0,18})_[A-Za-z0-9_-]{43})$/.exec(header.trim()) : null
  return match ? { key: match[1]!, environment: (match[2] === 'live' ? 'production' : 'sandbox') as IntegrationEnvironment, clientId: BigInt(match[3]!) } : null
}

export function keyMatches(key: string, storedHash: string | undefined) {
  if (!storedHash || !/^[a-f0-9]{64}$/.test(storedHash)) return false
  return timingSafeEqual(Buffer.from(hashKey(key), 'hex'), Buffer.from(storedHash, 'hex'))
}

// ------------------------------------------------------------------ store settings (super admin)

export type RetailZenxSettings = {
  // PosMachineNo RetailZenx files ZenxPOS bills under, so they never clash with its own counters.
  posMachineNo: number | null
  userCode: string
  // ZenxPOS bill_mode -> RetailZenx BillMode code.
  billModes: { sale: string; refund: string; cancelled: string }
  // ZenxPOS payment mode name (lower case) -> RetailZenx PaymentCode.
  paymentCodes: Record<string, string>
}

export const settingsSchema = z.object({
  posMachineNo: z.union([z.null(), z.coerce.number({ error: 'POS number must be a number.' }).int('POS number must be a whole number.').min(1, 'POS number must be 1 or more.').max(999_999, 'POS number is too large.')]),
  userCode: z.string().trim().min(1, 'Enter the RetailZenx user id for ZenxPOS bills.').max(5, 'RetailZenx user id is at most 5 characters.'),
  billModes: z.object({
    sale: z.string().trim().min(1, 'Enter the BillMode code for a sale.').max(2, 'BillMode codes are at most 2 characters.'),
    refund: z.string().trim().min(1, 'Enter the BillMode code for a refund.').max(2, 'BillMode codes are at most 2 characters.'),
    cancelled: z.string().trim().min(1, 'Enter the BillMode code for a cancelled bill.').max(2, 'BillMode codes are at most 2 characters.'),
  }),
  paymentCodes: z.record(z.string().trim().min(1).max(100), z.string().trim().min(1, 'Payment codes cannot be blank.').max(2, 'Payment codes are at most 2 characters.'))
    .refine(value => Object.keys(value).length <= 50, 'At most 50 payment modes.')
    .transform(value => Object.fromEntries(Object.entries(value).map(([name, code]) => [name.trim().toLowerCase(), code]))),
})

export const DEFAULT_SETTINGS: RetailZenxSettings = { posMachineNo: null, userCode: 'ZENX', billModes: { sale: '1', refund: '4', cancelled: '5' }, paymentCodes: {} }

export function readSettings(config: unknown): RetailZenxSettings {
  const value = config && typeof config === 'object' && !Array.isArray(config) ? (config as Record<string, unknown>).settings : null
  const parsed = settingsSchema.safeParse(value)
  return parsed.success ? parsed.data : DEFAULT_SETTINGS
}

// ------------------------------------------------------------------ masters (flow A)

export const MASTER_KINDS = ['categories', 'sub-categories', 'brands', 'taxes', 'units', 'sizes', 'colours', 'suppliers'] as const
export type MasterKind = (typeof MASTER_KINDS)[number]
export const isMasterKind = (value: string): value is MasterKind => (MASTER_KINDS as readonly string[]).includes(value)

// Codes may arrive as JSON numbers (nvarchar codes like 100245); amounts may arrive as numeric text.
const asText = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? String(value) : value
const asNumber = (value: unknown) => typeof value === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(value) ? Number(value) : value
const code = (max: number, label = 'code') => z.preprocess(asText, z.string({ error: `${label} is missing.` }).trim().min(1, `${label} is missing.`).max(max, `${label} is longer than ${max} characters.`))
const name = (max: number) => z.string({ error: 'name is missing.' }).trim().min(1, 'name is missing.').max(max, `name is longer than ${max} characters.`)
const optionalText = (max: number) => z.preprocess(asText, z.string().nullish()).transform(value => { const trimmed = value?.trim(); return trimmed ? trimmed.slice(0, max) : null })
const inactive = z.union([z.boolean(), z.literal(0), z.literal(1)]).nullish().transform(value => value === true || value === 1)

export const masterItemSchemas = {
  categories: z.object({ code: code(100), name: name(100), inactive }),
  'sub-categories': z.object({ code: code(100), name: name(100), categoryCode: code(100, 'categoryCode'), inactive }),
  brands: z.object({ code: code(100), name: name(100), inactive }),
  taxes: z.object({ code: code(100), name: name(100), percent: z.preprocess(asNumber, z.number({ error: 'percent is missing.' }).finite().min(0, 'percent cannot be negative.').max(100, 'percent is at most 100.')), inactive }),
  units: z.object({ code: code(100), name: name(100), inactive }),
  sizes: z.object({ code: code(100), name: name(100), inactive }),
  colours: z.object({ code: code(100), name: name(100), inactive }),
  suppliers: z.object({
    code: code(30), name: name(150), inactive, mobile: z.string().nullish().transform(value => (value ?? '').replace(/\D/g, '').slice(-10)),
    gstin: z.string().nullish().transform(value => { const trimmed = value?.trim().toUpperCase(); return trimmed && /^[0-9A-Z]{15}$/.test(trimmed) ? trimmed : null }),
    email: optionalText(150), address: optionalText(500), city: optionalText(100), contactPerson: optionalText(100),
  }),
} satisfies Record<MasterKind, z.ZodType>

export const mastersBodySchema = z.object({ items: z.array(z.unknown(), { error: 'items is missing.' }).min(1, 'Send at least one item.').max(MAX_MASTERS, `At most ${MAX_MASTERS} items per call.`) })

// ------------------------------------------------------------------ products (flow A): SkuMaster + PLUMaster

const money = z.preprocess(asNumber, z.number({ error: 'must be a number.' }).finite().min(0, 'cannot be negative.').nullish()).transform(value => value ?? null)
const flag = z.union([z.boolean(), z.literal(0), z.literal(1), z.string()]).nullish().transform(value => value === true || value === 1 || (typeof value === 'string' && /^(y|yes|1|true)$/i.test(value.trim())))

const pluSchema = z.object({
  PluCode: code(255, 'PluCode'), SalePrice: money, MRP: money, CostPrice: money, WSPrice: money,
  EanCode: optionalText(255), SizeCode: optionalText(100), ColorCode: optionalText(100), Priority: z.number().int().nullish().transform(value => value ?? null),
})

export const productSchema = z.object({
  SkuCode: code(255, 'SkuCode'), SkuDesc: code(255, 'SkuDesc'), ShortDesc: optionalText(255),
  CatgCode: code(100, 'CatgCode'), SubCatgCode: optionalText(100), BrandCode: optionalText(100), TaxCode: code(100, 'TaxCode'), UOM: optionalText(100),
  // SkuMaster has no HSN column; RetailZenx may send one from elsewhere.
  HsnCode: z.string().nullish().transform(value => (value ?? '').replace(/\s/g, '').slice(0, 8)),
  Price: money, MRP: money, CostPrice: money, Lastcost: money, WSPrice: money,
  EanCode: optionalText(255), PackSize: optionalText(255), SizeCode: optionalText(100), ColorCode: optionalText(100), SupplierCode: optionalText(30),
  OpenRate: flag, Discountable: flag, AllowDecimals: flag, Kit: flag, Inactive: flag,
  plus: z.array(pluSchema).max(200, 'At most 200 PLUs per SKU.').nullish().transform(value => value ?? []),
}).refine(value => new Set(value.plus.map(plu => plu.PluCode.toLowerCase())).size === value.plus.length, { message: 'Each PluCode can appear once per SKU.', path: ['plus'] })

export type ProductPayload = z.infer<typeof productSchema>
export const bulkSchema = z.object({ products: z.array(z.unknown(), { error: 'products is missing.' }).min(1, 'Send at least one product.').max(MAX_BULK_PRODUCTS, `At most ${MAX_BULK_PRODUCTS} products per call.`) })

// The variants a SKU becomes: one per PLU, or one with variant_code = SkuCode and the SKU's prices.
export function variantsOf(product: ProductPayload) {
  if (product.plus.length) return product.plus.map((plu, index) => ({
    variantCode: plu.PluCode, salePrice: plu.SalePrice ?? product.Price ?? 0, mrp: plu.MRP ?? product.MRP ?? 0, costPrice: plu.CostPrice ?? product.CostPrice ?? 0,
    basicCost: product.Lastcost ?? plu.CostPrice ?? product.CostPrice ?? 0, wholeSalePrice: plu.WSPrice ?? product.WSPrice ?? 0, ean: plu.EanCode, packSize: product.PackSize ?? '',
    sizeCode: plu.SizeCode ?? product.SizeCode, colourCode: plu.ColorCode ?? product.ColorCode, priority: plu.Priority ?? index + 1,
  }))
  return [{
    variantCode: product.SkuCode, salePrice: product.Price ?? 0, mrp: product.MRP ?? 0, costPrice: product.CostPrice ?? 0, basicCost: product.Lastcost ?? product.CostPrice ?? 0,
    wholeSalePrice: product.WSPrice ?? 0, ean: product.EanCode, packSize: product.PackSize ?? '', sizeCode: product.SizeCode, colourCode: product.ColorCode, priority: 1,
  }]
}

// First problem in a request, e.g. "plus[2].PluCode is missing."
export function problem(error: z.ZodError) {
  const issue = error.issues[0]
  if (!issue) return 'The request could not be read.'
  const path = issue.path.reduce<string>((out, part) => typeof part === 'number' ? `${out}[${part + 1}]` : out ? `${out}.${String(part)}` : String(part), '')
  const field = String(issue.path[issue.path.length - 1] ?? '')
  return !path || issue.message.startsWith(field) ? issue.message : `${path}: ${issue.message}`
}

// ------------------------------------------------------------------ bills (flow B)
// The cursor is the last bill change RetailZenx saved: updated_at, then bill_date and bill_num so
// bills changed in the same second are neither skipped nor sent forever. Opaque to RetailZenx.

export type BillCursor = { updatedAt: Date; billDate: Date; billNum: number }
export const encodeCursor = (cursor: BillCursor) => Buffer.from(JSON.stringify({ u: cursor.updatedAt.toISOString(), d: cursor.billDate.toISOString(), n: cursor.billNum })).toString('base64url')
export function decodeCursor(value: string): BillCursor | null {
  try {
    const raw = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as { u?: unknown; d?: unknown; n?: unknown }
    const updatedAt = new Date(String(raw.u)), billDate = new Date(String(raw.d)), billNum = Number(raw.n)
    return Number.isNaN(updatedAt.getTime()) || Number.isNaN(billDate.getTime()) || !Number.isInteger(billNum) ? null : { updatedAt, billDate, billNum }
  } catch { return null }
}
export const afterCursor = (a: BillCursor, b: BillCursor) =>
  a.updatedAt.getTime() !== b.updatedAt.getTime() ? a.updatedAt.getTime() - b.updatedAt.getTime()
    : a.billDate.getTime() !== b.billDate.getTime() ? a.billDate.getTime() - b.billDate.getTime() : a.billNum - b.billNum

// ZenxPOS bill_mode: 1 and 2 sale, 3 (legacy) and 5 cancelled, 4 refund.
export function billModeCode(mode: number, settings: RetailZenxSettings) {
  return mode === 4 ? settings.billModes.refund : mode === 3 || mode === 5 ? settings.billModes.cancelled : settings.billModes.sale
}

// A payment mode's RetailZenx code: the super admin map, else its first two letters.
export const paymentCode = (modeName: string, settings: RetailZenxSettings) =>
  settings.paymentCodes[modeName.trim().toLowerCase()] ?? (modeName.replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || 'OT')

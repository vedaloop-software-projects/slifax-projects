import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'

// RiskEdge Invoice Vision "POS Export": one signed webhook call per supplier bill, with every
// field as printed on the bill (null when not printed). Invoice Vision itself refuses to send a
// bill without an invoice number, date, supplier name, grand total and at least one line with a
// description, quantity, GST % and a rate or taxable value; ZenxPOS checks the same again.

export const SIGNATURE_TOLERANCE_MS = 5 * 60_000
export const MAX_LINES = 500
export const LOW_CONFIDENCE = 0.8
export const TOTALS_TOLERANCE = 1

// externalShopId, the id RiskEdge stores for a ZenxPOS store: zenx-<client id>.
export const externalShopId = (clientId: bigint) => `zenx-${clientId}`
export function clientIdOfShop(value: unknown) {
  const match = typeof value === 'string' ? /^zenx-([1-9]\d{0,18})$/.exec(value) : null
  return match ? BigInt(match[1]!) : null
}
export const draftNumberText = (number: bigint | number) => `PI-DRAFT-${String(number).padStart(5, '0')}`

// X-RiskEdge-Signature = sha256= + hex HMAC-SHA256(secret, "<timestamp>.<raw body>"), checked over
// the exact bytes received; a timestamp more than 5 minutes from our clock is refused.
export function verifySignature(rawBody: Buffer, timestamp: string | undefined, signature: string | undefined, secret: string, nowMs: number) {
  if (!timestamp || !/^\d{1,12}$/.test(timestamp) || !signature) return false
  if (Math.abs(nowMs - Number(timestamp) * 1000) > SIGNATURE_TOLERANCE_MS) return false
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex')}`)
  const given = Buffer.from(signature.trim().toLowerCase())
  return expected.length === given.length && timingSafeEqual(expected, given)
}

const text = (max: number) => z.string().nullish().transform(value => { const trimmed = value?.trim(); return trimmed ? trimmed.slice(0, max) : null })
const required = (max: number, label: string) => z.string({ error: `${label} is missing.` }).trim().min(1, `${label} is missing.`).max(max, `${label} is longer than ${max} characters.`)
const amount = z.number().finite().nullish().transform(value => value ?? null)
const requiredNumber = (label: string) => z.number({ error: `${label} is missing.` }).finite()
const realDate = (value: string) => { const date = new Date(`${value}T00:00:00Z`); return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value }
const date = (label: string) => z.string({ error: `${label} is missing.` }).trim().refine(value => /^\d{4}-\d{2}-\d{2}$/.test(value) && realDate(value), `${label} is not a valid date (YYYY-MM-DD).`)
const optionalDate = z.string().nullish().transform(value => { const trimmed = value?.trim(); return trimmed && /^\d{4}-\d{2}-\d{2}$/.test(trimmed) && realDate(trimmed) ? trimmed : null })

const party = z.object({ name: text(150), address: text(500), gstin: text(15), state: text(60), stateCode: text(5), pan: text(10), phone: text(30), email: text(150), fssai: text(30), drugLicence: text(100) }).loose()

const line = z.object({
  serial: z.number().int().nullish(), description: required(500, 'description'), hsn: text(20), ean: text(30), itemCode: text(50),
  batch: text(50), expiry: text(10), mrp: amount, qty: requiredNumber('qty').refine(value => value > 0, 'qty must be more than 0.'), freeQty: amount, unit: text(20), packSize: text(30),
  rate: amount, rateInclTax: amount, gross: amount, discountPercent: amount, discountAmount: amount, schemeAmount: amount, taxable: amount,
  gstPercent: requiredNumber('gstPercent').refine(value => value >= 0 && value <= 100, 'gstPercent must be between 0 and 100.'),
  cgstPercent: amount, cgst: amount, sgstPercent: amount, sgst: amount, igstPercent: amount, igst: amount, cess: amount, net: amount,
}).loose().refine(value => value.rate !== null || value.taxable !== null, { message: 'rate or taxable is missing.', path: ['rate'] })

export const exportSchema = z.object({
  event: z.string().nullish(),
  documentId: required(64, 'documentId'),
  externalShopId: required(64, 'externalShopId'),
  exportedBy: text(64), exportedAt: text(40),
  source: z.object({ fileName: text(255), pages: z.array(z.number().int()).nullish(), pageConfidence: z.array(z.number().finite()).nullish() }).loose().nullish(),
  invoice: z.object({
    documentType: text(50), number: required(50, 'invoice.number'), date: date('invoice.date'), dueDate: optionalDate, poNumber: text(50), poDate: optionalDate,
    ewayBillNo: text(30), vehicleNo: text(30), transporter: text(100), placeOfSupply: text(60), irn: text(80),
  }, { error: 'invoice is missing.' }).loose(),
  supplier: party.extend({ name: required(150, 'supplier.name') }),
  buyer: party.nullish(), consignee: party.nullish(),
  lines: z.array(line, { error: 'lines is missing.' }).min(1, 'Add at least one line.').max(MAX_LINES, `A bill can have at most ${MAX_LINES} lines.`),
  taxSummary: z.array(z.unknown()).nullish(),
  totals: z.object({
    grandTotal: requiredNumber('totals.grandTotal'), subtotal: amount, taxable: amount, totalTax: amount, cgst: amount, sgst: amount, igst: amount, cess: amount,
    freight: amount, otherCharges: z.array(z.object({ label: text(100), amount }).loose()).nullish(), discount: amount, tcs: amount, roundOff: amount, totalQty: amount, itemCount: amount,
  }, { error: 'totals is missing.' }).loose(),
  other: z.unknown().optional(), annotations: z.unknown().optional(), extra: z.unknown().optional(),
}).loose()

export type ExportedInvoice = z.infer<typeof exportSchema>
export type ExportedLine = ExportedInvoice['lines'][number]

// The first problem, worded for the shop owner (Invoice Vision shows it word for word),
// e.g. "Line 3: qty is missing." or "invoice.date is not a valid date (YYYY-MM-DD).".
export function firstProblem(error: z.ZodError) {
  const issue = error.issues[0]
  if (!issue) return 'The bill could not be read.'
  const named = (path: PropertyKey[]) => { const name = path.map(String).join('.'); return !name || issue.message.startsWith(name) ? issue.message : `${name}: ${issue.message}` }
  const [head, index, ...rest] = issue.path
  return head === 'lines' && typeof index === 'number' ? `Line ${index + 1}: ${named(rest)}` : named(issue.path)
}

// Same bill sent again: compared without exportedAt, which changes on every Send again.
export function contentHash(invoice: Record<string, unknown>) {
  const { exportedAt: _ignored, ...rest } = invoice
  return createHash('sha256').update(JSON.stringify(rest)).digest('hex')
}

// "2027-05" (most bills print only the month) -> the month's last day; "2027-05-20" as is.
export function expiryDate(value: string | null) {
  if (!value) return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return realDate(value) ? value : null
  const month = /^(\d{4})-(\d{2})$/.exec(value)
  if (!month || Number(month[2]) < 1 || Number(month[2]) > 12) return null
  return new Date(Date.UTC(Number(month[1]), Number(month[2]), 0)).toISOString().slice(0, 10)
}

const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100

// The line's value before tax: taxable as printed, else gross (or qty x rate) less its discounts.
export function lineTaxable(entry: ExportedLine) {
  if (entry.taxable !== null) return entry.taxable
  const gross = entry.gross ?? entry.qty * (entry.rate ?? 0)
  const discount = entry.discountAmount ?? (entry.discountPercent ? gross * entry.discountPercent / 100 : 0)
  return round2(gross - discount - (entry.schemeAmount ?? 0))
}

// The line's amount with tax: net as printed, else taxable + printed GST (or GST % of taxable) + cess.
export function lineNet(entry: ExportedLine) {
  if (entry.net !== null) return entry.net
  const taxable = lineTaxable(entry)
  const printedTax = [entry.cgst, entry.sgst, entry.igst].some(value => value !== null) ? (entry.cgst ?? 0) + (entry.sgst ?? 0) + (entry.igst ?? 0) : null
  return round2(taxable + (printedTax ?? taxable * entry.gstPercent / 100) + (entry.cess ?? 0))
}

// Our total from the printed figures: lines + freight + other charges + TCS + round-off - bill discount.
export function recalculatedTotal(invoice: ExportedInvoice) {
  const totals = invoice.totals
  const charges = (totals.freight ?? 0) + (totals.otherCharges ?? []).reduce((sum, charge) => sum + (charge.amount ?? 0), 0) + (totals.tcs ?? 0)
  return round2(invoice.lines.reduce((sum, entry) => sum + lineNet(entry), 0) + charges + (totals.roundOff ?? 0) - (totals.discount ?? 0))
}

// ------------------------------------------------------------------ matching to the catalogue

export type CatalogVariant = { productId: bigint; variantId: bigint; name: string; shortName: string; productCode: string; variantCode: string; ean: string | null; hsn: string; variantCount: number }
export type LineMatch = { productId: string; variantId: string; name: string; matchedBy: 'ean' | 'item_code' | 'name' } | null

const key = (value: string | null | undefined) => (value ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
const hsnAgrees = (printed: string | null, ours: string) => { const a = (printed ?? '').replace(/\D/g, ''), b = ours.replace(/\D/g, ''); return !a || !b || a.slice(0, 4) === b.slice(0, 4) }
const only = <T>(values: T[]) => values.length === 1 ? values[0]! : null

// Each line to one product variant: by EAN, then item code, then the product name (with HSN agreeing
// when both are known). A line that fits none, or more than one product, stays unmatched for the owner.
export function matchLine(entry: ExportedLine, catalog: CatalogVariant[]): LineMatch {
  const pick = (variant: CatalogVariant | null, matchedBy: 'ean' | 'item_code' | 'name'): LineMatch => variant ? { productId: String(variant.productId), variantId: String(variant.variantId), name: variant.name, matchedBy } : null
  const ean = key(entry.ean)
  if (ean) { const hit = pick(only(catalog.filter(item => key(item.ean) === ean)), 'ean'); if (hit) return hit }
  const code = key(entry.itemCode)
  if (code) {
    const byVariant = only(catalog.filter(item => key(item.variantCode) === code))
    const byProduct = byVariant ?? only(catalog.filter(item => key(item.productCode) === code && item.variantCount === 1))
    const hit = pick(byProduct, 'item_code'); if (hit) return hit
  }
  const name = key(entry.description)
  const named = catalog.filter(item => (key(item.name) === name || key(item.shortName) === name) && item.variantCount === 1 && hsnAgrees(entry.hsn, item.hsn))
  return pick(only([...new Map(named.map(item => [item.productId, item])).values()]), 'name')
}

export type ImportFlag = 'new_supplier' | 'unmatched_lines' | 'totals_mismatch' | 'low_confidence' | 'buyer_gstin_mismatch' | 'credit_note'

// What the owner must check on the draft; Invoice Vision shows these next to Sent.
export function reviewFlags(invoice: ExportedInvoice, input: { supplierMatched: boolean; matches: LineMatch[]; storeGstin: string | null }) {
  const flags: ImportFlag[] = []
  if (!input.supplierMatched) flags.push('new_supplier')
  if (input.matches.some(match => !match)) flags.push('unmatched_lines')
  if (Math.abs(recalculatedTotal(invoice) - invoice.totals.grandTotal) > TOTALS_TOLERANCE) flags.push('totals_mismatch')
  if ((invoice.source?.pageConfidence ?? []).some(score => score < LOW_CONFIDENCE)) flags.push('low_confidence')
  const buyer = invoice.buyer?.gstin?.toUpperCase(), store = input.storeGstin?.trim().toUpperCase()
  if (buyer && store && buyer !== store) flags.push('buyer_gstin_mismatch')
  if (/credit/i.test(invoice.invoice.documentType ?? '')) flags.push('credit_note')
  return flags
}

export const FLAG_TEXT: Record<ImportFlag, string> = {
  new_supplier: 'Supplier not found in ZenxPOS: pick or add the supplier.',
  unmatched_lines: 'Some lines did not match a product: pick the product for each.',
  totals_mismatch: 'The lines do not add up to the bill total: check the figures.',
  low_confidence: 'Part of the bill was hard to read: check it against the paper bill.',
  buyer_gstin_mismatch: 'The bill is addressed to another GSTIN, not this store.',
  credit_note: 'This is a credit note, not a purchase bill.',
}

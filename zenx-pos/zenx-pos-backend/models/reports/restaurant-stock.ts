import type { StockMovement } from './stock-movement.ts'
import { businessDateText } from '../system/business-time.ts'
import { Prisma } from '@prisma/client'
import { stockRows } from '../kot/combos.ts'
import type { StockSourceRow } from './contracts.ts'

type Line = { bill_date: Date; updated_at: Date | null; bill_mode: number; price: unknown; product_id: bigint; variant_id: bigint; qty: unknown; combo_snapshot: string | null; missing_combo: number | bigint }
export async function restaurantStockChanges(db: Prisma.TransactionClient, client: bigint, cutoff: Date, end?: Date) {
  const events: StockMovement[] = []
  const condition = end ? Prisma.sql`((m.bill_date BETWEEN ${cutoff} AND ${end}) OR (m.bill_mode=5 AND m.updated_at BETWEEN ${cutoff} AND ${end}))`
    : Prisma.sql`((m.bill_mode<>5 AND m.bill_date>=${cutoff}) OR (m.bill_mode=5 AND m.bill_date<${cutoff} AND m.updated_at>=${cutoff}))`
  // A later cancellation restores stock. Undo that restoration only if the sale
  // itself was already part of the selected day's closing balance.
  const lines = await db.$queryRaw<Line[]>(Prisma.sql`
    SELECT m.bill_date, m.updated_at, m.bill_mode, t.price, t.product_id, t.variant_id, t.qty,
           CAST(t.combo_snapshot AS CHAR) combo_snapshot, 0 missing_combo
    FROM kot_bill_tran t JOIN kot_bill_mast m
      ON m.client_id=t.client_id AND m.bill_no=t.bill_no AND m.bill_date=t.bill_date
    WHERE t.client_id=${client} AND ${condition}
    UNION ALL
    SELECT m.bill_date, m.updated_at, m.bill_mode, t.price, t.product_id, t.variant_id, t.qty, NULL,
           EXISTS(SELECT 1 FROM product_controls c WHERE c.client_id=t.client_id AND c.product_id=t.product_id AND c.is_combo=1)
    FROM kot_prev_bill_tran t JOIN kot_prev_bill_mast m
      ON m.client_id=t.client_id AND m.bill_no=t.bill_no AND m.bill_date=t.bill_date
    WHERE t.client_id=${client} AND ${condition}
      AND NOT EXISTS (SELECT 1 FROM kot_bill_mast b WHERE b.client_id=t.client_id
        AND b.bill_no=t.bill_no AND b.bill_date=t.bill_date)
  `)
  const undo = new Map<bigint, number>()
  let missingCombo = false
  for (const line of lines) {
    if (Number(line.missing_combo)) {
      missingCombo = true
      continue
    }
    let saved: unknown = null
    if (line.combo_snapshot) {
      try {
        saved = JSON.parse(line.combo_snapshot)
      } catch {
        // Old or manually edited rows may contain invalid JSON. Keep the
        // report available and mark the combo valuation as incomplete.
        missingCombo = true
        continue
      }
    }
    for (const part of stockRows([{ ...line, combo_snapshot: saved }])) {
      if (end) {
        const push = (date: Date, kind: StockMovement['kind']) => {
          if (date >= cutoff && date <= end) events.push({ day: businessDateText(date).split('-').reverse().join('-'), kind, variantId: part.variant_id, qty: part.qty })
        }
        push(line.bill_date, Number(line.price) === 0 ? 'freeSales' : 'sales')
        if (line.bill_mode === 5 && line.updated_at) push(line.updated_at, 'refund')
      } else undo.set(part.variant_id, (undo.get(part.variant_id) ?? 0) + (line.bill_mode === 5 ? -part.qty : part.qty))
    }
  }
  return { undo, missingCombo, events }
}

const round3 = (n: number) => Math.round(n * 1000) / 1000
const money = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
const day = (d: Date) => d.toISOString().slice(0, 10).split('-').reverse().join('-')
export function restaurantStockReport(source: StockSourceRow[], asOf: Date, request: {
  reportType: 'summary' | 'detailed'; stockStatus?: string | null; quantityOperator?: string; quantity?: number
}) {
  const details: Record<string, unknown>[] = []
  const groups = new Map<string, { category: string; subCategory: string; uom: string; products: Set<bigint>; qty: number; value: number }>()
  const products = new Set<bigint>()
  const units = new Map<string, number>()
  let value = 0
  for (const row of source) {
    const qty = round3(row.availableQty ?? 0)
    const minimum = row.minStock ?? 0
    const stockStatus = qty < 0 ? 'Negative Stock' : qty === 0 ? 'Out of Stock' : qty < minimum ? 'Low Stock' : 'In Stock'
    if (request.stockStatus && stockStatus !== request.stockStatus) continue
    const op = request.quantityOperator
    if (op && !(op === '=' ? qty === request.quantity : op === '<' ? qty < request.quantity! : qty > request.quantity!)) continue
    const uom = row.uom?.trim() || 'Unspecified'
    const amountCp = money(qty * (row.costPrice ?? 0))
    const key = JSON.stringify([row.category, row.subCategory, uom])
    const group = groups.get(key) ?? { category: row.category, subCategory: row.subCategory, uom, products: new Set<bigint>(), qty: 0, value: 0 }
    group.products.add(row.productId)
    group.qty += qty
    group.value += amountCp
    groups.set(key, group)
    products.add(row.productId)
    units.set(uom, (units.get(uom) ?? 0) + qty)
    value += amountCp
    if (request.reportType === 'detailed') {
      const inward = row.lastInwardDate
      details.push({ id: details.length + 1, itemCode: row.productCode, itemName: row.productName, variantCode: row.variantCode,
        packSize: row.packSize, category: row.category, subCategory: row.subCategory, brand: row.brand,
        eanCode: row.eanCode, gst: row.gstPercentage, hsnCode: row.hsnCode, uom, availableQty: qty, stockStatus,
        minStock: minimum || null, costPrice: row.costPrice ?? 0, amountCp, stockDate: inward ? day(inward) : '-',
        stockDays: inward ? Math.floor((asOf.getTime() - inward.getTime()) / 86400000) : null })
    }
  }
  const rows: Record<string, unknown>[] = request.reportType === 'detailed' ? details : [...groups.values()].map((g,i) => ({
    id: i + 1, category: g.category, subCategory: g.subCategory, uom: g.uom, productCount: g.products.size,
    availableQty: round3(g.qty), amountCp: money(g.value),
  }))
  const totals = { productCount: products.size, amountCp: money(value),
    availableQty: units.size === 1 ? round3([...units.values()][0]!) : [...units].map(([unit, qty]) => round3(qty) + ' ' + unit).join(', '),
    uom: units.size === 1 ? [...units.keys()][0] : '' }
  return { rows, totals }
}

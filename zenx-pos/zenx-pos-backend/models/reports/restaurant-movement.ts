import { Prisma } from '@prisma/client'
import type { StockSourceRow } from './contracts.ts'
import { restaurantStockChanges } from './restaurant-stock.ts'
import { stockMovementRows, type StockMovement, type MovementVariant } from './stock-movement.ts'
import { ApiError } from '../../routes/auth/service.ts'

export type MovementPeriod = { start: Date; end: Date; firstDay: Date; lastDay: Date; reportType: 'summary' | 'detailed' }
export type MovementReport = { rows: Record<string, unknown>[]; totals: Record<string, string | number>; missingCombo: boolean }
type Change = { variant_id: bigint; day: Date; kind: 'stockIn' | 'stockOut' | 'adjust' | 'purchase'; qty: unknown; free: unknown; returned: unknown }
const iso = (d: Date) => d.toISOString().slice(0, 10)

export async function restaurantMovements(db: Prisma.TransactionClient, client: bigint, period: MovementPeriod,
  closing: StockSourceRow[], limit: number): Promise<MovementReport> {
  if (!closing.length) return { rows: [], totals: {}, missingCombo: false }
  const { firstDay, lastDay, start, end, reportType } = period
  const ids = Prisma.join(closing.map(row => row.id))
  const changes = await db.$queryRaw<Change[]>(Prisma.sql`
    SELECT variant_id, day, kind, qty, free, returned FROM (
      SELECT t.variant_id, m.transfer_in_date AS day, 'stockIn' AS kind, t.qty, t.free_qty AS free, 0 AS returned
      FROM transfer_in_tran t JOIN transfer_in_mast m ON m.id=t.transfer_in_id AND m.client_id=t.client_id
      WHERE t.client_id=${client} AND m.status=1 AND m.transfer_in_date BETWEEN ${firstDay} AND ${lastDay}
      UNION ALL
      SELECT t.variant_id, m.transfer_out_date, 'stockOut', t.qty, 0, 0
      FROM transfer_out_tran t JOIN transfer_out_mast m ON m.id=t.transfer_out_id AND m.client_id=t.client_id
      WHERE t.client_id=${client} AND m.status=1 AND m.transfer_out_date BETWEEN ${firstDay} AND ${lastDay}
      UNION ALL
      SELECT t.variant_id, m.stock_adjustment_date, 'adjust', IF(m.stock_type=1,t.qty,-t.qty), 0, 0
      FROM stock_adjustments_tran t JOIN stock_adjustments_mast m ON m.id=t.stock_adjustment_id AND m.client_id=t.client_id
      WHERE t.client_id=${client} AND m.status=1 AND m.stock_adjustment_date BETWEEN ${firstDay} AND ${lastDay}
      UNION ALL
      SELECT variant_id, stock_date, 'purchase', purchase, free_qty, purchase_return FROM stock
      WHERE client_id=${client} AND stock_date BETWEEN ${firstDay} AND ${lastDay}
        AND (purchase<>0 OR free_qty<>0 OR purchase_return<>0)
    ) movements WHERE variant_id IN (${ids}) LIMIT ${limit + 1}
  `)
  const { events, missingCombo } = await restaurantStockChanges(db, client, start, end)
  const movements: StockMovement[] = []
  for (const row of changes) {
    const base = { variantId: row.variant_id, day: iso(row.day) }
    if (Number(row.qty)) movements.push({ ...base, kind: row.kind, qty: Number(row.qty) })
    if (Number(row.free)) movements.push({ ...base, kind: row.kind === 'purchase' ? 'purchaseFree' : 'freeIn', qty: Number(row.free) })
    if (Number(row.returned)) movements.push({ ...base, kind: 'purchaseReturn', qty: Number(row.returned) })
  }
  const units = new Map<string, { variants: MovementVariant[]; movements: StockMovement[] }>()
  const byVariant = new Map<bigint, StockMovement[]>()
  for (const v of closing) {
    const unit = v.uom?.trim() || 'Unspecified'
    const group = units.get(unit) ?? { variants: [], movements: [] }
    group.variants.push({ ...v, variantId: v.id, currentQty: v.availableQty ?? 0 })
    units.set(unit, group)
    byVariant.set(v.id, group.movements)
  }
  const moved = new Set<bigint>()
  for (const move of [...movements, ...events]) {
    byVariant.get(move.variantId)?.push(move)
    moved.add(move.variantId)
  }
  const rows: Record<string, unknown>[] = []
  const totals: Record<string, string | number> = {}
  const from = iso(firstDay), to = iso(lastDay)
  for (const [uom, group] of units) {
    const source = { ...group, truncated: false }
    // Keep variants with no activity visible in detail without counting a balance twice.
    if (reportType === 'detailed') for (const v of group.variants) {
      if (!moved.has(v.variantId)) group.movements.push({ day: to, kind: 'adjust', variantId: v.variantId, qty: 0 })
    }
    const summary = stockMovementRows(source, from, to, 'summary')
    const result = reportType === 'summary' ? summary : stockMovementRows(source, from, to, 'detailed')
    for (const row of result.rows) rows.push({ ...row, id: rows.length + 1, uom })
    for (const [key, qty] of Object.entries(summary.totals)) {
      if (units.size === 1) totals[key] = Number(qty)
      else if (qty || key === 'openingBalance' || key === 'closingBalance')
        totals[key] = (totals[key] ? totals[key] + ', ' : '') + qty + ' ' + uom
    }
  }
  if (changes.length > limit || rows.length > limit) throw new ApiError(422, 'Too many movements. Narrow the filters.')
  if (units.size === 1) totals.uom = [...units.keys()][0]!
  return { rows, totals, missingCombo }
}

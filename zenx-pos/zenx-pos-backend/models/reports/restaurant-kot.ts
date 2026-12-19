import type { Prisma } from '@prisma/client'
import type { KotReportFilters, ReportOption } from './contracts.ts'
import { zonedParts } from '../system/business-time.ts'
import { ApiError } from '../../routes/auth/service.ts'

export type RestaurantKotFilters = KotReportFilters & { tableId?: bigint; status?: number; kotNo?: string }
export type KotResult = {
  rows: Array<Record<string, unknown>>
  totals: Record<string, number>
  options: { users: ReportOption[]; tables: ReportOption[] }
}

const statuses = ['Unknown', 'Pending', 'Preparing', 'Ready', 'Served', 'Cancelled']
const fields = ['unknown', 'kotPending', 'kotPreparing', 'kotReady', 'kotServed', 'kotCancelled']
const counts = (): Record<string, number> => ({
  kotCount: 0, kotPending: 0, kotPreparing: 0, kotReady: 0, kotServed: 0, kotCancelled: 0,
})
const orderLabels = ['Dine-in', 'Dine-in', 'Takeaway', 'Delivery']
const calendarDate = (date: Date) => date.toISOString().slice(0, 10).split('-').reverse().join('-')

export async function restaurantKot(db: Prisma.TransactionClient, client_id: bigint, filters: RestaurantKotFilters,
  limit: number): Promise<KotResult> {
  const range = { client_id, kot_date: { gte: filters.from, lte: filters.to } }
  const tickets = await db.kotMast.findMany({
    where: { ...range, waiter_id: filters.userId, table_id: filters.tableId, kot_status: filters.status,
      ...(filters.kotNo && { kot_no: { contains: filters.kotNo } }) },
    select: { id: true, kot_date: true, kot_no: true, created_at: true, waiter_id: true, table_id: true,
      direct_bill_id: true, kot_status: true, remarks: true, table_session_id: true },
    orderBy: [{ kot_date: 'desc' }, { id: 'desc' }], take: limit + 1,
  })
  if (tickets.length > limit) throw new ApiError(422, 'KOT report is too large. Narrow the filters.')
  // Keep the choices independent of the selected waiter, table and status.
  const waiters = await db.kotMast.groupBy({ by: ['waiter_id'], where: { ...range, waiter_id: { not: null } } })
  const users = await db.clientUsers.findMany({ where: { client_id, id: { in: waiters.flatMap(w => w.waiter_id ? [w.waiter_id] : []) } },
    select: { id: true, name: true }, orderBy: { name: 'asc' } })
  const tables = await db.tables.findMany({ where: { client_id }, select: { id: true, table_name: true }, orderBy: { table_name: 'asc' } })
  const options = {
    users: users.map(u => ({ value: Number(u.id), label: u.name || 'User ' + u.id })),
    tables: tables.map(t => ({ value: Number(t.id), label: t.table_name })),
  }
  const totals = counts()
  const days = new Map<string, { date: string; waiter: string; counts: Record<string, number> }>()
  const waiterNames = new Map(users.map(u => [u.id, u.name || 'User ' + u.id]))
  for (const ticket of tickets) {
    const date = calendarDate(ticket.kot_date!)
    const key = date + ':' + ticket.waiter_id
    const day = days.get(key) ?? { date, waiter: waiterNames.get(ticket.waiter_id ?? 0n) ?? '-', counts: counts() }
    const field = fields[ticket.kot_status] ?? 'unknown'
    for (const group of [day.counts, totals]) {
      group.kotCount += 1
      group[field] = (group[field] ?? 0) + 1
    }
    days.set(key, day)
  }
  if (filters.reportType === 'summary') {
    return { options, totals, rows: [...days.values()].map(({ date, waiter, counts }, i) => ({ id: i + 1, date, waiter, ...counts })) }
  }

  const items = await db.kotTran.findMany({
    where: { client_id, kot_id: { in: tickets.map(t => t.id) } },
    select: { kot_id: true, product_id: true, qty: true, item_status: true },
    orderBy: { id: 'asc' }, take: limit + 1,
  })
  if (items.length > limit) throw new ApiError(422, 'Too many KOT items. Narrow the filters.')
  const products = await db.products.findMany({ where: { client_id, id: { in: [...new Set(items.map(i => i.product_id))] } },
    select: { id: true, product_full_name: true } })
  const names = new Map(products.map(p => [p.id, p.product_full_name]))
  const tableNames = new Map(tables.map(t => [t.id, t.table_name]))
  const direct = tickets.flatMap(t => t.direct_bill_id ? [t.direct_bill_id] : [])
  const bills = direct.length ? await db.kotBillMast.findMany({ where: { client_id, id: { in: direct } },
    select: { id: true, bill_type: true } }) : []
  const types = new Map(bills.map(b => [b.id, orderLabels[b.bill_type]]))
  const lines = new Map<bigint, typeof items>()
  for (const item of items) {
    const list = lines.get(item.kot_id) ?? []
    list.push(item)
    lines.set(item.kot_id, list)
  }
  let active = 0, cancelled = 0
  const rows = tickets.map((t, index) => {
    const clock = t.created_at && zonedParts(t.created_at)
    // Direct checkout saves this label on the ticket, including after the bill is archived.
    const savedType = /^(Dine In|Take Away|Delivery) #/.exec(t.remarks ?? '')?.[1]
    const fallback = savedType === 'Dine In' ? 'Dine-in' : savedType === 'Take Away' ? 'Takeaway' : savedType
    const orderType = t.direct_bill_id ? types.get(t.direct_bill_id) ?? fallback : t.table_session_id || t.table_id ? 'Dine-in' : null
    let qty = 0, voidQty = 0
    const itemSummary = (lines.get(t.id) ?? []).map(item => {
      const removed = t.kot_status === 5 || item.item_status === 5
      const hundredths = Math.round(Number(item.qty) * 100)
      if (removed) voidQty += hundredths
      else qty += hundredths
      return (names.get(item.product_id) ?? 'Unknown item') + ' x ' + Number(item.qty) + (removed ? ' (Cancelled)' : '')
    }).join('; ')
    active += qty
    cancelled += voidQty
    return { id: index + 1, date: calendarDate(t.kot_date!), time: clock ? clock.hour + ':' + clock.minute : '-',
      kotNo: t.kot_no, orderType: orderType ?? '-', table: t.table_id ? tableNames.get(t.table_id) ?? '-' : '-',
      waiter: t.waiter_id ? waiterNames.get(t.waiter_id) ?? '-' : '-', kotStatus: statuses[t.kot_status] ?? 'Unknown',
      itemSummary, kotQty: qty / 100, cancelledQty: voidQty / 100 }
  })
  return { rows, options, totals: { kotQty: active / 100, cancelledQty: cancelled / 100 } }
}

import type { Prisma } from '@prisma/client'
import { businessDateText, zonedParts } from '../system/business-time.ts'
import { ApiError } from '../../routes/auth/service.ts'

export type RestaurantKind = 'reservation' | 'discounts' | 'cancellation'
export type RestaurantRange = { from: Date; to: Date; calendarFrom: Date; calendarTo: Date }
type Row = Record<string, string | number>
const pad = (n: number) => String(n).padStart(2, '0')

export async function restaurantRows(db: Prisma.TransactionClient, client_id: bigint, kind: RestaurantKind,
  dates: RestaurantRange, limit: number, filters: { status?: number; search?: string } = {}): Promise<Row[]> {
  const range = { gte: dates.from, lte: dates.to }
  const take = limit + 1
  function checked<T>(rows: T[]) {
    if (rows.length > limit) throw new ApiError(422, 'Too many records. Choose a shorter date range.')
    return rows
  }
  if (kind === 'reservation') {
    const bookings = checked(await db.tableReservations.findMany({
      where: { client_id, reservation_time: range }, take,
      orderBy: [{ reservation_time: 'desc' }, { id: 'desc' }],
      select: { id: true, reservation_time: true, reservation_status: true, arrived_at: true,
        no_of_persons: true, duration_minutes: true, rel_table_id: { select: { table_name: true } },
        rel_customer_id: { select: { customer_name: true, mobile: true } } },
    }))
    const ids = bookings.filter(b => b.reservation_status === 5).map(b => b.id)
    const complete = new Set(ids.length ? (await db.tableSessions.findMany({
      where: { client_id, reservation_id: { in: ids }, checkout_time: { not: null } },
      select: { reservation_id: true },
    })).map(s => s.reservation_id) : [])
    return bookings.map(b => {
      const t = zonedParts(b.reservation_time)
      const status = complete.has(b.id) ? 3 : b.reservation_status
      const row = { date: businessDateText(b.reservation_time), time: t.hour + ':' + t.minute,
        status: ['', b.arrived_at ? 'Waiting' : 'Reserved', 'No-show', 'Completed', 'Cancelled', 'Checked in'][status] || 'Unknown',
        table: b.rel_table_id.table_name ?? '-', customerName: b.rel_customer_id?.customer_name ?? '-',
        guests: b.no_of_persons, duration: b.duration_minutes }
      const query = (filters.search ?? '').trim().toLocaleLowerCase()
      const searchText = [b.rel_customer_id?.customer_name, b.rel_customer_id?.mobile, b.rel_table_id.table_name].filter(Boolean).join(' ').toLocaleLowerCase()
      return { ...row, _status: status, _matches: !query || searchText.includes(query) }
    }).filter(row => (filters.status === undefined || row._status === filters.status) && row._matches).map(({ _status, _matches, ...row }) => row)
  }
  const cancelled = kind === 'cancellation'
  const query = {
    where: { client_id, bill_date: range, bill_mode: cancelled ? 5 : { not: 5 } }, take,
    select: { bill_date: true, bill_no: true, discount: true, grand_total: true, coupon_id: true },
    orderBy: [{ bill_date: 'desc' as const }, { id: 'desc' as const }],
  }
  const current = await db.kotBillMast.findMany(query)
  const archived = await db.kotPrevBillMast.findMany(query)
  const key = (no: string, date: Date) => businessDateText(date) + ':' + no
  const bills = checked([...new Map([...archived, ...current].map(b => [key(b.bill_no, b.bill_date), b])).values()])
    .sort((a, b) => b.bill_date.getTime() - a.bill_date.getTime())
  if (!cancelled) {
    // Some free-item benefits only have a checkout audit record. Never add
    // these amounts to the saved bill discount, which can already include them.
    const logs = checked(await db.audits.findMany({
      where: { client_id, type: 'add', created_at: range, description: { startsWith: 'KOT bill ', contains: ' saved with ' } },
      select: { created_at: true, description: true }, take,
    }))
    const details = new Map<string, string>()
    for (const log of logs) {
      const match = /^KOT bill (\d+) saved with (.+)$/s.exec(log.description ?? '')
      if (match && log.created_at) details.set(key(match[1]!, log.created_at), match[2]!)
    }
    return bills.flatMap(b => {
      const benefits = details.get(key(b.bill_no, b.bill_date)) ?? ''
      const discountAmount = Number(b.discount)
      const offers = [b.coupon_id > 0n && 'Coupon', benefits.includes('Bill Buster #') && 'Bill Buster',
        benefits.includes('complimentary rule #') && 'Complimentary'].filter(Boolean)
      if (!discountAmount && !offers.length && !benefits) return []
      return [{ date: businessDateText(b.bill_date), billNo: b.bill_no, offer: offers.join(' + ') || 'Discount',
        benefits, discountAmount, billAmount: Number(b.grand_total) }]
    })
  }

  const rows: Row[] = bills.map(b => ({ date: businessDateText(b.bill_date), type: 'Bill',
    reference: b.bill_no, detail: 'Cancelled bill', amount: Number(b.grand_total) }))
  // KOT dates are SQL DATE values. List fully cancelled tickets once, and
  // show individual items only for partial cancellations.
  const kot = { client_id, kot_date: { gte: dates.calendarFrom, lte: dates.calendarTo } }
  const tickets = checked(await db.kotMast.findMany({
    where: { ...kot, kot_status: 5 }, select: { kot_no: true, kot_date: true }, take,
  }))
  const items = checked(await db.kotTran.findMany({
    where: { client_id, item_status: 5, rel_kot_id: { ...kot, kot_status: { not: 5 } } },
    select: { qty: true, rel_kot_id: { select: { kot_no: true, kot_date: true } },
      rel_product_id: { select: { product_full_name: true } } }, take,
  }))
  function addTicket(ticket: { kot_date: Date | null; kot_no: string }, type: string, detail: string) {
    const d = ticket.kot_date
    if (d) rows.push({ date: pad(d.getUTCDate()) + '-' + pad(d.getUTCMonth() + 1) + '-' + d.getUTCFullYear(),
      type, reference: ticket.kot_no, detail })
  }
  for (const t of tickets) addTicket(t, 'KOT', 'Entire ticket cancelled')
  for (const i of items) addTicket(i.rel_kot_id, 'Item', Number(i.qty) + ' x ' + i.rel_product_id.product_full_name)
  const sortable = (r: Row) => String(r.date).split('-').reverse().join('')
  return checked(rows).sort((a, b) => sortable(b).localeCompare(sortable(a)) ||
    String(a.type).localeCompare(String(b.type)) || String(a.reference).localeCompare(String(b.reference)) ||
    String(a.detail).localeCompare(String(b.detail)))
}

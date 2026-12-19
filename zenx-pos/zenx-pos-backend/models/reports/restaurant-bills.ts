import type { Prisma } from '@prisma/client'
import type { BillSummaryFilters } from './contracts.ts'
import { businessDateText, zonedParts } from '../system/business-time.ts'
import { ApiError } from '../../routes/auth/service.ts'

export type RestaurantBillFilters = BillSummaryFilters & { orderType?: 'dineIn' | 'takeaway'; billNo?: string }
const key = (b: { bill_date: Date; bill_no: string }) => b.bill_date.getTime() + ':' + b.bill_no
const money = (mills: number) => Math.round(mills / 10) / 100

export async function restaurantBills(db: Prisma.TransactionClient, client_id: bigint, f: RestaurantBillFilters, limit: number) {
  const range = { client_id, bill_date: { gte: f.from, lte: f.to }, bill_no: f.billNo }
  const query = {
    where: { ...range, user_id: f.userId, bill_mode: { not: 5 },
      bill_type: { in: f.orderType === 'takeaway' ? [2] : f.orderType === 'dineIn' ? [0, 1] : [0, 1, 2] } },
    select: { bill_no: true, bill_date: true, bill_type: true, waiter_id: true, grand_total: true, rel_table_id: { select: { table_name: true } } },
    take: limit + 1,
  }
  const current = await db.kotBillMast.findMany(query)
  const archive = await db.kotPrevBillMast.findMany(query)
  const bills = new Map([...archive, ...current].map(b => [key(b), b]))
  if (bills.size > limit || current.length > limit || archive.length > limit)
    throw new ApiError(422, 'Too many bills. Narrow the date range.')
  const waiterIds = [...new Set([...bills.values()].flatMap(b => b.waiter_id ? [b.waiter_id] : []))]
  const waiters = waiterIds.length ? await db.clientUsers.findMany({
    where: { client_id, id: { in: waiterIds } }, select: { id: true, name: true },
  }) : []
  const waiterNames = new Map(waiters.map(u => [u.id, u.name || 'User ' + u.id]))
  // Payments remain in the same table after day close. Keep all modes for split bills.
  const payments = await db.kotBillPayments.findMany({
    where: range, take: limit + 1,
    select: { bill_date: true, bill_no: true, payment_mode_id: true, amount: true, tendered_change: true },
  })
  if (payments.length > limit) throw new ApiError(422, 'Too many payments. Narrow the date range.')
  const modes = await db.paymentModes.findMany({ where: { client_id }, select: { id: true, payment_mode: true } })
  const names = new Map(modes.map(m => [m.id, m.payment_mode]))
  const byBill = new Map<string, Map<bigint, number>>()
  for (const p of payments) {
    const id = key(p)
    if (!bills.has(id)) continue
    const sums = byBill.get(id) ?? new Map<bigint, number>()
    const amount = Math.round(Number(p.amount) * 1000) * (p.tendered_change === 2 ? -1 : 1)
    sums.set(p.payment_mode_id, (sums.get(p.payment_mode_id) ?? 0) + amount)
    byBill.set(id, sums)
  }
  const sorted = [...bills.values()].sort((a,b) => b.bill_date.getTime() - a.bill_date.getTime() || b.bill_no.localeCompare(a.bill_no, 'en', { numeric: true }))
  const rows = sorted.filter(b => !f.paymentModeId || byBill.get(key(b))?.has(f.paymentModeId)).map((b,i) => {
    const { hour, minute } = zonedParts(b.bill_date)
    return { id: i + 1, billNo: b.bill_no, billDate: businessDateText(b.bill_date), time: hour + ':' + minute,
      orderType: b.bill_type === 2 ? 'Takeaway' : 'Dine In', table: b.bill_type === 2 ? '-' : b.rel_table_id?.table_name ?? '-',
      waiter: waiterNames.get(b.waiter_id ?? 0n) ?? '-',
      billAmount: money(Math.round(Number(b.grand_total) * 1000)),
      payments: Array.from(byBill.get(key(b)) ?? new Map<bigint, number>(), ([id, value]) => ({ mode: names.get(id) ?? 'Unknown', amount: money(value) })) }
  })
  return { rows, totals: { count: rows.length,
    billAmount: rows.reduce((sum,r) => sum + Math.round(r.billAmount * 100), 0) / 100,
    amount: rows.reduce((sum,r) => sum + r.payments.reduce((n,p) => n + Math.round(p.amount * 100), 0), 0) / 100 } }
}

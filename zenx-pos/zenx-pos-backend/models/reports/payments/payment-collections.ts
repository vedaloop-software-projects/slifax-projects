import type { PaymentSourceRow, ReportOption } from '../contracts.ts'
import { businessDateText, zonedParts } from '../../system/business-time.ts'

type View = 'date' | 'mode' | 'bill'
type Row = Record<string, string | number>
const money = (mills: number) => Math.round(mills / 10) / 100

// Build the full set of columns and totals before the service pages the grouped rows.
export function paymentCollections(source: PaymentSourceRow[], view: View, users: ReportOption[]) {
  const cashiers = new Map(users.map(user => [String(user.value), user.label]))
  const modes = new Map<string, { key: string; label: string; amount: number; bills: Set<string> }>()
  const groups = new Map<string, { fields: Row; amounts: Map<string, number>; total: number }>()
  let sum = 0
  for (const p of source) {
    const billNo = p.billNo ?? String(p.billNumber)
    const bill = p.billDate.getTime() + ':' + billNo
    const key = 'paymentMode_' + p.paymentModeId
    const mode = modes.get(key) ?? { key, label: p.paymentMode.toUpperCase(), amount: 0, bills: new Set<string>() }
    const amount = Math.round(p.amount * 1000) * (p.tenderedChange === 2 ? -1 : 1)
    if (p.tenderedChange !== 2) mode.bills.add(bill)
    mode.amount += amount
    modes.set(key, mode)
    sum += amount
    if (view === 'mode') continue
    const date = businessDateText(p.billDate)
    const groupKey = view === 'date' ? date : bill
    let group = groups.get(groupKey)
    if (!group) {
      const fields: Row = { date }
      if (view === 'bill') {
        const { hour, minute } = zonedParts(p.billDate)
        fields.billNo = billNo
        fields.time = hour + ':' + minute
        fields.cashier = cashiers.get(String(p.userId)) ?? (p.userId ? 'User ' + p.userId : '-')
      }
      group = { fields, amounts: new Map(), total: 0 }
      groups.set(groupKey, group)
    }
    group.amounts.set(key, (group.amounts.get(key) ?? 0) + amount)
    group.total += amount
  }
  const ordered = [...modes.values()].sort((a,b) => a.label.localeCompare(b.label))
  const names = new Set(['TOTAL', 'DATE', 'CASHIER', 'TIME', 'BILL NO', 'S.NO'])
  const modeColumns = ordered.map(({ key, label }) => {
    let title = label
    while (names.has(title)) title += ' (' + key.slice(12) + ')'
    names.add(title)
    return { key, label: title }
  })
  const totalCollection = money(sum)
  const rows: Row[] = []
  const totals: Record<string, number> = {}
  if (view === 'mode') {
    let count = 0
    for (const [i, mode] of ordered.entries()) {
      count += mode.bills.size
      rows.push({ id: i + 1, paymentMode: modeColumns[i]!.label, transactionCount: mode.bills.size,
        totalCollection: money(mode.amount), collectionShare: sum ? Math.round(mode.amount * 10000 / sum) / 100 : 0 })
    }
    Object.assign(totals, { transactionCount: count, totalCollection, collectionShare: sum ? 100 : 0 })
  } else {
    for (const group of groups.values()) {
      const row: Row = { id: rows.length + 1, ...group.fields, rowTotal: money(group.total) }
      for (const [key, amount] of group.amounts) row[key] = money(amount)
      rows.push(row)
    }
    for (const mode of ordered) totals[mode.key] = money(mode.amount)
    totals.rowTotal = totalCollection
  }
  return { paymentView: view, modeColumns, rows, totals, totalCollection }
}

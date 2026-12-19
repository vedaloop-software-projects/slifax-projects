import type { Prisma } from '@prisma/client'
import { stockRows } from '../kot/combos.ts'

export type Register = 'margin' | 'gst' | 'customer'
export type SaleLine = {
  date: string; bill: string; billNo: string; customerId: bigint | null
  product: bigint; variant: bigint; code: string; name: string; category: string
  unitPrice: number; qty: number; net: number; discount: number; tax: number; rate: number; charges: number; snapshot?: unknown
}
type Labels = Record<string, string | number>
const bucket = () => ({ bills: new Set<string>(), qty: 0, net: 0, tax: 0, discount: 0, cost: 0, charges: 0, rates: new Map<number, { base: number; tax: number }>() })
type Bucket = ReturnType<typeof bucket>

// Use the same cent allocations as the Sales Report. Aggregate before paging.
export async function salesRegister(db: Prisma.TransactionClient, client_id: bigint, kind: Register, detailed: boolean, lines: SaleLine[]) {
  const customers = new Map(kind === 'customer' ? (await db.customers.findMany({
    where: { client_id, id: { in: [...new Set(lines.flatMap(l => l.customerId ? [l.customerId] : []))] } },
    select: { id: true, customer_name: true },
  })).map(c => [c.id, c.customer_name] as const) : [])
  const parts = (l: SaleLine) => stockRows([{ product_id: l.product, variant_id: l.variant, qty: l.qty, combo_snapshot: l.snapshot }])
  const ids = new Set(lines.map(l => l.variant))
  if (kind === 'margin') for (const line of lines) for (const part of parts(line)) ids.add(part.variant_id)
  const variants = new Map(kind !== 'gst' && (detailed || kind === 'margin') ? (await db.productVariants.findMany({
    where: { client_id, id: { in: [...ids] } }, select: { id: true, variant_code: true, pack_size: true, cost_price: true },
  })).map(v => [v.id, v] as const) : [])
  const rates = [...new Set(lines.map(l => l.rate))].sort((a,b) => a-b)
  const groups = new Map<string, { labels: Labels; sums: Bucket }>()
  const total = bucket()
  let zeroCost = false
  for (const l of lines) {
    const labels: Labels = { date: l.date }
    const dimensions = [l.date]
    if (kind === 'customer') {
      labels.customerId = l.customerId?.toString() ?? '-'
      labels.customerName = l.customerId ? customers.get(l.customerId) || 'Customer ' + l.customerId : 'Walk-in'
      dimensions.push(String(l.customerId))
      if (detailed) {
        labels.unitPrice = l.unitPrice
        dimensions.push(String(l.unitPrice))
      }
    }
    if (detailed && kind !== 'margin') {
      labels.billNo = l.billNo
      dimensions.push(l.bill)
    }
    if (kind === 'margin') {
      labels.category = l.category
      dimensions.push(l.category)
    }
    if (detailed && kind !== 'gst') {
      const variant = variants.get(l.variant)
      Object.assign(labels, { itemCode: l.code, itemName: l.name, variantCode: variant?.variant_code ?? '', packSize: variant?.pack_size ?? '' })
      dimensions.push(String(l.product), String(l.variant))
    }
    const key = JSON.stringify(dimensions)
    const group = groups.get(key) ?? { labels, sums: bucket() }
    groups.set(key, group)
    let cost = 0
    if (kind === 'margin') {
      for (const part of parts(l)) {
        const price = Number(variants.get(part.variant_id)?.cost_price ?? 0)
        if (!price) zeroCost = true
        cost += price * part.qty
      }
    }
    for (const sums of [group.sums, total]) {
      sums.bills.add(l.bill)
      sums.qty += l.qty
      sums.net += l.net
      sums.tax += l.tax
      sums.discount += l.discount
      sums.cost += Math.round(cost * 100)
      sums.charges += l.charges
      if (kind === 'gst') {
        const pair = sums.rates.get(l.rate) ?? { base: 0, tax: 0 }
        pair.base += l.net - l.tax - l.charges
        pair.tax += l.tax
        sums.rates.set(l.rate, pair)
      }
    }
  }
  const metrics = (b: Bucket): Record<string, number> => {
    const net = b.net - b.tax
    const result: Record<string, number> = { billCount: b.bills.size, qtySold: Math.round(b.qty * 1000) / 1000,
      discountAmount: b.discount / 100, taxAmount: b.tax / 100, netExcl: net / 100, netIncl: b.net / 100 }
    if (kind === 'margin') Object.assign(result, {
      salesValue: (net + b.discount) / 100, costValue: b.cost / 100, netSales: net / 100,
      netProfit: (net - b.cost) / 100, profitPercent: net ? Math.round((net - b.cost) * 10000 / net) / 100 : 0,
    })
    if (kind === 'gst') {
      for (const rate of rates) {
        const pair = b.rates.get(rate)
        result['gst' + rate + 'Sales'] = (pair?.base ?? 0) / 100
        result['salesTax' + rate] = (pair?.tax ?? 0) / 100
      }
      Object.assign(result, { basicValue: (net - b.charges) / 100, otherCharges: b.charges / 100, totalAmount: b.net / 100, billAmount: b.net / 100 })
    }
    return result
  }
  const rows = [...groups.values()].map(({ labels, sums }, i) => ({ id: i + 1, ...labels, ...metrics(sums) }))
  return { rows, totals: metrics(total), taxRates: kind === 'gst' ? rates : [],
    ...(kind === 'margin' && { valuationNote: 'Estimated gross profit uses current costs and sales excluding GST. Combos use saved components when available, otherwise the item cost.' +
      (zeroCost ? ' Some costs are missing or zero and counted as zero.' : '') }) }
}

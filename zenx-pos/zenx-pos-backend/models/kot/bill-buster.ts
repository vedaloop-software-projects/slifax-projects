import type { Prisma } from '@prisma/client'
import { businessCalendarDay } from '../system/business-time.ts'
import { cents } from './complimentary.ts'

export type BillBusterSelection = { schemeId: number; rewardIds: number[] }
type Line = {
  product_id: bigint
  variant_id: bigint
  amount: unknown
  discount_amount: unknown
  gst_amount: unknown
  gst_percentage: unknown
}

async function discountable(db: Prisma.TransactionClient, clientId: bigint, rows: Line[]) {
  const controls = await db.productControls.findMany({
    where: { client_id: clientId, product_id: { in: [...new Set(rows.map(row => row.product_id))] }, allow_discount: 1 },
    select: { product_id: true },
  })
  return new Set(controls.map(control => control.product_id))
}

export async function kotBillBusterOffers(db: Prisma.TransactionClient, clientId: bigint, rows: Line[]) {
  if (!rows.length) return []
  const today = businessCalendarDay()
  const subtotal = cents(rows.reduce((sum, row) => sum + Number(row.amount), 0)) / 100
  const schemes = await db.billBusters.findMany({
    where: { client_id: clientId, status: 1, bill_amount: { lte: subtotal }, from_date: { lte: today }, to_date: { gte: today } },
    orderBy: [{ bill_amount: 'desc' }, { id: 'asc' }], take: 100,
  })
  if (!schemes.length) return []
  const rewards = await db.childBillBusters.findMany({
    where: { client_id: clientId, bill_buster_id: { in: schemes.map(scheme => scheme.id) } },
    orderBy: { id: 'asc' },
  })
  const [products, variants] = rewards.length ? await Promise.all([
    db.products.findMany({
      where: { client_id: clientId, status: 1, trash: 0, id: { in: rewards.map(reward => reward.product_id) } },
      select: { id: true, product_full_name: true },
    }),
    db.productVariants.findMany({
      where: { client_id: clientId, status: 1, trash: 0, id: { in: rewards.map(reward => reward.variant_id) } },
      select: { id: true, product_id: true, pack_size: true },
    }),
  ]) : [[], []]
  const productNames = new Map(products.map(product => [product.id, product.product_full_name]))
  const byVariant = new Map(variants.map(variant => [variant.id, variant]))
  const discountableIds = schemes.some(scheme => Number(scheme.discount_percentage) > 0)
    || rewards.some(reward => Number(reward.discount_percentage) > 0)
    ? await discountable(db, clientId, rows) : new Set<bigint>()
  const canDiscount = (row: Line) => discountableIds.has(row.product_id) && Number(row.amount) > Number(row.discount_amount)
  return schemes.flatMap(scheme => {
    const discountPercentage = Number(scheme.discount_percentage)
    if (discountPercentage > 0 && !rows.some(canDiscount)) return []
    const items = rewards.flatMap(reward => {
      if (reward.bill_buster_id !== scheme.id) return []
      const variant = byVariant.get(reward.variant_id)
      const name = productNames.get(reward.product_id)
      if (!name || variant?.product_id !== reward.product_id) return []
      const freeQty = Number(reward.free_qty)
      const itemDiscount = Number(reward.discount_percentage)
      if (!freeQty && (!itemDiscount || !rows.some(row =>
        row.variant_id === variant.id && row.product_id === variant.product_id && canDiscount(row)))) return []
      return [{ id: Number(reward.id), productId: Number(reward.product_id), variantId: Number(variant.id),
        name, portion: variant.pack_size, freeQty, discountPercentage: itemDiscount }]
    })
    if (!discountPercentage && !items.length) return []
    return [{ id: Number(scheme.id), name: scheme.scheme_name, minimum: Number(scheme.bill_amount),
      fromDate: scheme.from_date?.toISOString().slice(0, 10), toDate: scheme.to_date?.toISOString().slice(0, 10),
      discountPercentage, items: discountPercentage > 0 ? [] : items }]
  })
}

export async function applyKotBillBuster<T extends Line>(
  db: Prisma.TransactionClient, clientId: bigint, rows: T[], selection: BillBusterSelection, exclusiveTax: boolean,
) {
  const scheme = (await kotBillBusterOffers(db, clientId, rows)).find(offer => offer.id === selection.schemeId)
  if (!scheme) throw new Error('Bill Buster is no longer applicable.')
  const rewards = scheme.items.filter(item => selection.rewardIds.includes(item.id))
  if (rewards.length !== selection.rewardIds.length || (!scheme.discountPercentage && !rewards.length))
    throw new Error('Invalid Bill Buster rewards.')
  const discountableIds = scheme.discountPercentage || rewards.some(item => !item.freeQty)
    ? await discountable(db, clientId, rows) : new Set<bigint>()
  let benefit = 0
  const lines = rows.map(row => {
    const item = rewards.find(reward => !reward.freeQty && BigInt(reward.variantId) === row.variant_id)
    const percentage = discountableIds.has(row.product_id) ? (scheme.discountPercentage || item?.discountPercentage || 0) : 0
    if (!percentage) return row
    const base = Math.max(0, cents(Number(row.amount) - Number(row.discount_amount)))
    const reduction = Math.round(base * percentage / 100)
    const gst = cents(Number(row.gst_amount))
    const rate = Number(row.gst_percentage)
    const tax = Math.round((base - reduction) * rate / (exclusiveTax ? 100 : 100 + rate))
    benefit += reduction + (exclusiveTax ? gst - tax : 0)
    const discount = cents(Number(row.discount_amount)) + reduction
    return { ...row, discount_amount: discount / 100, gst_amount: tax / 100,
      discount_percentage: Number(row.amount) ? discount / Number(row.amount) : 0 }
  })
  const gifts = rewards.filter(item => item.freeQty > 0)
  if (!benefit && !gifts.length) throw new Error('Bill Buster has no discountable items in this bill.')
  return { name: scheme.name, amount: benefit / 100, gifts, lines }
}

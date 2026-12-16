import type { KotTempTran, Prisma } from '@prisma/client'
import { cents } from '../complimentary.ts'

type ProductVariant = { product_id: bigint; variant_id: bigint }
export type PurchaseTier = { minimumQty: number; unitPrice: number }

export const productVariantKey = ({ product_id, variant_id }: ProductVariant) => `${product_id}:${variant_id}`

export const groupKey = (session: bigint | null, product: bigint, variant: bigint) =>
  [session, product, variant].join(':')

export function groupOfferLines<T extends KotTempTran>(rows: T[]) {
  const groups = new Map<string, T[]>()
  const pairs = new Map<string, ProductVariant>()
  for (const row of rows) {
    if (row.coupon_id || Number(row.qty) <= 0) continue
    const product = productVariantKey(row)
    const key = groupKey(row.table_session_id, row.product_id, row.variant_id)
    const group = groups.get(key)
    if (group) group.push(row)
    else groups.set(key, [row])
    pairs.set(product, { product_id: row.product_id, variant_id: row.variant_id })
  }
  return { groups, pairs }
}

// Resolve the quantity break against the original sale amounts, before VIP repricing.
export async function purchaseTiersForCart(
  db: Prisma.TransactionClient, clientId: bigint, { groups, pairs }: ReturnType<typeof groupOfferLines>, day: Date,
) {
  const byLine = new Map<bigint, PurchaseTier>()
  if (!groups.size) return byLine
  const tiers = await kotPurchaseTiers(db, clientId, [...pairs.values()], day)
  for (const group of groups.values()) {
    const quantity = group.reduce((sum, row) => sum + Number(row.qty), 0)
    const tier = tiers.get(productVariantKey(group[0]!))?.find(candidate => candidate.minimumQty <= quantity + 1e-9)
    if (!tier) continue
    for (const row of group) {
      if (cents(Number(row.qty) * tier.unitPrice) < cents(Number(row.amount))) byLine.set(row.id, tier)
    }
  }
  return byLine
}

async function kotPurchaseTiers(
  db: Prisma.TransactionClient,
  clientId: bigint,
  pairs: ProductVariant[],
  day: Date,
) {
  const schemes = await db.purchaseWiseDiscounts.findMany({
    where: { client_id: clientId, status: 1, from_date: { lte: day }, to_date: { gte: day }, OR: pairs },
    orderBy: { id: 'asc' },
    select: { id: true, product_id: true, variant_id: true },
  })
  const tiersByPair = new Map<string, PurchaseTier[]>()
  if (!schemes.length) return tiersByPair
  const tiers = await db.childPurchaseWiseDiscounts.findMany({
    where: { client_id: clientId, purchase_wise_discount_id: { in: schemes.map(scheme => scheme.id) },
      purchase_qty: { gt: 0 }, sale_price: { gt: 0 } },
    orderBy: [{ purchase_qty: 'desc' }, { sale_price: 'asc' }, { id: 'asc' }],
    select: { purchase_wise_discount_id: true, purchase_qty: true, sale_price: true },
  })
  const schemeById = new Map(schemes.map(scheme => [scheme.id, scheme]))
  for (const tier of tiers) {
    const scheme = schemeById.get(tier.purchase_wise_discount_id)
    if (!scheme) continue
    const key = productVariantKey(scheme)
    const prices = tiersByPair.get(key) ?? []
    prices.push({ minimumQty: Number(tier.purchase_qty), unitPrice: Number(tier.sale_price) })
    tiersByPair.set(key, prices)
  }
  return tiersByPair
}

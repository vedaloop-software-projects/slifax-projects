import type { Prisma } from '@prisma/client'

type ProductVariant = { product_id: bigint; variant_id: bigint }
export type PurchaseTier = { minimumQty: number; unitPrice: number }

export const productVariantKey = ({ product_id, variant_id }: ProductVariant) => `${product_id}:${variant_id}`

export async function kotPurchaseTiers(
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

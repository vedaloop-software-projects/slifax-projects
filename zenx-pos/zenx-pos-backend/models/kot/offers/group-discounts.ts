import type { Prisma } from '@prisma/client'

type ProductVariant = { product_id: bigint; variant_id: bigint }
const pair = ({ product_id, variant_id }: ProductVariant) => `${product_id}:${variant_id}`

export async function kotGroupDiscountRates(
  db: Prisma.TransactionClient,
  clientId: bigint,
  pairs: ProductVariant[],
  day: Date,
) {
  const discounts = await db.groupWiseDiscounts.findMany({
    where: { client_id: clientId, status: 1, from_date: { lte: day }, to_date: { gte: day }, discount: { gt: 0 } },
    select: { group_type: true, group_id: true, discount: true },
  })
  const rates = new Map<string, number>()
  if (!discounts.length) return rates

  const [products, variants] = await Promise.all([
    db.products.findMany({
      where: { client_id: clientId, id: { in: [...new Set(pairs.map(row => row.product_id))] } },
      select: { id: true, category_id: true, sub_category_id: true, brand_id: true },
    }),
    db.productVariants.findMany({
      where: { client_id: clientId, id: { in: [...new Set(pairs.map(row => row.variant_id))] } },
      select: { id: true, product_id: true, colour_id: true, size_id: true },
    }),
  ])
  const productById = new Map(products.map(row => [row.id, row]))
  const variantByPair = new Map(variants.map(row => [pair({ product_id: row.product_id, variant_id: row.id }), row]))
  const groupRates = new Map<string, number>()
  for (const discount of discounts) {
    const key = `${discount.group_type}:${discount.group_id}`
    groupRates.set(key, Math.max(groupRates.get(key) ?? 0, Number(discount.discount)))
  }
  for (const row of pairs) {
    const product = productById.get(row.product_id)
    const variant = variantByPair.get(pair(row))
    if (!product || !variant) continue
    const ids = [product.category_id, product.sub_category_id, product.brand_id, variant.colour_id, variant.size_id]
    const rate = Math.min(100, Math.max(0, ...ids.map((id, index) => id ? groupRates.get(`${index + 1}:${id}`) ?? 0 : 0)))
    if (rate > 0) rates.set(pair(row), rate)
  }
  return rates
}

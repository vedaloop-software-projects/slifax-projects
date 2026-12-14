import { Prisma, type KotTempTran } from '@prisma/client'
import { businessCalendarDay, businessClock } from '../../system/business-time.ts'
import { cents } from '../complimentary.ts'

type Settings = { happy_hours: number; exclusive_gst_billing: number } | null | undefined
export type HappyHourLine = KotTempTran & {
  happyHourSavings?: number
  happyHourDiscount?: number
  happyHourPercentage?: number
}

export async function priceKotHappyHours(
  db: Prisma.TransactionClient,
  clientId: bigint,
  rows: KotTempTran[],
  settings: Settings,
  now = new Date(),
): Promise<HappyHourLine[]> {
  const candidates = rows.filter(row => !row.coupon_id && Number(row.amount) > 0)
  if (settings?.happy_hours !== 1 || !candidates.length) return rows

  const day = businessCalendarDay(now)
  const clock = businessClock(now)
  const activeWindow = {
    client_id: clientId,
    status: 1,
    from_date: { lte: day }, to_date: { gte: day },
    from_time: { lte: clock }, to_time: { gte: clock },
  }
  const [wholeMenu, groupHours] = await Promise.all([
    db.happyHours.findMany({ where: activeWindow, select: { id: true, discount_percentage: true } }),
    db.groupWiseHappyHours.findMany({ where: activeWindow, select: { id: true } }),
  ])
  if (!wholeMenu.length && !groupHours.length) return rows

  const productIds = [...new Set(candidates.map(row => row.product_id))]
  const variantIds = [...new Set(candidates.map(row => row.variant_id))]
  const [exemptions, groups, products, variants] = await Promise.all([
    wholeMenu.length ? db.childHappyHours.findMany({
      where: { client_id: clientId, happy_hour_id: { in: wholeMenu.map(offer => offer.id) },
        product_id: { in: productIds }, variant_id: { in: variantIds } },
      select: { happy_hour_id: true, product_id: true, variant_id: true },
    }) : [],
    groupHours.length ? db.childGroupWiseHappyHours.findMany({
      where: { client_id: clientId, group_wise_happy_hour_id: { in: groupHours.map(offer => offer.id) } },
      select: { group_type: true, group_id: true, discount_percentage: true },
    }) : [],
    groupHours.length ? db.products.findMany({
      where: { client_id: clientId, id: { in: productIds } },
      select: { id: true, category_id: true, sub_category_id: true, brand_id: true },
    }) : [],
    groupHours.length ? db.productVariants.findMany({
      where: { client_id: clientId, id: { in: variantIds }, product_id: { in: productIds } },
      select: { id: true, product_id: true, colour_id: true, size_id: true },
    }) : [],
  ])
  const exempt = new Set(exemptions.map(row => `${row.happy_hour_id}:${row.product_id}:${row.variant_id}`))
  const productById = new Map(products.map(row => [row.id, row]))
  const variantByPair = new Map(variants.map(row => [`${row.product_id}:${row.id}`, row]))
  const groupRates = new Map<string, number>()
  for (const group of groups) {
    const key = `${group.group_type}:${group.group_id}`
    groupRates.set(key, Math.max(groupRates.get(key) ?? 0, Number(group.discount_percentage)))
  }

  return rows.map(row => {
    if (row.coupon_id || Number(row.amount) <= 0) return row
    const product = productById.get(row.product_id)
    const variant = variantByPair.get(`${row.product_id}:${row.variant_id}`)
    const groupIds = [product?.category_id, product?.sub_category_id, product?.brand_id, variant?.colour_id, variant?.size_id]
    const percentage = Math.min(100, Math.max(0,
      ...groupIds.map((id, index) => groupRates.get(`${index + 1}:${id}`) ?? 0),
      ...wholeMenu.filter(offer => !exempt.has(`${offer.id}:${row.product_id}:${row.variant_id}`))
        .map(offer => Number(offer.discount_percentage)),
    ))
    const gross = cents(Number(row.amount))
    const discount = Math.round(gross * percentage / 100)
    if (discount <= 0) return row

    const existing = cents(Number(row.discount_amount))
    if (discount <= existing) return { ...row, happyHourDiscount: discount / 100 }

    const components = row.discount_components
    const item = components && typeof components === 'object' && !Array.isArray(components)
      && typeof components.itemAmount === 'number' ? cents(components.itemAmount) : existing
    const rate = Number(row.gst_percentage)
    return {
      ...row,
      happyHourDiscount: discount / 100,
      happyHourPercentage: percentage,
      happyHourSavings: (discount - item) / 100,
      discount_amount: new Prisma.Decimal(discount / 100),
      discount_percentage: new Prisma.Decimal(discount * 100 / gross),
      gst_amount: new Prisma.Decimal(Math.round((gross - discount) * rate /
        (settings.exclusive_gst_billing === 1 ? 100 : 100 + rate)) / 100),
    }
  })
}

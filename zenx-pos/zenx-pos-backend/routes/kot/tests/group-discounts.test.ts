import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { KotTempTran, Prisma } from '@prisma/client'
import { priceKotAutomaticOffers } from '../../../models/kot/offers/automatic-offers.ts'
import { withBusinessZone } from '../../../models/system/business-time.ts'

test('POS matches each supported group, honors dates and status, and keeps the best discount', async () => {
  const from = new Date('2026-12-07T00:00:00Z')
  const to = new Date('2026-12-08T00:00:00Z')
  const active = { client_id: 7n, status: 1, from_date: from, to_date: to }
  const offers = [
    ...[5, 10, 15, 20, 25].map((discount, index) => ({ ...active, group_type: index + 1, group_id: 9n, discount })),
    { ...active, status: 0, group_type: 1, group_id: 9n, discount: 90 },
    { ...active, client_id: 8n, group_type: 1, group_id: 9n, discount: 90 },
    { ...active, to_date: new Date('2026-12-06T00:00:00Z'), group_type: 1, group_id: 9n, discount: 90 },
  ]
  let groupQueries = 0
  type GroupFilter = { client_id: bigint; status: number; from_date: { lte: Date }; to_date: { gte: Date } }
  const db = {
    purchaseWiseDiscounts: { findMany: async () => [] },
    itemWiseDiscounts: { findMany: async () => [
      { product_id: 2n, variant_id: 12n, purchase_qty: 1, discount_percentage: 12, discount_value: 0 },
      { product_id: 3n, variant_id: 13n, purchase_qty: 1, discount_percentage: 12, discount_value: 0 },
    ] },
    groupWiseDiscounts: { findMany: async ({ where }: { where: GroupFilter }) => {
      groupQueries++
      return offers.filter(row => row.client_id === where.client_id && row.status === where.status &&
        row.from_date <= where.from_date.lte && row.to_date >= where.to_date.gte)
    } },
    products: { findMany: async ({ where }: { where: { client_id: bigint } }) => {
      assert.equal(where.client_id, 7n)
      return [
        { id: 1n, category_id: 9n },
        { id: 2n, sub_category_id: 9n },
        { id: 3n, brand_id: 9n },
        { id: 4n, category_id: 9n },
        { id: 5n, category_id: 9n },
        { id: 6n },
        { id: 7n, sub_category_id: 9n },
        { id: 8n, sub_category_id: 9n },
      ]
    } },
    productVariants: { findMany: async ({ where }: { where: { client_id: bigint } }) => {
      assert.equal(where.client_id, 7n)
      return Array.from({ length: 8 }, (_, i) => ({
        id: BigInt(i + 11), product_id: BigInt(i + 1),
        colour_id: i === 3 ? 9n : null, size_id: i === 4 ? 9n : null,
      }))
    } },
  } as unknown as Prisma.TransactionClient
  const rows = Array.from({ length: 8 }, (_, i) => ({
    id: BigInt(i + 1), product_id: BigInt(i + 1), variant_id: BigInt(i + 11), table_session_id: i < 4 ? 1n : null,
    qty: 1, amount: 100, discount_amount: i === 6 ? 16 : 0, gst_percentage: 5, gst_amount: 5,
    coupon_id: i === 7 ? 1n : null,
  })) as unknown as KotTempTran[]
  const price = (date: string) => withBusinessZone('Asia/Kolkata', () => priceKotAutomaticOffers(
    db, 7n, rows, { happy_hours: 0, exclusive_gst_billing: 1 }, new Date(date),
  ))
  for (const date of ['2026-12-06T18:30:00Z', '2026-12-08T18:29:59Z']) {
    const priced = await price(date)
    assert.deepEqual(priced.map(row => Number(row.discount_amount)), [5, 12, 15, 20, 25, 0, 16, 0])
    assert.deepEqual(priced.map(row => row.groupDiscountSavings), [5, undefined, 15, 20, 25, undefined, undefined, undefined])
    assert.deepEqual(priced[4]?.groupDiscount, { amount: 25, percentage: 25 })
    assert.equal(Number(priced[4]?.gst_amount), 3.75)
  }
  const expired = await price('2026-12-08T18:30:00Z')
  assert.ok(expired.every(row => row.groupDiscountSavings === undefined))
  assert.equal(Number(expired[2]?.discount_amount), 12)
  assert.equal(groupQueries, 3)
})

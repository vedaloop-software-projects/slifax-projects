import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { KotTempTran, Prisma } from '@prisma/client'
import { priceKotHappyHours } from '../../../models/kot/offers/happy-hours.ts'
import { withBusinessZone } from '../../../models/system/business-time.ts'

const date = (value: string) => new Date(`${value}T00:00:00Z`)
const time = (value: string) => new Date(`1970-01-01T${value}Z`)
const window = {
  client_id: 7n, status: 1, from_date: date('2026-12-07'), to_date: date('2026-12-09'),
  from_time: time('16:00:00'), to_time: time('18:00:00'),
}
type Window = typeof window
type WindowFilter = {
  client_id: bigint; status: number;
  from_date: { lte: Date }; to_date: { gte: Date };
  from_time: { lte: Date }; to_time: { gte: Date };
}
const active = (offer: Window, where: WindowFilter) =>
  offer.client_id === where.client_id && offer.status === where.status &&
  offer.from_date <= where.from_date.lte && offer.to_date >= where.to_date.gte &&
  offer.from_time <= where.from_time.lte && offer.to_time >= where.to_time.gte

const orderLine = (id: number, fields = {}) => ({
  id: BigInt(id), product_id: BigInt(id), variant_id: BigInt(id + 10), amount: 100,
  discount_amount: 0, gst_percentage: 10, gst_amount: 10, ...fields,
}) as unknown as KotTempTran

test('POS Happy Hours honors the switch, tenant, business date and exact time boundaries', async () => {
  let queries = 0
  const offers = [
    { ...window, id: 1n, discount_percentage: 10 },
    { ...window, id: 2n, discount_percentage: 90, status: 0 },
    { ...window, id: 3n, discount_percentage: 90, client_id: 8n },
  ]
  const db = {
    happyHours: { findMany: async ({ where }: { where: WindowFilter }) => {
      queries++
      return offers.filter(offer => active(offer, where))
    } },
    groupWiseHappyHours: { findMany: async () => [] },
    childHappyHours: { findMany: async () => [] },
  } as unknown as Prisma.TransactionClient
  const row = orderLine(1)
  const price = (now: string, enabled = 1) => withBusinessZone('Asia/Kolkata', () =>
    priceKotHappyHours(db, 7n, [row], { happy_hours: enabled, exclusive_gst_billing: 1 }, new Date(now)))
  assert.deepEqual(await price('2026-12-07T11:00:00Z', 0), [row])
  assert.equal(queries, 0)
  for (const now of ['2026-12-06T11:00:00Z', '2026-12-07T10:29:59Z', '2026-12-07T12:30:01Z', '2026-12-10T11:00:00Z']) {
    assert.deepEqual(await price(now), [row], now)
  }
  for (const now of ['2026-12-07T10:30:00Z', '2026-12-08T11:00:00Z', '2026-12-09T12:30:00Z']) {
    const [priced] = await price(now)
    assert.equal(Number(priced?.discount_amount), 10, now)
    assert.equal(Number(priced?.gst_amount), 9, now)
    assert.equal(priced?.happyHourSavings, 10, now)
  }
})

test('POS Happy Hours matches exact exempt variants, picks the best group, and preserves higher discounts', async () => {
  const db = {
    happyHours: { findMany: async () => [{ id: 1n, discount_percentage: 10 }] },
    groupWiseHappyHours: { findMany: async ({ where }: { where: WindowFilter }) =>
      [{ ...window, id: 2n }, { ...window, id: 3n, status: 0 }, { ...window, id: 4n, client_id: 8n }]
        .filter(row => active(row, where)) },
    childHappyHours: { findMany: async () => [
      { happy_hour_id: 1n, product_id: 1n, variant_id: 11n },
      { happy_hour_id: 1n, product_id: 2n, variant_id: 99n },
      { happy_hour_id: 1n, product_id: 3n, variant_id: 13n },
    ] },
    childGroupWiseHappyHours: { findMany: async ({ where }: { where: { group_wise_happy_hour_id: { in: bigint[] } } }) => {
      assert.deepEqual(where.group_wise_happy_hour_id.in, [2n])
      return [
        { group_type: 1, group_id: 9n, discount_percentage: 12 },
        { group_type: 2, group_id: 9n, discount_percentage: 20 },
        { group_type: 3, group_id: 8n, discount_percentage: 15 },
        { group_type: 4, group_id: 4n, discount_percentage: 17 },
        { group_type: 5, group_id: 5n, discount_percentage: 19 },
      ]
    } },
    products: { findMany: async () => [
      { id: 1n, category_id: 9n, sub_category_id: 9n, brand_id: 8n },
      { id: 4n, brand_id: 8n },
    ] },
    productVariants: { findMany: async () => [
      { id: 16n, product_id: 6n, colour_id: 4n },
      { id: 17n, product_id: 7n, size_id: 5n },
    ] },
  } as unknown as Prisma.TransactionClient
  const source = [
    orderLine(1, { discount_amount: 4, discount_components: { itemAmount: 4 } }),
    orderLine(2), orderLine(3),
    orderLine(4, { discount_amount: 18, gst_amount: 7.45 }),
    orderLine(5, { discount_amount: 3, coupon_id: 99n }),
    orderLine(6), orderLine(7),
  ]
  const rows = await withBusinessZone('Asia/Kolkata', () => priceKotHappyHours(
    db, 7n, source, { happy_hours: 1, exclusive_gst_billing: 0 }, new Date('2026-12-07T11:00:00Z'),
  ))
  assert.deepEqual(rows.map(row => Number(row.discount_amount)), [20, 10, 0, 18, 3, 17, 19])
  assert.deepEqual(rows.map(row => row.happyHourSavings), [16, 10, undefined, undefined, undefined, 17, 19])
  assert.deepEqual(rows.map(row => row.happyHourPercentage), [20, 10, undefined, undefined, undefined, 17, 19])
  assert.equal(Number(rows[0]?.gst_amount), 7.27)
  assert.equal(rows[3]?.happyHourDiscount, 15)
  assert.deepEqual(source.map(row => Number(row.discount_amount)), [4, 0, 0, 18, 3, 0, 0])
})

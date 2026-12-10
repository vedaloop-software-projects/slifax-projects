import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { KotTempTran, Prisma } from '@prisma/client'
import { priceKotAutomaticOffers } from '../../../models/kot/offers/automatic-offers.ts'
import { withBusinessZone } from '../../../models/system/business-time.ts'

test('POS product offers use active exact pairs and allocate a flat offer once across KOT rounds', async () => {
  const date = new Date('2026-12-07T00:00:00Z')
  const db = {
    groupWiseDiscounts: { findMany: async () => [] },
    purchaseWiseDiscounts: { findMany: async () => [] },
    itemWiseDiscounts: { findMany: async ({ where }: { where: Prisma.ItemWiseDiscountsWhereInput }) => {
      assert.equal(where.client_id, 7n)
      assert.equal(where.status, 1)
      assert.deepEqual(where.from_date, { lte: date })
      assert.deepEqual(where.to_date, { gte: date })
      assert.deepEqual(where.AND, [
        { OR: [
          { product_id: 10n, variant_id: 11n },
          { product_id: 10n, variant_id: 12n },
          { product_id: 20n, variant_id: 21n },
        ] },
        { OR: [{ discount_percentage: { gt: 0 } }, { discount_value: { gt: 0 } }, { free_qty: { gt: 0 } }] },
      ])
      return [
        { product_id: 10n, variant_id: 11n, purchase_qty: 2, discount_value: 25, discount_percentage: 0 },
        { product_id: 20n, variant_id: 21n, purchase_qty: 1, discount_value: 0, discount_percentage: 15 },
      ]
    } },
  } as unknown as Prisma.TransactionClient
  const line = { qty: 1, amount: 100, discount_amount: 0, gst_percentage: 5, gst_amount: 5 }
  const rows = [
    { ...line, id: 1n, table_session_id: 1n, product_id: 10n, variant_id: 11n },
    { ...line, id: 2n, table_session_id: 1n, product_id: 10n, variant_id: 11n },
    { ...line, id: 3n, table_session_id: 2n, product_id: 10n, variant_id: 11n },
    { ...line, id: 4n, table_session_id: 1n, product_id: 10n, variant_id: 12n },
    { ...line, id: 5n, table_session_id: null, product_id: 20n, variant_id: 21n },
    { ...line, id: 6n, table_session_id: null, product_id: 20n, variant_id: 21n, discount_amount: 20, gst_amount: 4 },
    { ...line, id: 7n, table_session_id: null, product_id: 20n, variant_id: 21n, coupon_id: 7n },
  ] as unknown as KotTempTran[]
  const priced = await withBusinessZone('Asia/Kolkata', () => priceKotAutomaticOffers(
    db, 7n, rows, { happy_hours: 0, exclusive_gst_billing: 1 }, new Date('2026-12-06T21:00:00Z'),
  ))
  assert.deepEqual(priced.map(row => Number(row.discount_amount)), [12.5, 12.5, 0, 0, 15, 20, 0])
  assert.deepEqual(priced.map(row => row.productOfferSavings), [12.5, 12.5, undefined, undefined, 15, undefined, undefined])
  assert.deepEqual(priced[4]?.productOffer, { amount: 15, percentage: 15 })
  assert.equal(Number(priced[4]?.gst_amount), 4.25)
  assert.equal(Number(rows[0]?.discount_amount), 0)
})

test('qualifying purchases apply percentage and flat rewards to the eligible units of another variant', async () => {
  const offer = {
    product_id: 10n, variant_id: 11n, purchase_qty: 2, discount_percentage: 10, discount_value: 0,
    free_product_id: 20n, free_variant_id: 21n, free_qty: 1,
  }
  const db = {
    itemWiseDiscounts: { findMany: async () => [offer] },
    groupWiseDiscounts: { findMany: async () => [] },
    purchaseWiseDiscounts: { findMany: async () => [] },
  } as unknown as Prisma.TransactionClient
  const line = { discount_amount: 0, gst_percentage: 10, table_session_id: 1n }
  const burger = { ...line, id: 1n, product_id: 10n, variant_id: 11n, qty: 2, amount: 200 }
  const biryani = { ...line, id: 2n, product_id: 20n, variant_id: 21n, qty: 2, amount: 300 }
  const wrongVariant = { ...biryani, id: 3n, variant_id: 22n }
  const otherTable = { ...biryani, id: 4n, table_session_id: 2n }
  const price = (...rows: typeof burger[]) => priceKotAutomaticOffers(db, 7n, rows as unknown as KotTempTran[],
    { happy_hours: 0, exclusive_gst_billing: 1 })
  assert.deepEqual((await price(burger, biryani, wrongVariant, otherTable)).map(row => Number(row.discount_amount)),
    [0, 15, 0, 0])
  const [, reward] = await price(burger, biryani)
  assert.deepEqual(reward?.productOffer, { amount: 15, percentage: 10, rewardQty: 1 })
  assert.equal(Number(reward?.gst_amount), 28.5)
  assert.equal((await price(burger))[0]?.productOfferGift, undefined)
  assert.equal((await price({ ...burger, qty: 1 }, biryani))[1]?.productOffer, undefined)
  assert.equal(Number((await price({ ...burger, qty: 4 }, biryani))[1]?.discount_amount), 30)

  offer.discount_percentage = 0
  offer.discount_value = 25
  assert.deepEqual((await price(burger, biryani))[1]?.productOffer, { amount: 25, percentage: null, rewardQty: 1 })

  offer.free_product_id = 10n
  offer.free_variant_id = 11n
  assert.equal((await price(burger))[0]?.productOffer, undefined)
  assert.deepEqual((await price({ ...burger, qty: 3, amount: 300 }))[0]?.productOffer,
    { amount: 25, percentage: null, rewardQty: 1 })
})

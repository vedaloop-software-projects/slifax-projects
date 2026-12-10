import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { KotTempTran, Prisma } from '@prisma/client'
import { priceKotAutomaticOffers } from '../../../models/kot/offers/automatic-offers.ts'
import { withBusinessZone } from '../../../models/system/business-time.ts'

test('POS selects the highest eligible purchase tier per variant and table, and can stack an automatic discount', async () => {
  const day = new Date('2026-12-07T00:00:00Z')
  const date = new Date('2026-12-06T19:00:00Z')
  let active = true
  let offerRate = 0
  const db = {
    purchaseWiseDiscounts: { findMany: async ({ where }: { where: Prisma.PurchaseWiseDiscountsWhereInput }) => {
      assert.equal(where.client_id, 7n)
      assert.equal(where.status, 1)
      assert.deepEqual(where.from_date, { lte: day })
      assert.deepEqual(where.to_date, { gte: day })
      return active ? [{ id: 5n, product_id: 10n, variant_id: 11n }] : []
    } },
    childPurchaseWiseDiscounts: { findMany: async ({ where }: { where: Prisma.ChildPurchaseWiseDiscountsWhereInput }) => {
      assert.deepEqual(where.purchase_wise_discount_id, { in: [5n] })
      return [
        { purchase_wise_discount_id: 5n, purchase_qty: 3, sale_price: 266.67 },
        { purchase_wise_discount_id: 5n, purchase_qty: 2, sale_price: 250 },
      ]
    } },
    groupWiseDiscounts: { findMany: async () => [] },
    itemWiseDiscounts: { findMany: async () => offerRate > 0 ? [{
      product_id: 10n, variant_id: 11n, purchase_qty: 1, discount_percentage: offerRate, discount_value: 0,
    }] : [] },
  } as unknown as Prisma.TransactionClient
  const line = { price: 290, qty: 1, amount: 290, gst_percentage: 5, gst_amount: 14.5, discount_amount: 0,
    product_id: 10n, variant_id: 11n, table_session_id: 1n, id: 1n }
  const price = (rows: typeof line[], stack = 0) => withBusinessZone('Asia/Kolkata', () => priceKotAutomaticOffers(
    db, 7n, rows as unknown as KotTempTran[],
    { happy_hours: 0, exclusive_gst_billing: 1, discount_on_discounted_items: stack }, date,
  ))
  assert.equal(Number((await price([line]))[0]?.price), 290)
  const [two] = await price([{ ...line, qty: 2, amount: 580 }])
  assert.equal(Number(two?.amount), 500)
  assert.equal(Number(two?.gst_amount), 25)
  assert.deepEqual(two?.purchaseScheme, { minimumQty: 2, unitPrice: 250, savings: 80 })
  const [three] = await price([{ ...line, qty: 3, amount: 870 }])
  assert.equal(Number(three?.amount), 800.01)
  assert.equal(three?.purchaseScheme?.minimumQty, 3)
  const split = await price([line, { ...line, id: 2n }, { ...line, id: 3n, table_session_id: 2n },
    { ...line, id: 4n, variant_id: 12n }])
  assert.deepEqual(split.map(row => Number(row.price)), [250, 250, 290, 290])

  offerRate = 10
  const [best] = await price([{ ...line, qty: 2, amount: 580 }])
  assert.equal(Number(best?.amount), 500)
  assert.equal(Number(best?.discount_amount), 0)
  const [stacked] = await price([{ ...line, qty: 2, amount: 580 }], 1)
  assert.equal(Number(stacked?.amount), 500)
  assert.equal(Number(stacked?.discount_amount), 50)
  assert.equal(Number(stacked?.gst_amount), 22.5)
  assert.equal(stacked?.purchaseScheme?.unitPrice, 250)
  offerRate = 20
  const [otherWins] = await price([{ ...line, qty: 2, amount: 580 }])
  assert.equal(Number(otherWins?.amount), 580)
  assert.equal(Number(otherWins?.discount_amount), 116)
  active = false
  assert.equal((await price([{ ...line, qty: 2, amount: 580 }], 1))[0]?.purchaseScheme, undefined)
})

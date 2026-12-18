import test from 'node:test'
import assert from 'node:assert/strict'
import { activeAddOns, comboSelection, resolveLine, selectionKey, stockRows } from '../../../models/kot/combos.ts'
import { printLines } from '../../../models/kot/receipts/printing.ts'

const product = { product_full_name: 'Pizza', add_ons: [
  { name: 'Corn', price: 10.20, priority: 2 },
  { name: 'Cheese', price: 20.10, priority: 1 },
  { name: 'Inactive', price: 99, status: 0 },
] }
const options = activeAddOns(product.add_ons)
const selection = comboSelection.parse({ id: 0, picks: options.map(a => ({ groupId: 1, variantId: a.id })) })

test('optional extras retain the parent stock and kitchen route with the original note', async () => {
  assert.deepEqual(options.map(a => a.name), ['Cheese', 'Corn'])
  const saved = resolveLine(undefined, selection, 2, product, 100)!
  assert.equal(saved.price, 130.30)
  assert.equal(resolveLine(undefined, undefined, 1, product, 100), null)
  assert.equal(selectionKey(selection), selectionKey({ ...selection, picks: [...selection.picks].reverse() }))
  const row = { product_id: 1n, variant_id: 2n, qty: 2, combo_snapshot: saved, remarks: 'Hot', price: saved.price }
  assert.deepEqual(stockRows([row]), [{ product_id: 1n, variant_id: 2n, qty: 2, component: false }])
  const db = { products: { findMany: async () => [{ ...product, id: 1n, category_id: 5n }] },
    productVariants: { findMany: async () => [] } }
  const [ticket] = await printLines(db as unknown as Parameters<typeof printLines>[0], 1n, [row])
  assert.equal(ticket.remarks, '+ Cheese, + Corn\nHot')
  assert.equal(ticket.categoryId, 5)
  assert.equal(ticket.combo, undefined)
})

test('reject duplicate, stale or disabled add-on choices', () => {
  const resolve = (items: unknown[]) => resolveLine(undefined, selection, 1, { ...product, add_ons: items }, 100)
  assert.throws(() => resolve(product.add_ons.map(a => ({ ...a, status: 0 }))))
  assert.throws(() => resolve(product.add_ons.map(a => ({ ...a, price: 0 }))))
  assert.throws(() => resolveLine(undefined, { id: 0, picks: Array(2).fill(selection.picks[0]) }, 1, product, 100))
})

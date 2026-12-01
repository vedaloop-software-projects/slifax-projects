import { compare } from 'bcryptjs'
import type { Prisma } from '@prisma/client'
import { businessCalendarDay } from '../system/business-time.ts'

export const complimentaryPinKey = (clientId: bigint) => `complimentary_pin:${clientId}`
export const cents = (value: number) => Math.round(value * 100)

type CartLine = {
  product_id: bigint
  variant_id: bigint
  amount: unknown
  discount_amount: unknown
  gst_amount: unknown
  qty: unknown
}
type OfferItem = {
  variantId: number; maxQuantity: number; lineTotal: number; qty: number;
  addedItem?: { productId: number; name: string; portion: string | null }
}
type Offer = { id: number; name: string; reason: string; type: string; amount: number | null; requiresPin: boolean; items: OfferItem[] }
export type ComplimentarySelection = { ruleId: number; variantId?: number; quantity?: number; pin?: string }

export async function complimentaryOffers(
  db: Prisma.TransactionClient, clientId: bigint, rows: CartLine[],
  billType: number, gross: number, exclusiveTax: boolean,
) {
  const today = businessCalendarDay()
  const rules = await db.complimentaryRules.findMany({
    where: {
      client_id: clientId, status: 1,
      order_type: { in: ['all', billType === 2 ? 'takeaway' : 'dine-in'] },
      AND: [
        { OR: [{ valid_from: null }, { valid_from: { lte: today } }] },
        { OR: [{ valid_to: null }, { valid_to: { gte: today } }] },
      ],
    },
    orderBy: { id: 'asc' },
  })
  if (!rules.length) return []
  const configuredProducts = rules.flatMap(rule => rule.rule_type === 'item' && rule.product_id ? [rule.product_id] : [])
  const productIds = [...new Set([...rows.map(row => row.product_id), ...configuredProducts])]
  const [products, combos] = rules.some(rule => rule.rule_type === 'item') ? await Promise.all([
    db.products.findMany({
      where: { client_id: clientId, id: { in: productIds }, status: 1, trash: 0 },
      select: { id: true, category_id: true, product_full_name: true },
    }),
    db.productControls.findMany({
      where: { client_id: clientId, product_id: { in: productIds }, is_combo: 1 },
      select: { product_id: true },
    }),
  ]) : [[], []]
  const categories = new Map(products.map(product => [product.id, product.category_id]))
  const names = new Map(products.map(product => [product.id, product.product_full_name]))
  const comboIds = new Set(combos.map(row => row.product_id))
  const missingProducts = [...new Set(configuredProducts)].filter(id =>
    categories.has(id) && !comboIds.has(id) && !rows.some(row => row.product_id === id))
  const variants = missingProducts.length ? await db.productVariants.findMany({
    where: { client_id: clientId, product_id: { in: missingProducts }, status: 1, trash: 0 },
    orderBy: [{ priority: 'asc' }, { id: 'asc' }],
    select: { id: true, product_id: true, pack_size: true },
  }) : []
  return rules.flatMap<Offer>(rule => {
    const details = { id: Number(rule.id), name: rule.name, reason: rule.reason, type: rule.rule_type }
    if (rule.rule_type === 'bill') {
      if (gross <= 0 || (rule.max_bill_value !== null && gross > cents(Number(rule.max_bill_value)))) return []
      return [{ ...details, amount: gross / 100, requiresPin: false, items: [] }]
    }
    if (rule.rule_type !== 'item') return []
    const items = rows.flatMap<OfferItem>(row => {
      if (!categories.has(row.product_id) || comboIds.has(row.product_id)) return []
      if (rule.product_id ? row.product_id !== rule.product_id : categories.get(row.product_id) !== rule.category_id) return []
      const qty = Number(row.qty)
      const maxQuantity = Math.min(Math.floor(qty), rule.max_quantity ?? 0)
      const lineTotal = cents(Number(row.amount) - Number(row.discount_amount) + (exclusiveTax ? Number(row.gst_amount) : 0))
      if (maxQuantity < 1 || lineTotal <= 0) return []
      return [{ variantId: Number(row.variant_id), maxQuantity, lineTotal, qty }]
    })
    for (const variant of variants) {
      if (variant.product_id !== rule.product_id || !rule.max_quantity) continue
      items.push({
        variantId: Number(variant.id), maxQuantity: rule.max_quantity, lineTotal: 0, qty: 1,
        addedItem: { productId: Number(variant.product_id), name: names.get(variant.product_id) ?? 'Complimentary item', portion: variant.pack_size },
      })
    }
    return items.length ? [{ ...details, amount: null, requiresPin: true, items }] : []
  })
}

export async function applyComplimentary(
  db: Prisma.TransactionClient, clientId: bigint, offers: Offer[], selection: ComplimentarySelection,
) {
  const offer = offers.find(rule => rule.id === selection.ruleId)
  if (!offer) throw new Error('Bill changed or this complimentary rule is no longer applicable.')
  if (offer.amount !== null) return { ...offer, amount: offer.amount, addedItem: null }
  const item = offer.items.find(row => row.variantId === selection.variantId)
  const quantity = selection.quantity ?? 0
  if (!item || quantity < 1 || quantity > item.maxQuantity) throw new Error('Invalid complimentary item or quantity.')
  if (!selection.pin) throw new Error('Invalid complimentary PIN.')
  await verifyComplimentaryPin(db, clientId, selection.pin)
  return {
    ...offer,
    amount: Math.round(item.lineTotal * quantity / item.qty) / 100,
    addedItem: item.addedItem ? { ...item.addedItem, variantId: item.variantId, quantity } : null,
  }
}

const pinAttempts = new Map<bigint, { remaining: number; until: number }>()

export async function verifyComplimentaryPin(db: Prisma.TransactionClient, clientId: bigint, pin: string) {
  const now = Date.now()
  for (const [id, attempt] of pinAttempts) if (attempt.until <= now) pinAttempts.delete(id)
  const attempt = pinAttempts.get(clientId) ?? { remaining: 5, until: now + 60_000 }
  if (!attempt.remaining) throw new Error('Invalid complimentary PIN. Try again in one minute.')
  attempt.remaining--
  pinAttempts.set(clientId, attempt)
  const setting = await db.platformSettings.findUnique({ where: { setting_key: complimentaryPinKey(clientId) } })
  if (!setting) throw new Error('No complimentary PIN is configured in Business Settings.')
  if (!await compare(pin, setting.setting_value)) throw new Error('Invalid complimentary PIN.')
  pinAttempts.delete(clientId)
}

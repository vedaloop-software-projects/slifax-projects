import { createHash } from 'node:crypto'
import { Prisma } from '@prisma/client'
import { z } from 'zod'
import { ApiError } from '../../routes/auth/service.ts'

type Db = Prisma.TransactionClient
const id = z.number().int().positive().safe()
export const comboSelection = z.object({
  // Zero identifies optional product add-ons. Catalog combo IDs are positive.
  id: z.union([id, z.literal(0)]),
  picks: z.array(z.object({ groupId: id, variantId: id })).max(2000),
})
export type Selection = z.infer<typeof comboSelection>
type Part = {
  productId: number; variantId: number; categoryId: number; name: string
  packSize: string; quantity: number; extraPrice: number
}
type Definition = {
  id: number; name: string; basePrice: number; fixed: Part[]
  groups: { id: number; name: string; min: number; max: number; options: Part[] }[]
}
type Snapshot = { addOns?: ReturnType<typeof activeAddOns>; selection: Selection; name: string; basePrice: number; price: number; parts: Part[] }
export const snapshot = (value: unknown) => value as Snapshot | null
export function comboData(value: unknown) {
  return value ? { combo_snapshot: value as Prisma.InputJsonValue } : {}
}
export function selectionKey(selection?: Selection) {
  return selection ? [selection.id, ...selection.picks.map(p => p.groupId + '-' + p.variantId).sort()].join(':') : ''
}
function invalid(message: string): never { throw new ApiError(422, message) }

// Missing entry = regular product. Null = combo product without a sellable definition.
export async function menuCombos(db: Db, client: bigint, variants: { id: bigint; product_id: bigint; sale_price: unknown }[]) {
  const result = new Map<bigint, Definition | null>()
  if (!variants.length) return result
  const controls = await db.productControls.findMany({
    where: { client_id: client, product_id: { in: variants.map(v => v.product_id) }, is_combo: 1 },
    select: { product_id: true, is_combo: true },
  })
  const parents = new Set(controls.filter(r => r.is_combo === 1).map(r => r.product_id))
  for (const v of variants) if (parents.has(v.product_id)) result.set(v.id, null)
  if (!result.size) return result
  const combos = await db.combos.findMany({ where: {
    client_id: client, parent_variant_id: { in: [...result.keys()] }, live: 1, status: 1,
  } })
  if (!combos.length) return result
  const where = { combo_id: { in: combos.map(c => c.id) } }
  const fixed = await db.comboFixedItems.findMany({ where, orderBy: { id: 'asc' } })
  const groups = await db.comboGroups.findMany({ where, orderBy: { id: 'asc' } })
  const options = await db.comboGroupOptions.findMany({
    where: { group_id: { in: groups.map(g => g.id) } }, orderBy: { id: 'asc' },
  })
  const active = { client_id: client, status: 1, trash: 0 }
  const children = await db.productVariants.findMany({
    where: { ...active, id: { in: [...fixed, ...options].map(o => o.variant_id) } },
    select: { id: true, product_id: true, pack_size: true },
  })
  const products = await db.products.findMany({
    where: { ...active, id: { in: [...children, ...variants].map(v => v.product_id) } },
    select: { id: true, category_id: true, product_full_name: true },
  })
  const regular = await db.productControls.findMany({
    where: { client_id: client, product_id: { in: children.map(v => v.product_id) }, is_combo: 0 },
    select: { product_id: true },
  })
  const allowed = new Set(regular.map(r => r.product_id))
  const productsById = new Map(products.map(p => [p.id, p]))
  const parts = new Map<bigint, Part>()
  for (const v of children) {
    const p = productsById.get(v.product_id)
    if (p && allowed.has(p.id)) parts.set(v.id, {
      productId: Number(p.id), categoryId: Number(p.category_id), variantId: Number(v.id),
      name: p.product_full_name, packSize: v.pack_size ?? '', quantity: 1, extraPrice: 0,
    })
  }
  for (const combo of combos) {
    const v = variants.find(row => row.id === combo.parent_variant_id)
    const p = v && productsById.get(v.product_id)
    if (!v || !p || !(Number(v.sale_price) > 0)) continue
    const items = fixed.filter(i => i.combo_id === combo.id)
    const choices = groups.filter(g => g.combo_id === combo.id).map(g => ({
      id: Number(g.id), name: g.name, min: g.min_selection, max: g.max_selection,
      options: options.filter(o => o.group_id === g.id && parts.has(o.variant_id))
        .map(o => ({ ...parts.get(o.variant_id)!, extraPrice: Number(o.extra_price) })),
    }))
    if (combo.combo_type === 'fixed' ? !items.length || items.some(i => !parts.has(i.variant_id))
      : !choices.length || choices.some(g => g.options.length < g.min)) continue
    result.set(v.id, { id: Number(combo.id), name: p.product_full_name,
      basePrice: Number(Number(v.sale_price).toFixed(2)), groups: choices,
      fixed: items.map(i => ({ ...parts.get(i.variant_id)!, quantity: i.quantity })),
    })
  }
  return result
}

export function resolveCombo(def: Definition | null | undefined, input: Selection | undefined, qty: number): Snapshot | null {
  if (def === undefined && !input) return null
  if (!def || !input || def.id !== input.id) return invalid('Combo has changed. Refresh the menu.')
  if (!Number.isInteger(qty) || qty < 1) return invalid('Choose a whole number of combos.')
  const parts = [...def.fixed]
  const picks: Selection['picks'] = []
  for (const group of def.groups) {
    const chosen = group.options.filter(o => input.picks.some(p => p.groupId === group.id && p.variantId === o.variantId))
    if (chosen.length < group.min || chosen.length > group.max) return invalid('Check selections for ' + group.name)
    for (const option of chosen) {
      parts.push(option)
      picks.push({ groupId: group.id, variantId: option.variantId })
    }
  }
  if (picks.length !== input.picks.length) return invalid('Invalid or duplicate combo options.')
  const price = parts.reduce((c, p) => c + Math.round(p.extraPrice * 100), Math.round(def.basePrice * 100)) / 100
  return { selection: { id: def.id, picks }, price, basePrice: def.basePrice, name: def.name, parts }
}

// Products store JSON without persistent option IDs. Bind a pick to the
// catalog entry and price so a stale menu cannot silently change an order.
export function activeAddOns(value: unknown) {
  if (!Array.isArray(value)) return []
  return value.flatMap((a, index) => {
    const name = typeof a?.name === 'string' ? a.name.trim() : ''
    const price = Number(a?.price ?? 0)
    if (!name || Number(a.status ?? 1) !== 1 || !Number.isFinite(price) || price < 0) return []
    const key = createHash('sha256').update(JSON.stringify([index, name, price])).digest().readUIntBE(0, 6) + 1
    return [{ id: key, name, price, priority: Number(a.priority ?? index + 1) }]
  }).sort((a, b) => a.priority - b.priority)
}

export function resolveLine(def: Definition | null | undefined, input: Selection | undefined,
  qty: number, product: { add_ons?: unknown; product_full_name: string } | undefined, base: unknown): Snapshot | null {
  if (input?.id !== 0 || def !== undefined) return resolveCombo(def, input, qty)
  const addOns = activeAddOns(product?.add_ons).filter(a =>
    input.picks.some(p => p.groupId === 1 && p.variantId === a.id))
  if (!product || !addOns.length || addOns.length !== input.picks.length)
    return invalid('Add-ons have changed. Refresh the menu and choose again.')
  const basePrice = Number(base)
  const price = addOns.reduce((sum, a) => sum + Math.round(a.price * 100), Math.round(basePrice * 100)) / 100
  return { selection: input, name: product.product_full_name, basePrice, price, addOns, parts: [] }
}

export function stockRows(rows: { product_id: bigint; variant_id: bigint; qty: unknown; combo_snapshot?: unknown }[]) {
  return rows.flatMap(row => {
    const combo = snapshot(row.combo_snapshot)
    return combo && !combo.addOns ? combo.parts.map(part => ({
      product_id: BigInt(part.productId), variant_id: BigInt(part.variantId),
      qty: part.quantity * Number(row.qty), component: true,
    })) : [{ product_id: row.product_id, variant_id: row.variant_id, qty: Number(row.qty), component: false }]
  })
}

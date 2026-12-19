import { Prisma, type PrismaClient } from '@prisma/client'
import type { IntegrationEnvironment } from '../integrations/contracts.ts'
import { PROVIDER, variantsOf, type BillCursor, type MasterKind, type ProductPayload, type RetailZenxSettings } from './sync.ts'

// RetailZenx sync on ZenxPOS's own tables only: catalogue upserts by their code columns,
// bills read from bill_* and prev_* (day close copies bills there with the same timestamps).

type Tx = Prisma.TransactionClient
export type ItemResult = { code: string; status: 'created' | 'updated' | 'unchanged' | 'error'; message?: string }
export type ProductResult = { skuCode: string; status: 'created' | 'updated' | 'error'; message?: string; productId?: bigint; variants?: Array<{ pluCode: string; variantId: bigint }> }
export type StoreLink = {
  clientId: bigint; businessName: string; businessType: string; timeZone: string | null; storeActive: boolean
  integration: { status: string; environment: IntegrationEnvironment; encryptedCredentials: string; publicConfig: Record<string, unknown>; createdAt: Date | null } | null
}
export type BillRow = {
  table: 'bill' | 'prev'; billNum: number; billDate: Date; updatedAt: Date; userId: bigint | null; smCode: string | null; customerMobile: string | null
  totalAmount: number; subTotal: number; netAmount: number; discountPercent: number; discountValue: number; otherCharges: number; roundOff: number; gstAmount: number; exclusiveNet: number
  billMode: number; refundAgainst: string | null; narration: string | null
  lines: Array<{ lineNum: number; skuCode: string; pluCode: string | null; categoryCode: string | null; taxCode: string | null; qty: number; salePrice: number; priceOverride: number; discountPercent: number; discountValue: number; voidFlag: number; billMode: number; gstPercent: number; gstAmount: number; costPrice: number; smCode: string | null }>
  payments: Array<{ mode: string; amount: number; tenderedChange: number }>
}

const objectOf = (value: Prisma.JsonValue | null | undefined): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const num = (value: Prisma.Decimal | number | null | undefined) => value === null || value === undefined ? 0 : Number(value)
const key = (value: string | null | undefined) => (value ?? '').trim().toLowerCase()

// Each master kind: its table, code and name columns, and any extra columns.
const MASTER_TABLES = {
  categories: { table: 'categories', code: 'category_code', name: 'category_name' },
  'sub-categories': { table: 'subCategories', code: 'sub_category_code', name: 'sub_category_name' },
  brands: { table: 'brands', code: 'brand_code', name: 'brand_name' },
  taxes: { table: 'taxes', code: 'tax_code', name: 'tax_name' },
  units: { table: 'unitTypes', code: 'unit_type_code', name: 'unit_type_name' },
  sizes: { table: 'sizes', code: 'size_code', name: 'size_name' },
  colours: { table: 'colours', code: 'colour_code', name: 'colour_name' },
  suppliers: { table: 'suppliers', code: 'supplier_code', name: 'supplier_name' },
} as const

type Delegate = { findMany(args: unknown): Promise<Array<Record<string, unknown>>>; create(args: unknown): Promise<Record<string, unknown>>; update(args: unknown): Promise<Record<string, unknown>> }
const delegate = (t: Tx, table: string) => (t as unknown as Record<string, Delegate>)[table]!

export class PrismaRetailZenxStore {
  private readonly prisma: PrismaClient
  constructor(prisma: PrismaClient) { this.prisma = prisma }

  private async providerId() {
    const provider = await this.prisma.integrationProviders.findUnique({ where: { code: PROVIDER }, select: { id: true } })
    if (!provider) throw new Error('The retailzenx integration provider row is missing; apply the migrations.')
    return provider.id
  }

  // The store and its RetailZenx row (any status).
  async link(clientId: bigint): Promise<StoreLink | null> {
    const store = await this.prisma.users.findFirst({ where: { id: clientId, trash: 0 }, select: { id: true, business_name: true, business_type_id: true, time_zone: true, status: true } })
    if (!store) return null
    const [type, providerId] = await Promise.all([
      this.prisma.businessTypes.findFirst({ where: { id: store.business_type_id }, select: { business_type: true, display_name: true } }),
      this.providerId(),
    ])
    const row = await this.prisma.tenantIntegrations.findFirst({ where: { client_id: clientId, provider_id: providerId } })
    return {
      clientId, businessName: store.business_name, businessType: type?.display_name || type?.business_type || '', timeZone: store.time_zone, storeActive: store.status === 1,
      integration: row ? { status: row.status, environment: row.environment as IntegrationEnvironment, encryptedCredentials: row.encrypted_credentials, publicConfig: objectOf(row.public_config), createdAt: row.created_at } : null,
    }
  }

  // Creates or updates the store's RetailZenx row; null fields are left as they are.
  async saveLink(clientId: bigint, adminId: bigint, input: { environment?: IntegrationEnvironment; encryptedCredentials?: string; publicConfig?: Record<string, unknown>; status?: string }, now: Date) {
    const providerId = await this.providerId()
    const existing = await this.prisma.tenantIntegrations.findFirst({ where: { client_id: clientId, provider_id: providerId } })
    const publicConfig = { ...objectOf(existing?.public_config), ...(input.publicConfig ?? {}) } as Prisma.InputJsonValue
    if (existing) {
      await this.prisma.tenantIntegrations.update({ where: { id: existing.id }, data: {
        ...(input.environment ? { environment: input.environment } : {}), ...(input.encryptedCredentials !== undefined ? { encrypted_credentials: input.encryptedCredentials } : {}),
        ...(input.status ? { status: input.status } : {}), public_config: publicConfig, configured_by: adminId, updated_at: now,
      } })
      return
    }
    await this.prisma.tenantIntegrations.create({ data: {
      client_id: clientId, provider_id: providerId, environment: input.environment ?? 'sandbox', encrypted_credentials: input.encryptedCredentials ?? '',
      public_config: publicConfig, status: input.status ?? 'pending', configured_by: adminId, created_at: now, updated_at: now,
    } })
  }

  // The store's live payment modes, for the RetailZenx PaymentCode map in super admin.
  async paymentModes(clientId: bigint) {
    const rows = await this.prisma.paymentModes.findMany({ where: { client_id: clientId, trash: 0 }, select: { payment_mode: true, status: true }, orderBy: { id: 'asc' } })
    return rows.map(row => ({ name: row.payment_mode, active: row.status === 1 }))
  }

  // created_by for rows RetailZenx creates: the store's primary admin.
  private async owner(t: Tx, clientId: bigint) {
    const admin = await t.clientUsers.findFirst({ where: { client_id: clientId, is_admin: 1 }, orderBy: { id: 'asc' }, select: { id: true } })
    return admin?.id ?? 0n
  }

  // One RetailZenx write at a time per store, so two calls never create the same code twice.
  private lock(t: Tx, clientId: bigint) { return t.$queryRaw`SELECT id FROM users WHERE id = ${clientId} FOR UPDATE` }

  // ---------------------------------------------------------------- masters

  async upsertMasters(clientId: bigint, kind: MasterKind, items: Array<Record<string, unknown> & { code: string; name: string; inactive: boolean }>, now: Date): Promise<ItemResult[]> {
    const spec = MASTER_TABLES[kind]
    return this.prisma.$transaction(async t => {
      await this.lock(t, clientId)
      const owner = await this.owner(t, clientId), table = delegate(t, spec.table)
      const rows = await table.findMany({ where: { client_id: clientId, trash: 0, [spec.code]: { in: items.map(item => item.code) } } })
      const byCode = new Map(rows.map(row => [key(String(row[spec.code])), row]))
      const parents = kind === 'sub-categories' ? new Map((await t.categories.findMany({ where: { client_id: clientId, trash: 0, category_code: { in: items.map(item => String(item.categoryCode)) } }, select: { id: true, category_code: true } })).map(row => [key(row.category_code), row.id])) : null
      const results: ItemResult[] = []
      for (const item of items) {
        const columns: Record<string, unknown> = { [spec.name]: item.name, status: item.inactive ? 0 : 1 }
        if (kind === 'taxes') columns.tax_percent = item.percent
        if (kind === 'sub-categories') {
          const parent = parents!.get(key(String(item.categoryCode)))
          if (!parent) { results.push({ code: item.code, status: 'error', message: `Category ${String(item.categoryCode)} is not in ZenxPOS yet. Send the category first.` }); continue }
          columns.category_id = parent
        }
        if (kind === 'suppliers') Object.assign(columns, { mobile: item.mobile, gstin: item.gstin, email: item.email, address: item.address, city: item.city, contact_person: item.contactPerson })
        const current = byCode.get(key(item.code))
        if (current) {
          const changed = Object.entries(columns).some(([column, value]) => String(current[column] ?? '') !== String(value ?? ''))
          if (changed) await table.update({ where: { id: current.id }, data: { ...columns, updated_by: kind === 'suppliers' ? owner : Number(owner), updated_at: now } })
          results.push({ code: item.code, status: changed ? 'updated' : 'unchanged' })
          continue
        }
        const audit = kind === 'suppliers' ? { created_by: owner, updated_by: owner } : { created_by: Number(owner), updated_by: Number(owner) }
        const created = await table.create({ data: { client_id: clientId, [spec.code]: item.code, ...columns, trash: 0, ...audit, created_at: now, updated_at: now } })
        byCode.set(key(item.code), created)
        results.push({ code: item.code, status: 'created' })
      }
      return results
    }, { timeout: 60_000 })
  }

  // ---------------------------------------------------------------- products

  // The ids of the masters the given products use, by lower-case code.
  async masterIds(clientId: bigint, products: ProductPayload[]) {
    const codes = (pick: (product: ProductPayload) => Array<string | null>) => [...new Set(products.flatMap(product => pick(product).filter((value): value is string => !!value)))]
    const base = { client_id: clientId, trash: 0 }
    const [categories, subCategories, brands, taxes, units, sizes, colours, suppliers] = await Promise.all([
      this.prisma.categories.findMany({ where: { ...base, category_code: { in: codes(p => [p.CatgCode]) } }, select: { id: true, category_code: true } }),
      this.prisma.subCategories.findMany({ where: { ...base, sub_category_code: { in: codes(p => [p.SubCatgCode]) } }, select: { id: true, sub_category_code: true, category_id: true } }),
      this.prisma.brands.findMany({ where: { ...base, brand_code: { in: codes(p => [p.BrandCode]) } }, select: { id: true, brand_code: true } }),
      this.prisma.taxes.findMany({ where: { ...base, tax_code: { in: codes(p => [p.TaxCode]) } }, select: { id: true, tax_code: true } }),
      this.prisma.unitTypes.findMany({ where: { ...base, unit_type_code: { in: codes(p => [p.UOM]) } }, select: { id: true, unit_type_code: true } }),
      this.prisma.sizes.findMany({ where: { ...base, size_code: { in: codes(p => [p.SizeCode, ...p.plus.map(plu => plu.SizeCode)]) } }, select: { id: true, size_code: true } }),
      this.prisma.colours.findMany({ where: { ...base, colour_code: { in: codes(p => [p.ColorCode, ...p.plus.map(plu => plu.ColorCode)]) } }, select: { id: true, colour_code: true } }),
      this.prisma.suppliers.findMany({ where: { ...base, supplier_code: { in: codes(p => [p.SupplierCode]) } }, select: { id: true, supplier_code: true } }),
    ])
    return {
      categories: new Map(categories.map(row => [key(row.category_code), row.id])), subCategories: new Map(subCategories.map(row => [key(row.sub_category_code), row])),
      brands: new Map(brands.map(row => [key(row.brand_code), row.id])), taxes: new Map(taxes.map(row => [key(row.tax_code), row.id])),
      units: new Map(units.map(row => [key(row.unit_type_code), row.id])), sizes: new Map(sizes.map(row => [key(row.size_code), row.id])),
      colours: new Map(colours.map(row => [key(row.colour_code), row.id])), suppliers: new Map(suppliers.map(row => [key(row.supplier_code), row.id])),
    }
  }

  async upsertProduct(clientId: bigint, product: ProductPayload, masters: Awaited<ReturnType<PrismaRetailZenxStore['masterIds']>>, now: Date): Promise<ProductResult> {
    const fail = (message: string): ProductResult => ({ skuCode: product.SkuCode, status: 'error', message })
    const need = (map: Map<string, bigint>, code: string | null, label: string, kind: string) => {
      if (!code) return { id: null as bigint | null }
      const id = map.get(key(code))
      return id ? { id } : { error: `${label} ${code} is not in ZenxPOS yet. Send the ${kind} first.` }
    }
    const category = need(masters.categories, product.CatgCode, 'CatgCode', 'category'), tax = need(masters.taxes, product.TaxCode, 'TaxCode', 'tax')
    const brand = need(masters.brands, product.BrandCode, 'BrandCode', 'brand'), unit = need(masters.units, product.UOM, 'UOM', 'unit')
    const supplier = need(masters.suppliers, product.SupplierCode, 'SupplierCode', 'supplier')
    const subRow = product.SubCatgCode ? masters.subCategories.get(key(product.SubCatgCode)) : null
    for (const check of [category, tax, brand, unit, supplier]) if ('error' in check) return fail(check.error!)
    if (product.SubCatgCode && !subRow) return fail(`SubCatgCode ${product.SubCatgCode} is not in ZenxPOS yet. Send the sub-category first.`)
    if (subRow && subRow.category_id !== category.id) return fail(`SubCatgCode ${product.SubCatgCode} belongs to another category, not ${product.CatgCode}.`)
    const variants = variantsOf(product)
    for (const variant of variants) {
      for (const [code, map, label, kind] of [[variant.sizeCode, masters.sizes, 'SizeCode', 'size'], [variant.colourCode, masters.colours, 'ColorCode', 'colour']] as const) {
        const result = need(map, code, label, kind); if ('error' in result) return fail(result.error!)
      }
    }

    return this.prisma.$transaction(async t => {
      await this.lock(t, clientId)
      const owner = Number(await this.owner(t, clientId))
      const columns = {
        product_short_name: product.ShortDesc ?? product.SkuDesc, product_full_name: product.SkuDesc, category_id: category.id!, sub_category_id: subRow?.id ?? null,
        brand_id: brand.id ?? null, unit_type_id: unit.id ?? null, tax_id: tax.id!, hsn_code: product.HsnCode, status: product.Inactive ? 0 : 1,
      }
      const existing = await t.products.findFirst({ where: { client_id: clientId, product_code: product.SkuCode, trash: 0 }, select: { id: true } })
      const productId = existing
        ? (await t.products.update({ where: { id: existing.id }, data: { ...columns, updated_by: owner, updated_at: now }, select: { id: true } })).id
        : (await t.products.create({ data: { client_id: clientId, product_code: product.SkuCode, ...columns, trash: 0, created_by: owner, updated_by: owner, created_at: now, updated_at: now }, select: { id: true } })).id

      const controls = { allow_price_override: product.OpenRate ? 1 : 0, allow_discount: product.Discountable ? 1 : 0, allow_decimals: product.AllowDecimals ? 1 : 0, kit: product.Kit ? 1 : 0 }
      const control = await t.productControls.findFirst({ where: { client_id: clientId, product_id: productId }, select: { id: true } })
      if (control) await t.productControls.update({ where: { id: control.id }, data: { ...controls, updated_by: owner, updated_at: now } })
      else await t.productControls.create({ data: { client_id: clientId, product_id: productId, ...controls, created_by: owner, updated_by: owner, created_at: now, updated_at: now } })

      const current = await t.productVariants.findMany({ where: { client_id: clientId, product_id: productId, trash: 0 }, select: { id: true, variant_code: true } })
      const byCode = new Map(current.map(row => [key(row.variant_code), row.id])), kept = new Set<bigint>(), out: Array<{ pluCode: string; variantId: bigint }> = []
      for (const variant of variants) {
        const data = {
          pack_size: variant.packSize, size_id: variant.sizeCode ? masters.sizes.get(key(variant.sizeCode)) ?? null : null, colour_id: variant.colourCode ? masters.colours.get(key(variant.colourCode)) ?? null : null,
          basic_cost: variant.basicCost, cost_price: variant.costPrice, mrp: variant.mrp, sale_price: variant.salePrice, whole_sale_price: variant.wholeSalePrice,
          dine_in_price: variant.salePrice, take_away_price: variant.salePrice, ean_code: variant.ean, priority: variant.priority, status: product.Inactive ? 0 : 1,
        }
        const id = byCode.get(key(variant.variantCode))
        const variantId = id
          ? (await t.productVariants.update({ where: { id }, data: { ...data, updated_by: owner, updated_at: now }, select: { id: true } })).id
          // New variants start at 0 stock: RetailZenx's Qoh is not applied (stock owner not decided).
          : (await t.productVariants.create({ data: { client_id: clientId, product_id: productId, variant_code: variant.variantCode, ...data, variant_qty: 0, trash: 0, created_by: owner, updated_by: owner, created_at: now, updated_at: now }, select: { id: true } })).id
        kept.add(variantId); out.push({ pluCode: variant.variantCode, variantId })
      }
      // A PLU RetailZenx no longer sends is switched off, never deleted.
      const dropped = current.filter(row => !kept.has(row.id)).map(row => row.id)
      if (dropped.length) await t.productVariants.updateMany({ where: { id: { in: dropped } }, data: { status: 0, updated_by: owner, updated_at: now } })

      if (supplier.id) {
        const linked = await t.productSuppliers.findFirst({ where: { client_id: clientId, product_id: productId, supplier_id: supplier.id }, select: { id: true } })
        if (!linked) await t.productSuppliers.create({ data: { client_id: clientId, product_id: productId, supplier_id: supplier.id, created_by: BigInt(owner), created_at: now } })
      }
      return { skuCode: product.SkuCode, status: existing ? 'updated' as const : 'created' as const, productId, variants: out }
    }, { timeout: 30_000 })
  }

  // ---------------------------------------------------------------- bills

  // Bills of the store changed after the cursor (or on/after `from` with no cursor), oldest change first.
  async billsAfter(clientId: bigint, cursor: BillCursor | null, from: Date, limit: number): Promise<{ rows: BillRow[]; more: boolean }> {
    const where: Prisma.BillMasterWhereInput = cursor
      ? { client_id: clientId, OR: [
          { updated_at: { gt: cursor.updatedAt } },
          { updated_at: cursor.updatedAt, bill_date: { gt: cursor.billDate } },
          { updated_at: cursor.updatedAt, bill_date: cursor.billDate, bill_num: { gt: cursor.billNum } },
        ] }
      : { client_id: clientId, updated_at: { gte: from } }
    const orderBy: Prisma.BillMasterOrderByWithRelationInput[] = [{ updated_at: 'asc' }, { bill_date: 'asc' }, { bill_num: 'asc' }]
    const [live, prev] = await Promise.all([
      this.prisma.billMaster.findMany({ where, orderBy, take: limit + 1 }),
      this.prisma.prevBillMaster.findMany({ where: where as Prisma.PrevBillMasterWhereInput, orderBy, take: limit + 1 }),
    ])
    const seen = new Set<string>()
    const merged = [...live.map(row => ({ table: 'bill' as const, row })), ...prev.map(row => ({ table: 'prev' as const, row }))]
      .filter(item => item.row.updated_at)
      .sort((a, b) => a.row.updated_at!.getTime() - b.row.updated_at!.getTime() || a.row.bill_date.getTime() - b.row.bill_date.getTime() || a.row.bill_num - b.row.bill_num)
      .filter(item => { const id = `${item.row.bill_num}|${item.row.bill_date.getTime()}`; if (seen.has(id)) return false; seen.add(id); return true })
    const page = merged.slice(0, limit), more = merged.length > limit
    if (!page.length) return { rows: [], more: false }

    const keysOf = (table: 'bill' | 'prev') => page.filter(item => item.table === table).map(item => ({ bill_num: item.row.bill_num, bill_date: item.row.bill_date }))
    const billKeys = keysOf('bill'), prevKeys = keysOf('prev')
    const [lines, prevLines, payments, prevPayments] = await Promise.all([
      billKeys.length ? this.prisma.billTran.findMany({ where: { client_id: clientId, OR: billKeys }, orderBy: { line_num: 'asc' } }) : Promise.resolve([]),
      prevKeys.length ? this.prisma.prevBillTran.findMany({ where: { client_id: clientId, OR: prevKeys }, orderBy: { line_num: 'asc' } }) : Promise.resolve([]),
      billKeys.length ? this.prisma.billPayments.findMany({ where: { client_id: clientId, OR: billKeys } }) : Promise.resolve([]),
      prevKeys.length ? this.prisma.prevBillPayments.findMany({ where: { client_id: clientId, OR: prevKeys } }) : Promise.resolve([]),
    ])
    const allLines = [...lines.map(line => ({ table: 'bill' as const, line })), ...prevLines.map(line => ({ table: 'prev' as const, line }))]
    const allPayments = [...payments.map(payment => ({ table: 'bill' as const, payment })), ...prevPayments.map(payment => ({ table: 'prev' as const, payment }))]

    const productIds = [...new Set(allLines.map(item => item.line.product_id))], variantIds = [...new Set(allLines.flatMap(item => item.line.variant_id ? [item.line.variant_id] : []))]
    const smIds = [...new Set([...page.flatMap(item => item.row.sm_id ? [item.row.sm_id] : []), ...allLines.flatMap(item => item.line.sm_id ? [item.line.sm_id] : [])])]
    const customerIds = [...new Set(page.flatMap(item => item.row.customer_id ? [item.row.customer_id] : []))], modeIds = [...new Set(allPayments.map(item => item.payment.payment_mode_id))]
    const [products, variants, salesMen, customers, modes] = await Promise.all([
      productIds.length ? this.prisma.products.findMany({ where: { client_id: clientId, id: { in: productIds } }, select: { id: true, product_code: true, category_id: true, tax_id: true } }) : Promise.resolve([]),
      variantIds.length ? this.prisma.productVariants.findMany({ where: { client_id: clientId, id: { in: variantIds } }, select: { id: true, variant_code: true } }) : Promise.resolve([]),
      smIds.length ? this.prisma.salesMans.findMany({ where: { client_id: clientId, id: { in: smIds } }, select: { id: true, sm_code: true } }) : Promise.resolve([]),
      customerIds.length ? this.prisma.customers.findMany({ where: { client_id: clientId, id: { in: customerIds } }, select: { id: true, mobile: true } }) : Promise.resolve([]),
      modeIds.length ? this.prisma.paymentModes.findMany({ where: { client_id: clientId, id: { in: modeIds } }, select: { id: true, payment_mode: true } }) : Promise.resolve([]),
    ])
    const categoryIds = [...new Set(products.map(row => row.category_id))], taxIds = [...new Set(products.map(row => row.tax_id))]
    const [categories, taxes] = await Promise.all([
      categoryIds.length ? this.prisma.categories.findMany({ where: { client_id: clientId, id: { in: categoryIds } }, select: { id: true, category_code: true } }) : Promise.resolve([]),
      taxIds.length ? this.prisma.taxes.findMany({ where: { client_id: clientId, id: { in: taxIds } }, select: { id: true, tax_code: true } }) : Promise.resolve([]),
    ])
    const productMap = new Map(products.map(row => [row.id, row])), variantMap = new Map(variants.map(row => [row.id, row.variant_code])), smMap = new Map(salesMen.map(row => [row.id, row.sm_code]))
    const customerMap = new Map(customers.map(row => [row.id, row.mobile])), modeMap = new Map(modes.map(row => [row.id, row.payment_mode]))
    const categoryMap = new Map(categories.map(row => [row.id, row.category_code])), taxMap = new Map(taxes.map(row => [row.id, row.tax_code]))
    const same = (table: string, billNum: number, billDate: Date) => (item: { table: string; line?: { bill_num: number; bill_date: Date }; payment?: { bill_num: number; bill_date: Date } }) => {
      const row = item.line ?? item.payment!
      return item.table === table && row.bill_num === billNum && row.bill_date.getTime() === billDate.getTime()
    }

    const rows: BillRow[] = page.map(({ table, row }) => ({
      table, billNum: row.bill_num, billDate: row.bill_date, updatedAt: row.updated_at!, userId: row.user_id, smCode: row.sm_id ? smMap.get(row.sm_id) ?? null : null,
      customerMobile: row.customer_id ? customerMap.get(row.customer_id) ?? null : null,
      totalAmount: num(row.total_amount), subTotal: num(row.sub_total_amount), netAmount: num(row.net_amount), discountPercent: num(row.manual_discount_percentage), discountValue: num(row.manual_discount_value),
      otherCharges: num(row.other_charges), roundOff: num(row.round_off_value), gstAmount: num(row.gst_amount), exclusiveNet: num(row.exclusive_net_amount),
      billMode: row.bill_mode, refundAgainst: row.refund_against_bill_num, narration: row.narration,
      lines: allLines.filter(same(table, row.bill_num, row.bill_date)).map(({ line }) => {
        const product = productMap.get(line.product_id)
        return {
          lineNum: line.line_num, skuCode: product?.product_code ?? '', pluCode: line.variant_id ? variantMap.get(line.variant_id) ?? null : null,
          categoryCode: product ? categoryMap.get(product.category_id) ?? null : null, taxCode: product ? taxMap.get(product.tax_id) ?? null : null,
          qty: num(line.qty), salePrice: num(line.sale_price), priceOverride: num(line.price_override), discountPercent: num(line.manual_discount_percentage), discountValue: num(line.manual_discount_value),
          voidFlag: line.void_flag, billMode: line.bill_mode, gstPercent: num(line.gst_percentage), gstAmount: num(line.gst_amount), costPrice: num(line.cost_price), smCode: line.sm_id ? smMap.get(line.sm_id) ?? null : null,
        }
      }),
      payments: allPayments.filter(same(table, row.bill_num, row.bill_date)).map(({ payment }) => ({ mode: modeMap.get(payment.payment_mode_id) ?? '', amount: num(payment.amount), tenderedChange: payment.tendered_change })),
    }))
    return { rows, more }
  }
}

export type RetailZenxSettingsInput = RetailZenxSettings

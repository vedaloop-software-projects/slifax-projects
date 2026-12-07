import { z } from 'zod'
import type { Account, AuthStore } from '../../models/auth/contracts.ts'
import type { ProductSearchStore } from '../../models/product-search/contracts.ts'
import { ApiError } from '../auth/service.ts'

const searchSchema = z.object({ searchStr: z.string().trim().min(1).max(100) })
const pickerSchema = z.object({
  hotKeyPicker: z.literal(true),
  searchStr: z.string().trim().max(100).nullable(),
})
const norm = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '')

function safe(value: bigint): number
function safe(value: bigint | null): number | null
function safe(value: bigint | null) {
  if (value === null) return null
  const id = Number(value)
  if (!Number.isSafeInteger(id)) throw new Error('ID range')
  return id
}

export class ProductSearchService {
  private readonly store: ProductSearchStore
  private readonly auth: AuthStore
  private readonly limit: number

  constructor(store: ProductSearchStore, auth: AuthStore, limit = 100) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new Error('PRODUCT_SEARCH_LIMIT must be between 1 and 500.')
    }
    this.store = store
    this.auth = auth
    this.limit = limit
  }

  async search(account: Account, input: unknown) {
    const picker = input !== null && typeof input === 'object' &&
      'hotKeyPicker' in input && input.hotKeyPicker === true
    const grants = await this.auth.listPermissions(account.client.id, account.user.roleId)
    const canViewProducts = grants.some(grant =>
      grant.view === 1 && norm(grant.subFeature ?? grant.feature).includes('product'))
    const canManageHotKeys = picker && grants.some(grant =>
      (grant.add === 1 || grant.edit === 1) &&
      (norm(grant.subFeature ?? grant.feature).includes('hotkey') ||
        (grant.subFeature === null && norm(grant.feature) === 'settings')))
    if (!canViewProducts && !canManageHotKeys) {
      throw new ApiError(403, 'You do not have permission to perform this action.')
    }

    const parsed = (picker ? pickerSchema : searchSchema).safeParse(input)
    if (!parsed.success) throw new ApiError(422, 'Invalid product search.')
    const { rows, truncated } = await this.store.search(account.client.id, parsed.data.searchStr ?? '', this.limit)
    if (picker) {
      return rows.map(row => ({
        productId: safe(row.productId),
        variantId: safe(row.variantId),
        productCode: row.productCode,
        productFullName: row.productFullName,
        variantCode: row.variantCode,
        eanCode: row.eanCode,
        packSize: row.packSize,
      }))
    }
    if (truncated) throw new ApiError(422, `Search exceeds the ${this.limit} product limit. Refine the search.`)
    return rows.map(row => ({
      ...row,
      productId: safe(row.productId),
      categoryId: safe(row.categoryId),
      subCategoryId: safe(row.subCategoryId),
      brandId: safe(row.brandId),
      unitTypeId: safe(row.unitTypeId),
      taxId: safe(row.taxId),
      variantId: safe(row.variantId),
      sizeId: safe(row.sizeId),
      colourId: safe(row.colourId),
    }))
  }
}

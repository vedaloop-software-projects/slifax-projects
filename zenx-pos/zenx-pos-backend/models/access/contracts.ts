import type { Account } from '../auth/contracts.ts'

export type PermissionValue = { status: number; isAdd: number; isEdit: number; isView: number }
export type FeatureAccess = PermissionValue & {
  featureId: bigint
  featureName: string
  // 'purchase': the Purchase entry, offered to every store and unlocked by its plan.
  module?: 'purchase'
  // limit: for Purchase, what super admin allows the store on this screen (1 = may be given).
  subFeatures: (PermissionValue & { subFeatureId: bigint; subFeatureName: string; limit?: { view: number; add: number; edit: number } })[]
}
export type BillingAccess = { allowDiscount: number; allowPriceOverride: number; allowRefund: number }
export type AccessData = { billingAccess: BillingAccess; features: FeatureAccess[] }
export type AccessSave = { roleId: bigint; billingAccess: BillingAccess; features: (PermissionValue & { featureId: bigint; subFeatures: (PermissionValue & { subFeatureId: bigint })[] })[] }

export interface AccessStore {
  getRoleAccess(clientId: bigint, roleId: bigint): Promise<AccessData | null>
  // keep: features left out of value whose saved rows stay exactly as they are.
  saveRoleAccess(account: Account, value: AccessSave, keep?: bigint[]): Promise<'saved' | 'role_missing' | 'feature_invalid' | 'subfeature_invalid'>
}

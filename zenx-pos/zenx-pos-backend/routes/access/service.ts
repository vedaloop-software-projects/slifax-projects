import { z } from 'zod'
import type { AccessStore } from '../../models/access/contracts.ts'
import type { Account, AuthStore } from '../../models/auth/contracts.ts'
import { ApiError } from '../auth/service.ts'

const id = z.number().int().positive().safe(), bit = z.union([z.literal(0), z.literal(1)])
const grant = { status: bit, isAdd: bit, isEdit: bit, isView: bit }
const getSchema = z.object({ roleId: id })
const saveSchema = z.object({
  roleId: id,
  billingAccess: z.object({ allowDiscount: bit, allowPriceOverride: bit, allowRefund: bit }),
  features: z.array(z.object({ featureId: id, ...grant, subFeatures: z.array(z.object({ subFeatureId: id, ...grant })).max(200) })).max(200),
}).superRefine((value, context) => {
  const features = value.features.map((item) => item.featureId); if (new Set(features).size !== features.length) context.addIssue({ code: 'custom', message: 'Duplicate feature.' })
  for (const feature of value.features) { const subs = feature.subFeatures.map((item) => item.subFeatureId); if (new Set(subs).size !== subs.length) context.addIssue({ code: 'custom', message: 'Duplicate subfeature.' }) }
})

function safeId(value: bigint) { const result = Number(value); if (!Number.isSafeInteger(result)) throw new Error('Database ID exceeds JSON range.'); return result }
// What Access Levels needs from the plans: is Purchase open to the store, and which plans have it.
export type AccessPlans = { hasModule(account: Account, module: 'purchase'): Promise<boolean>; plansWith(module: 'purchase'): Promise<string[]> }
type Grant = { status: number; isAdd: number; isEdit: number; isView: number }
const grantKey = (value: Grant) => (value.status === 1 ? [1, value.isAdd, value.isEdit, value.isView] : [0, 0, 0, 0]).join('')

export class AccessService {
  private readonly store: AccessStore
  private readonly authStore: AuthStore
  private readonly plans: AccessPlans | undefined
  constructor(store: AccessStore, authStore: AuthStore, plans?: AccessPlans) { this.store = store; this.authStore = authStore; this.plans = plans }
  // Without a plan that includes Purchase, its access cannot be given; saved settings are kept
  // and work again once the store upgrades.
  private async purchaseLock(account: Account) {
    if (!this.plans || await this.plans.hasModule(account, 'purchase')) return null
    const names = await this.plans.plansWith('purchase')
    return `Upgrade to ${names.length ? names.join(' or ') : 'Premium'} to access the Purchase module.`
  }
  private async authorize(account: Account, action: 'view' | 'edit') {
    const rows = await this.authStore.listPermissions(account.client.id, account.user.roleId)
    if (!rows.some((row) => row[action] === 1 && /role|access/i.test(row.subFeature ?? row.feature))) throw new ApiError(403, 'You do not have permission to perform this action.')
  }
  async get(account: Account, input: unknown) {
    await this.authorize(account, 'view'); const parsed = getSchema.safeParse(input); if (!parsed.success) throw new ApiError(422, 'Invalid role ID.')
    const data = await this.store.getRoleAccess(account.client.id, BigInt(parsed.data.roleId)); if (!data) throw new ApiError(404, 'Invalid role.')
    const lock = data.features.some((feature) => feature.module === 'purchase') ? await this.purchaseLock(account) : null
    return {
      billingAccess: data.billingAccess,
      features: data.features.map((feature) => ({
        ...feature, featureId: safeId(feature.featureId), subFeatures: feature.subFeatures.map((sub) => ({ ...sub, subFeatureId: safeId(sub.subFeatureId) })),
        ...(feature.module === 'purchase' ? { locked: lock !== null, lockedMessage: lock } : {}),
      })),
    }
  }
  async save(account: Account, input: unknown) {
    await this.authorize(account, 'edit'); const parsed = saveSchema.safeParse(input); if (!parsed.success) throw new ApiError(422, 'Invalid access level details.')
    const roleId = BigInt(parsed.data.roleId)
    let features = parsed.data.features.map((feature) => ({ ...feature, featureId: BigInt(feature.featureId), subFeatures: feature.subFeatures.map((sub) => ({ ...sub, subFeatureId: BigInt(sub.subFeatureId) })) }))
    // Purchase left out of the request keeps its saved rows. Without the plan it may be sent
    // back only as it is saved; giving or changing Purchase access needs the upgrade.
    const current = await this.store.getRoleAccess(account.client.id, roleId); if (!current) throw new ApiError(404, 'Invalid role.')
    const purchase = current.features.find((feature) => feature.module === 'purchase')
    const keep: bigint[] = []
    if (purchase) {
      const sent = features.find((feature) => feature.featureId === purchase.featureId)
      const lock = sent ? await this.purchaseLock(account) : null
      if (sent && lock) {
        const saved = new Map(purchase.subFeatures.map((sub) => [sub.subFeatureId.toString(), grantKey(sub)]))
        const changed = sent.subFeatures.length ? sent.subFeatures.some((sub) => grantKey(sub) !== (saved.get(sub.subFeatureId.toString()) ?? '0000')) : grantKey(sent) !== grantKey(purchase)
        if (changed) throw new ApiError(403, `${lock} Purchase access cannot be given until then; saved Purchase settings stay as they are.`, { code: 'PLAN_UPGRADE_REQUIRED', module: 'purchase' })
      }
      if (!sent || lock) { keep.push(purchase.featureId); features = features.filter((feature) => feature.featureId !== purchase.featureId) }
    }
    const result = await this.store.saveRoleAccess(account, { roleId, billingAccess: parsed.data.billingAccess, features }, keep)
    if (result === 'role_missing') throw new ApiError(404, 'Invalid role.')
    if (result === 'feature_invalid') throw new ApiError(422, 'Feature is not enabled for this client.')
    if (result === 'subfeature_invalid') throw new ApiError(422, 'Subfeature does not belong to the selected feature.')
  }
}

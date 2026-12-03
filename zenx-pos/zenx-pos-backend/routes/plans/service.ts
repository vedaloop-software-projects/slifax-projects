import { z } from 'zod'
import type { Account } from '../../models/auth/contracts.ts'
import { PLAN_MODULES, isPlanModule, type Plan, type PlanInput, type PlanModule, type PlanStore } from '../../models/plans/contracts.ts'
import { ApiError } from '../auth/service.ts'

const money = (label: string) => z.coerce.number({ error: `${label} must be a number.` }).min(0, `${label} cannot be negative.`).max(1_000_000, `${label} can be at most ₹10,00,000.`)
  .refine(value => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6, `${label} can have at most two decimals.`)
const text = (max: number, label: string) => z.preprocess(value => typeof value === 'string' && !value.trim() ? null : value, z.string().trim().max(max, `${label} can be at most ${max} characters.`).nullable().optional().default(null))
const lines = z.preprocess(value => typeof value === 'string' ? value.split('\n') : value,
  z.array(z.string().trim().max(120, 'Each feature can be at most 120 characters.')).max(40).transform(list => list.filter(Boolean)))
  .refine(list => list.length <= 20, 'A plan can list at most 20 features.')
const flag = z.preprocess(value => value === undefined ? true : value === true || value === 1 || value === '1' || value === 'true', z.boolean())

const planSchema = z.object({
  name: z.string({ error: 'Plan name is required.' }).trim().min(1, 'Plan name is required.').max(30, 'Plan name can be at most 30 characters.'),
  tagline: text(160, 'Tagline'),
  mrp: money('MRP'),
  offerPrice: money('Offer price'),
  modules: z.array(z.string()).max(10).default([]).transform((list, context) => {
    const unknown = list.find(value => !isPlanModule(value))
    if (unknown) { context.addIssue({ code: 'custom', message: `Unknown module: ${unknown}.` }); return z.NEVER }
    return [...new Set(list)] as PlanModule[]
  }),
  features: lines.default([]),
  priceNote: text(255, 'Price note'),
  sortOrder: z.coerce.number().int('Display order must be a whole number.').min(0).max(999).default(1),
  active: flag,
}).refine(value => value.offerPrice <= value.mrp, { message: 'Offer price cannot be more than the MRP.', path: ['offerPrice'] })

const safeId = (value: bigint) => { const result = Number(value); if (!Number.isSafeInteger(result)) throw new Error('Database ID exceeds the JSON number range.'); return result }

// What the website, the app and super admin see. Prices are per month.
export const planView = (plan: Plan) => ({
  id: safeId(plan.id), name: plan.name, tagline: plan.tagline, mrp: plan.mrp, offerPrice: plan.offerPrice,
  discountPercent: plan.mrp > 0 && plan.offerPrice < plan.mrp ? Math.round((plan.mrp - plan.offerPrice) / plan.mrp * 100) : 0,
  period: 'month' as const, modules: plan.modules, moduleLabels: plan.modules.map(module => PLAN_MODULES[module]),
  features: plan.features, priceNote: plan.priceNote, sortOrder: plan.sortOrder, active: plan.active,
  ...(plan.clients === undefined ? {} : { clients: plan.clients }),
})

export class PlanService {
  private cached: { at: number; plans: Plan[] } | null = null

  private readonly store: PlanStore
  private readonly ttlMs: number
  private readonly now: () => number
  constructor(store: PlanStore, ttlMs = 60_000, now = Date.now) { this.store = store; this.ttlMs = ttlMs; this.now = now }

  private async plans() {
    if (this.cached && this.now() - this.cached.at < this.ttlMs) return this.cached.plans
    const plans = await this.store.list()
    this.cached = { at: this.now(), plans }
    return plans
  }

  // Website and app: plans on sale, in display order.
  async offered() {
    return (await this.plans()).filter(plan => plan.active).map(planView)
  }

  private async planOf(account: Account) {
    const id = account.client.planId ?? null
    return id === null ? null : (await this.plans()).find(plan => plan.id === id) ?? null
  }

  // The store's plan and what it unlocks. No plan, or a plan since deleted, locks nothing.
  async current(account: Account) {
    const plan = await this.planOf(account)
    const modules = plan ? plan.modules : (Object.keys(PLAN_MODULES) as PlanModule[])
    return { plan: plan ? planView(plan) : null, modules, locked: (Object.keys(PLAN_MODULES) as PlanModule[]).filter(module => !modules.includes(module)) }
  }

  async requireModule(account: Account, module: PlanModule) {
    const plan = await this.planOf(account)
    if (!plan || plan.modules.includes(module)) return
    const upgrades = (await this.plans()).filter(other => other.active && other.modules.includes(module)).map(other => other.name)
    const where = upgrades.length ? ` It is included in the ${upgrades.join(' and ')} plan${upgrades.length > 1 ? 's' : ''}.` : ''
    throw new ApiError(403, `The ${PLAN_MODULES[module].toLowerCase()} is not part of your ${plan.name} plan.${where} Contact ZenxPOS to upgrade.`, { code: 'PLAN_UPGRADE_REQUIRED', module })
  }

  // Super admin.
  async adminList() {
    return (await this.store.list(true)).map(planView)
  }

  private input(raw: unknown): PlanInput {
    const parsed = planSchema.safeParse(raw)
    if (!parsed.success) throw new ApiError(422, parsed.error.issues[0]?.message ?? 'Invalid plan.')
    return parsed.data
  }

  async create(raw: unknown, adminId: bigint) {
    const plan = await this.store.create(this.input(raw), adminId)
    this.cached = null
    return planView(plan)
  }

  async update(id: bigint, raw: unknown, adminId: bigint) {
    const plan = await this.store.update(id, this.input(raw), adminId)
    if (!plan) throw new ApiError(404, 'Plan not found.')
    this.cached = null
    return planView(plan)
  }

  async remove(id: bigint, adminId: bigint) {
    const plan = (await this.store.list(true)).find(row => row.id === id)
    if (!plan) throw new ApiError(404, 'Plan not found.')
    if (plan.clients) throw new ApiError(409, `${plan.clients} client${plan.clients === 1 ? ' is' : 's are'} on ${plan.name}. Move them to another plan before deleting it, or switch the plan off instead.`)
    await this.store.remove(id, adminId)
    this.cached = null
  }
}

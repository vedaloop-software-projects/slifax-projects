import { z } from 'zod'
import type { Account } from '../../models/auth/contracts.ts'
import { PLAN_MODULES, isPlanModule, planDisplay, type Plan, type PlanDisplay, type PlanInput, type PlanModule, type PlanRequest, type PlanRequestStatus, type PlanRequestStore, type PlanStore } from '../../models/plans/contracts.ts'
import { DEFAULT_TIME_ZONE, businessCalendarDay, validTimeZone } from '../../models/system/business-time.ts'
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

const blank = (value: unknown) => value === '' || value === null ? undefined : value
const requestSchema = z.object({
  planId: z.coerce.number({ error: 'Choose a plan.' }).int().positive('Choose a plan.').safe(),
  note: z.preprocess(value => typeof value === 'string' && !value.trim() ? null : value, z.string().trim().max(500, 'Keep the note under 500 characters.').nullable().optional().default(null)),
})
const approveSchema = z.object({
  // Subscription amount for the 12 months, before GST. Defaults to the offer price x 12.
  amount: z.preprocess(blank, money('Subscription amount').optional()),
  paidAmount: z.preprocess(blank, money('Amount received').optional()),
  paymentMode: z.preprocess(blank, z.coerce.number().int().min(1, 'Choose a payment mode.').max(9).optional()),
  referenceNumber: z.preprocess(value => typeof value === 'string' && !value.trim() ? null : value, z.string().trim().max(255).nullable().optional().default(null)),
  paymentDate: z.preprocess(blank, z.string().regex(/^\d{2}-\d{2}-\d{4}$/, 'Payment date must be DD-MM-YYYY.').optional()),
  reviewNote: z.preprocess(value => typeof value === 'string' && !value.trim() ? null : value, z.string().trim().max(500, 'Keep the note under 500 characters.').nullable().optional().default(null)),
})
const rejectSchema = z.object({ reviewNote: approveSchema.shape.reviewNote })
const STATUSES: PlanRequestStatus[] = ['pending', 'approved', 'rejected', 'cancelled']
const dateText = (value: Date | null) => value ? value.toISOString().slice(0, 10).split('-').reverse().join('-') : null
const calendarDate = (value: string) => {
  const [day, month, year] = value.split('-').map(Number), result = new Date(Date.UTC(year!, month! - 1, day))
  if (result.getUTCDate() !== day || result.getUTCMonth() !== month! - 1) throw new ApiError(422, 'Payment date is not a real date.')
  return result
}
const rupees = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100
// A plan approved today runs 12 months, ending the day before the same date next year
// (the end date is the last paid day). Days left on the old plan are not carried forward.
export function planTerm(startsOn: Date) {
  return { startsOn, endsOn: new Date(Date.UTC(startsOn.getUTCFullYear() + 1, startsOn.getUTCMonth(), startsOn.getUTCDate() - 1)) }
}

// The free trial of the paid modules: once per store, 24 hours from when it starts.
export const TRIAL_HOURS = 24
// "08-12-2026, 3:45 pm" in the store's time zone.
const zonedText = (value: Date, zone: string) => {
  const part = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: zone, day: '2-digit', month: '2-digit', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }).formatToParts(value).map(item => [item.type, item.value]))
  return `${part.day}-${part.month}-${part.year}, ${part.hour}:${part.minute} ${String(part.dayPeriod).toLowerCase()}`
}

const safeId = (value: bigint) => { const result = Number(value); if (!Number.isSafeInteger(result)) throw new Error('Database ID exceeds the JSON number range.'); return result }

// What the website, the app and super admin see. Prices are per month.
export const planView = (plan: Plan) => ({
  id: safeId(plan.id), name: plan.name, tagline: plan.tagline, mrp: plan.mrp, offerPrice: plan.offerPrice,
  discountPercent: plan.mrp > 0 && plan.offerPrice < plan.mrp ? Math.round((plan.mrp - plan.offerPrice) / plan.mrp * 100) : 0,
  period: 'month' as const, modules: plan.modules, moduleLabels: plan.modules.map(module => PLAN_MODULES[module]),
  features: plan.features, priceNote: plan.priceNote, sortOrder: plan.sortOrder, active: plan.active,
  ...(plan.clients === undefined ? {} : { clients: plan.clients }),
})

// What a store sees when prices are hidden: the plan, its modules and features, no prices.
export const publicPlanView = (plan: Plan, display: PlanDisplay) => {
  const view = planView(plan)
  return display === 'show' ? view : { ...view, mrp: null, offerPrice: null, discountPercent: 0, priceNote: null }
}

type PlanServiceOptions = { requests?: PlanRequestStore; display?: () => Promise<unknown>; ttlMs?: number; now?: () => Date }

export class PlanService {
  private cached: { at: number; plans: Plan[] } | null = null

  private readonly store: PlanStore
  private readonly requestStore: PlanRequestStore | undefined
  private readonly displaySetting: () => Promise<unknown>
  private readonly ttlMs: number
  private readonly clock: () => Date
  // display: the platform setting plan_price_display (show, contact or hidden).
  constructor(store: PlanStore, options: PlanServiceOptions = {}) {
    this.store = store; this.requestStore = options.requests; this.displaySetting = options.display ?? (async () => 'show')
    this.ttlMs = options.ttlMs ?? 60_000; this.clock = options.now ?? (() => new Date())
  }
  private now() { return this.clock().getTime() }

  private async plans() {
    if (this.cached && this.now() - this.cached.at < this.ttlMs) return this.cached.plans
    const plans = await this.store.list()
    this.cached = { at: this.now(), plans }
    return plans
  }

  // Plans on sale, in display order, with prices (for checks; not shown when prices are hidden).
  async offered() {
    return (await this.plans()).filter(plan => plan.active).map(planView)
  }

  async display(): Promise<PlanDisplay> {
    try { return planDisplay(await this.displaySetting()) } catch { return 'show' }
  }

  // Website and app: plans on sale as super admin wants them shown.
  async catalog() {
    const display = await this.display()
    return { display, plans: display === 'hidden' ? [] : (await this.plans()).filter(plan => plan.active).map(plan => publicPlanView(plan, display)) }
  }

  private async planOf(account: Account) {
    const id = account.client.planId ?? null
    return id === null ? null : (await this.plans()).find(plan => plan.id === id) ?? null
  }

  private trialOf(account: Account) {
    const endsAt = account.client.planTrialEndsAt ?? null
    return { endsAt, active: endsAt !== null && endsAt.getTime() > this.now() }
  }

  // The store's plan and what it unlocks. Without a plan (or with a plan since deleted)
  // every paid module is locked; the free trial unlocks them all while it runs.
  async current(account: Account) {
    const plan = await this.planOf(account), all = Object.keys(PLAN_MODULES) as PlanModule[]
    const trial = this.trialOf(account), paid = plan ? plan.modules : []
    const modules = trial.active ? all : paid
    const zone = validTimeZone(account.client.timeZone) ?? DEFAULT_TIME_ZONE
    const display = await this.display()
    return {
      plan: plan ? publicPlanView(plan, display) : null, modules, locked: all.filter(module => !modules.includes(module)),
      // used: the store's one trial is spent (running or over). endsAt: store's time.
      trial: { hours: TRIAL_HOURS, used: trial.endsAt !== null, active: trial.active, endsAt: trial.endsAt ? zonedText(trial.endsAt, zone) : null, onTrial: trial.active ? all.filter(module => !paid.includes(module)) : [] },
      canStartTrial: Boolean(this.requestStore) && account.user.isAdmin === 1 && trial.endsAt === null && all.some(module => !paid.includes(module)),
    }
  }

  // For the app: the plan, what is locked, the plans on offer, the pending request and
  // today's business date in the store's zone (the app shows the no-plan pop-up once a day).
  async overview(account: Account) {
    const [current, catalog, pending] = await Promise.all([this.current(account), this.catalog(), this.requestStore?.pending(account.client.id) ?? Promise.resolve(null)])
    const zone = validTimeZone(account.client.timeZone) ?? DEFAULT_TIME_ZONE
    return {
      ...current, display: catalog.display, plans: catalog.plans, needsPlan: current.plan === null,
      canRequest: Boolean(this.requestStore) && account.user.isAdmin === 1,
      request: pending ? await this.requestView(pending) : null,
      businessDate: dateText(businessCalendarDay(this.clock(), zone)),
    }
  }

  private async requestView(request: PlanRequest, admin = false) {
    const all = await this.plans(), plan = all.find(row => row.id === request.planId), from = request.currentPlanId === null ? null : all.find(row => row.id === request.currentPlanId)
    return {
      id: safeId(request.id), planId: safeId(request.planId), planName: plan?.name ?? 'Deleted plan', currentPlanName: from?.name ?? null,
      status: request.status, note: request.note, reviewNote: request.reviewNote, requestedOn: dateText(request.createdAt), reviewedOn: dateText(request.reviewedAt),
      startsOn: dateText(request.startsOn), endsOn: dateText(request.endsOn),
      ...(request.businessName === undefined ? {} : { clientId: safeId(request.clientId), businessName: request.businessName, mobile: request.mobile ?? null, requestedByName: request.requestedByName ?? null }),
      ...(admin ? { suggestedAmount: plan ? rupees(plan.offerPrice * 12) : null, offerPrice: plan?.offerPrice ?? null } : {}),
    }
  }

  private requests() {
    if (!this.requestStore) throw new ApiError(503, 'Plan requests are not available.')
    return this.requestStore
  }

  // Store app: ask ZenxPOS to start or change the plan. Billing belongs to the primary admin.
  async request(account: Account, raw: unknown) {
    if (account.user.isAdmin !== 1) throw new ApiError(403, 'Only the primary admin can choose or change the plan.')
    const parsed = requestSchema.safeParse(raw ?? {})
    if (!parsed.success) throw new ApiError(422, parsed.error.issues[0]?.message ?? 'Choose a plan.')
    const plan = (await this.plans()).find(row => row.id === BigInt(parsed.data.planId) && row.active)
    if (!plan) throw new ApiError(422, 'That plan is not available. Choose another plan.')
    const currentId = account.client.planId ?? null
    if (currentId === plan.id) throw new ApiError(422, `Your store is already on the ${plan.name} plan.`)
    const created = await this.requests().create({ clientId: account.client.id, planId: plan.id, currentPlanId: currentId, userId: account.user.id, note: parsed.data.note })
    return this.requestView(created)
  }

  async cancelRequest(account: Account) {
    if (account.user.isAdmin !== 1) throw new ApiError(403, 'Only the primary admin can change the plan.')
    if (!await this.requests().cancel(account.client.id, account.user.id)) throw new ApiError(404, 'There is no pending plan request.')
  }

  // Super admin.
  async requestList(rawStatus: unknown, rawPage: unknown) {
    const status = STATUSES.includes(rawStatus as PlanRequestStatus) ? rawStatus as PlanRequestStatus : undefined
    const page = Math.min(10_000, Math.max(1, Number(rawPage) || 1)), perPage = 25
    const result = await this.requests().list(status, page, perPage)
    return { rows: await Promise.all(result.rows.map(row => this.requestView(row, true))), total: result.total, pending: result.pending, perPage }
  }

  async approve(id: bigint, raw: unknown, adminId: bigint) {
    const parsed = approveSchema.safeParse(raw ?? {})
    if (!parsed.success) throw new ApiError(422, parsed.error.issues[0]?.message ?? 'Invalid approval.')
    const input = parsed.data, store = this.requests(), request = await store.find(id)
    if (!request) throw new ApiError(404, 'Plan request not found.')
    if (request.status !== 'pending') throw new ApiError(409, `This request is already ${request.status}.`)
    const plan = (await this.store.list()).find(row => row.id === request.planId)
    if (!plan) throw new ApiError(422, 'The requested plan was deleted. Reject this request instead.')
    const paid = input.paidAmount ?? 0
    if (paid > 0 && !input.paymentMode) throw new ApiError(422, 'Choose how the payment was received.')
    if (paid > 0 && input.paymentMode !== 1 && !input.referenceNumber) throw new ApiError(422, 'Enter the payment reference number.')
    const zone = validTimeZone(await store.clientZone(request.clientId)) ?? DEFAULT_TIME_ZONE
    const term = planTerm(businessCalendarDay(this.clock(), zone))
    const payment = paid > 0 ? { amount: paid, mode: input.paymentMode!, reference: input.referenceNumber, date: input.paymentDate ? calendarDate(input.paymentDate) : term.startsOn } : null
    if (!await store.approve({ id, adminId, plan, ...term, amount: input.amount ?? rupees(plan.offerPrice * 12), payment, reviewNote: input.reviewNote })) throw new ApiError(409, 'This request is no longer pending.')
    return this.requestView((await store.find(id))!, true)
  }

  async reject(id: bigint, raw: unknown, adminId: bigint) {
    const parsed = rejectSchema.safeParse(raw ?? {})
    if (!parsed.success) throw new ApiError(422, parsed.error.issues[0]?.message ?? 'Invalid note.')
    const store = this.requests()
    if (!await store.reject(id, adminId, parsed.data.reviewNote)) throw new ApiError(await store.find(id) ? 409 : 404, await store.find(id) ? 'This request is no longer pending.' : 'Plan request not found.')
    return this.requestView((await store.find(id))!, true)
  }

  // Whether the store may use the module now: its plan includes it, or the free trial is running.
  async hasModule(account: Account, module: PlanModule) {
    if (this.trialOf(account).active) return true
    return Boolean((await this.planOf(account))?.modules.includes(module))
  }

  // Names of the active plans that include the module (e.g. ['Premium']).
  async plansWith(module: PlanModule) {
    return (await this.plans()).filter(plan => plan.active && plan.modules.includes(module)).map(plan => plan.name)
  }

  async requireModule(account: Account, module: PlanModule) {
    if (await this.hasModule(account, module)) return
    const plan = await this.planOf(account)
    const upgrades = await this.plansWith(module)
    const where = upgrades.length ? ` It is included in the ${upgrades.join(' and ')} plan${upgrades.length > 1 ? 's' : ''}.` : ''
    const label = PLAN_MODULES[module].toLowerCase()
    throw new ApiError(403, plan
      ? `The ${label} is not part of your ${plan.name} plan.${where} Contact ZenxPOS to upgrade.`
      : `The ${label} needs a subscription plan.${where} Choose a plan or start your free trial.`, { code: 'PLAN_UPGRADE_REQUIRED', module })
  }

  // Store app: the primary admin starts the store's one free trial of the paid modules.
  async startTrial(account: Account) {
    if (account.user.isAdmin !== 1) throw new ApiError(403, "Only the store's primary admin can start the free trial.")
    const status = await this.current(account)
    if (status.trial.used) throw new ApiError(409, status.trial.active ? 'Your free trial is already running.' : 'Your store has already used its free trial.')
    if (!status.locked.length) throw new ApiError(409, 'Your plan already includes every module.')
    const endsAt = new Date(this.now() + TRIAL_HOURS * 3_600_000)
    if (!await this.requests().startTrial(account.client.id, endsAt)) throw new ApiError(409, 'Your store has already used its free trial.')
    const zone = validTimeZone(account.client.timeZone) ?? DEFAULT_TIME_ZONE
    return { endsAt: zonedText(endsAt, zone), modules: status.locked }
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

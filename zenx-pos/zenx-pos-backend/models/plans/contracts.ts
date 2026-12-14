// Subscription plans (subscription_plans), managed in super admin.
// Prices are per month, in rupees. `modules` lists the paid modules the plan includes;
// a module missing from it is locked for stores on the plan.

// Paid modules a plan can include. Add a key here when another module becomes plan-based.
export const PLAN_MODULES = { purchase: 'Purchase module' } as const
export type PlanModule = keyof typeof PLAN_MODULES
export const isPlanModule = (value: unknown): value is PlanModule => typeof value === 'string' && Object.hasOwn(PLAN_MODULES, value)

export type Plan = {
  id: bigint; name: string; tagline: string | null; mrp: number; offerPrice: number
  modules: PlanModule[]; features: string[]; priceNote: string | null; sortOrder: number; active: boolean
  clients?: number
}
export type PlanInput = {
  name: string; tagline: string | null; mrp: number; offerPrice: number
  modules: PlanModule[]; features: string[]; priceNote: string | null; sortOrder: number; active: boolean
}

export interface PlanStore {
  // Every plan not deleted, active or not, in display order. withClients adds the store count.
  list(withClients?: boolean): Promise<Plan[]>
  find(id: bigint): Promise<Plan | null>
  create(input: PlanInput, adminId: bigint): Promise<Plan>
  update(id: bigint, input: PlanInput, adminId: bigint): Promise<Plan | null>
  // Soft delete; refused by the service while stores are on the plan.
  remove(id: bigint, adminId: bigint): Promise<boolean>
  clientPlanId(clientId: bigint): Promise<bigint | null>
}

// A plan is bought for 12 months at its offer price, plus the store's subscription GST.
export const PLAN_TERM_MONTHS = 12
const paise = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100
export type PlanPrice = { monthly: number; months: number; subtotal: number; gstPercent: number; gst: number; total: number }
export function planPrice(offerPrice: number, gstPercent: number): PlanPrice {
  const subtotal = paise(offerPrice * PLAN_TERM_MONTHS), gst = paise(subtotal * gstPercent / 100)
  return { monthly: offerPrice, months: PLAN_TERM_MONTHS, subtotal, gstPercent, gst, total: paise(subtotal + gst) }
}
// Splits an amount paid (GST included) into the subscription amount and its GST.
export function splitGst(total: number, gstPercent: number) {
  const subtotal = paise(total / (1 + gstPercent / 100))
  return { subtotal, gst: paise(total - subtotal) }
}

// How plans appear on the website and in the app (platform_settings plan_price_display):
// show: with prices; contact: without prices, "Contact us for pricing"; hidden: not shown.
export const PLAN_DISPLAYS = ['show', 'contact', 'hidden'] as const
export type PlanDisplay = typeof PLAN_DISPLAYS[number]
export const planDisplay = (value: unknown): PlanDisplay => PLAN_DISPLAYS.includes(value as PlanDisplay) ? value as PlanDisplay : 'show'

// A store's request to start or change its plan (plan_requests), sent from the app and
// approved in super admin. A store has at most one pending request.
export type PlanRequestStatus = 'pending' | 'approved' | 'rejected' | 'cancelled'
export type PlanRequest = {
  id: bigint; clientId: bigint; planId: bigint; currentPlanId: bigint | null; status: PlanRequestStatus
  note: string | null; reviewNote: string | null; requestedBy: bigint; reviewedBy: bigint | null; reviewedAt: Date | null
  startsOn: Date | null; endsOn: Date | null; createdAt: Date | null
  // Filled in for super admin lists.
  businessName?: string; mobile?: string | null; requestedByName?: string | null
}
export type PlanPayment = { amount: number; mode: number; reference: string | null; date: Date }
export type PlanApproval = {
  id: bigint; adminId: bigint; plan: Plan; startsOn: Date; endsOn: Date
  // Subscription amount for the 12 months (offer price x 12); the store's subscription GST is kept.
  amount: number; payment: PlanPayment | null; reviewNote: string | null
}

export interface PlanRequestStore {
  pending(clientId: bigint): Promise<PlanRequest | null>
  // Cancels the store's other pending request in the same transaction.
  create(input: { clientId: bigint; planId: bigint; currentPlanId: bigint | null; userId: bigint; note: string | null }): Promise<PlanRequest>
  cancel(clientId: bigint, userId: bigint): Promise<boolean>
  find(id: bigint): Promise<PlanRequest | null>
  list(status: PlanRequestStatus | undefined, page: number, perPage: number): Promise<{ rows: PlanRequest[]; total: number; pending: number }>
  clientZone(clientId: bigint): Promise<string | null>
  // Moves the store to the plan from startsOn to endsOn and records the payment, if any.
  // False when the request is no longer pending.
  approve(input: PlanApproval): Promise<boolean>
  reject(id: bigint, adminId: bigint, reviewNote: string | null): Promise<boolean>
  // Starts the store's one free trial (users.plan_trial_ends_at). False when it was already used.
  startTrial(clientId: bigint, endsAt: Date): Promise<boolean>
}

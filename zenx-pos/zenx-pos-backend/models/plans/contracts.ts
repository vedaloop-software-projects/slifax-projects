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

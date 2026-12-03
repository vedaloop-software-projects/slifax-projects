import type { PrismaClient } from '@prisma/client'
import { isPlanModule, type Plan, type PlanInput, type PlanStore } from './contracts.ts'

type Row = {
  id: bigint; plan_name: string; tagline: string | null; mrp: unknown; offer_price: unknown; modules: unknown
  features: string | null; price_note: string | null; sort_order: number; status: number
}

const toPlan = (row: Row): Plan => ({
  id: row.id, name: row.plan_name, tagline: row.tagline, mrp: Number(row.mrp), offerPrice: Number(row.offer_price),
  modules: Array.isArray(row.modules) ? row.modules.filter(isPlanModule) : [],
  features: (row.features ?? '').split('\n').map(line => line.trim()).filter(Boolean),
  priceNote: row.price_note, sortOrder: row.sort_order, active: row.status === 1,
})

const columns = (input: PlanInput) => ({
  plan_name: input.name, tagline: input.tagline, mrp: input.mrp, offer_price: input.offerPrice, modules: input.modules,
  features: input.features.join('\n') || null, price_note: input.priceNote, sort_order: input.sortOrder, status: input.active ? 1 : 0,
})

export class PrismaPlanStore implements PlanStore {
  private readonly prisma: PrismaClient
  constructor(prisma: PrismaClient) { this.prisma = prisma }

  async list(withClients = false) {
    const rows = await this.prisma.subscriptionPlans.findMany({ where: { trash: 0 }, orderBy: [{ sort_order: 'asc' }, { id: 'asc' }] })
    const plans = rows.map(toPlan)
    if (!withClients || !plans.length) return plans
    const counts = await this.prisma.users.groupBy({ by: ['plan_id'], where: { trash: 0, plan_id: { in: plans.map(plan => plan.id) } }, _count: { _all: true } })
    const byPlan = new Map(counts.map(row => [row.plan_id, row._count._all]))
    return plans.map(plan => ({ ...plan, clients: byPlan.get(plan.id) ?? 0 }))
  }

  async find(id: bigint) {
    const row = await this.prisma.subscriptionPlans.findFirst({ where: { id, trash: 0 } })
    return row ? toPlan(row) : null
  }

  async create(input: PlanInput, adminId: bigint) {
    const now = new Date()
    return toPlan(await this.prisma.subscriptionPlans.create({ data: { ...columns(input), trash: 0, created_by: adminId, updated_by: adminId, created_at: now, updated_at: now } }))
  }

  async update(id: bigint, input: PlanInput, adminId: bigint) {
    const result = await this.prisma.subscriptionPlans.updateMany({ where: { id, trash: 0 }, data: { ...columns(input), updated_by: adminId, updated_at: new Date() } })
    return result.count ? this.find(id) : null
  }

  async remove(id: bigint, adminId: bigint) {
    const result = await this.prisma.subscriptionPlans.updateMany({ where: { id, trash: 0 }, data: { trash: 1, status: 0, updated_by: adminId, updated_at: new Date() } })
    return result.count > 0
  }

  async clientPlanId(clientId: bigint) {
    const row = await this.prisma.users.findFirst({ where: { id: clientId }, select: { plan_id: true } })
    return row?.plan_id ?? null
  }
}

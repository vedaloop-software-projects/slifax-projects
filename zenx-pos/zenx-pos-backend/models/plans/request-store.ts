import type { PrismaClient } from '@prisma/client'
import type { PlanApproval, PlanRequest, PlanRequestStatus, PlanRequestStore } from './contracts.ts'

type Row = {
  id: bigint; client_id: bigint; plan_id: bigint; current_plan_id: bigint | null; status: string; note: string | null; review_note: string | null
  requested_by: bigint; reviewed_by: bigint | null; reviewed_at: Date | null; starts_on: Date | null; ends_on: Date | null; created_at: Date | null
}
const money = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100
const toRequest = (row: Row): PlanRequest => ({
  id: row.id, clientId: row.client_id, planId: row.plan_id, currentPlanId: row.current_plan_id, status: row.status as PlanRequestStatus,
  note: row.note, reviewNote: row.review_note, requestedBy: row.requested_by, reviewedBy: row.reviewed_by, reviewedAt: row.reviewed_at,
  startsOn: row.starts_on, endsOn: row.ends_on, createdAt: row.created_at,
})

export class PrismaPlanRequestStore implements PlanRequestStore {
  private readonly prisma: PrismaClient
  constructor(prisma: PrismaClient) { this.prisma = prisma }

  async pending(clientId: bigint) {
    const row = await this.prisma.planRequests.findFirst({ where: { client_id: clientId, status: 'pending' }, orderBy: { id: 'desc' } })
    return row ? toRequest(row) : null
  }

  async create(input: { clientId: bigint; planId: bigint; currentPlanId: bigint | null; userId: bigint; note: string | null }) {
    const now = new Date()
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${input.clientId} FOR UPDATE`
      await tx.planRequests.updateMany({ where: { client_id: input.clientId, status: 'pending' }, data: { status: 'cancelled', updated_at: now } })
      return toRequest(await tx.planRequests.create({ data: { client_id: input.clientId, plan_id: input.planId, current_plan_id: input.currentPlanId, status: 'pending', note: input.note, requested_by: input.userId, created_at: now, updated_at: now } }))
    })
  }

  async cancel(clientId: bigint, _userId: bigint) {
    return (await this.prisma.planRequests.updateMany({ where: { client_id: clientId, status: 'pending' }, data: { status: 'cancelled', updated_at: new Date() } })).count > 0
  }

  async find(id: bigint) {
    const row = await this.prisma.planRequests.findUnique({ where: { id } })
    return row ? toRequest(row) : null
  }

  async list(status: PlanRequestStatus | undefined, page: number, perPage: number) {
    const where = status ? { status } : {}
    const [rows, total, pending] = await Promise.all([
      this.prisma.planRequests.findMany({ where, orderBy: { id: 'desc' }, skip: (page - 1) * perPage, take: perPage }),
      this.prisma.planRequests.count({ where }),
      this.prisma.planRequests.count({ where: { status: 'pending' } }),
    ])
    const clientIds = [...new Set(rows.map(row => row.client_id))], userIds = [...new Set(rows.map(row => row.requested_by))]
    const [clients, users] = await Promise.all([
      clientIds.length ? this.prisma.users.findMany({ where: { id: { in: clientIds } }, select: { id: true, business_name: true, mobile: true } }) : [],
      userIds.length ? this.prisma.clientUsers.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [],
    ])
    const clientMap = new Map(clients.map(client => [client.id, client])), userMap = new Map(users.map(user => [user.id, user.name]))
    return { total, pending, rows: rows.map(row => ({ ...toRequest(row), businessName: clientMap.get(row.client_id)?.business_name ?? 'Deleted client', mobile: clientMap.get(row.client_id)?.mobile ?? null, requestedByName: userMap.get(row.requested_by) ?? null })) }
  }

  async clientZone(clientId: bigint) {
    return (await this.prisma.users.findFirst({ where: { id: clientId }, select: { time_zone: true } }))?.time_zone ?? null
  }

  async approve(input: PlanApproval) {
    const now = new Date(), adminId = Number(input.adminId)
    return this.prisma.$transaction(async tx => {
      const request = await tx.planRequests.findUnique({ where: { id: input.id } })
      if (!request || request.status !== 'pending') return false
      const client = await tx.users.findFirst({ where: { id: request.client_id, trash: 0 } })
      if (!client) return false
      const gstValue = money(input.amount * client.subscription_gst / 100)
      await tx.users.update({ where: { id: client.id }, data: {
        plan_id: input.plan.id, start_date: input.startsOn, end_date: input.endsOn, subscription_duration: 3,
        subscription_amount: input.amount, subscription_discount_type: 0, subscription_discount_value: 0,
        subscription_gst_value: gstValue, subscription_final_amount: money(input.amount + gstValue),
        paid_amount: input.payment?.amount ?? 0, updated_by: adminId, updated_at: now,
      } })
      if (input.payment) await tx.clientPayments.create({ data: { client_id: client.id, paid_amount: input.payment.amount, payment_mode: input.payment.mode, reference_number: input.payment.reference, payment_date: input.payment.date, payment_type: 2, subscription_duration: 3, created_by: adminId, updated_by: adminId, created_at: now, updated_at: now } })
      await tx.planRequests.update({ where: { id: input.id }, data: { status: 'approved', review_note: input.reviewNote, reviewed_by: input.adminId, reviewed_at: now, starts_on: input.startsOn, ends_on: input.endsOn, updated_at: now } })
      return true
    })
  }

  async reject(id: bigint, adminId: bigint, reviewNote: string | null) {
    const now = new Date()
    return (await this.prisma.planRequests.updateMany({ where: { id, status: 'pending' }, data: { status: 'rejected', review_note: reviewNote, reviewed_by: adminId, reviewed_at: now, updated_at: now } })).count > 0
  }

  async startTrial(clientId: bigint, endsAt: Date) {
    return (await this.prisma.users.updateMany({ where: { id: clientId, plan_trial_ends_at: null }, data: { plan_trial_ends_at: endsAt } })).count > 0
  }
}

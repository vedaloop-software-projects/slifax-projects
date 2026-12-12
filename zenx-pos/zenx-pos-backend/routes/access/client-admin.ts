import { Router, type RequestHandler, type Response } from 'express'
import type { PrismaClient } from '@prisma/client'
import { z } from 'zod'
import type { AdminIdentity, AdminStore } from '../../models/admin/contracts.ts'
import { loadClientPurchaseLimit, PURCHASE_AREAS, saveClientPurchaseLimit, type PurchaseArea, type PurchaseGrant } from '../../models/access/purchase.ts'
import { cookieValue, readAdminSession } from '../admin/session.ts'
import { ApiError } from '../auth/service.ts'

// Super admin: which purchase screens a store may use, with view / add / edit for each.
// The store's roles (Access Levels → Purchase) and its admin get at most this. The store's
// plan still decides whether Purchase opens at all. <ADMIN_PATH>/client/:id/purchase

const bit = z.union([z.literal(0), z.literal(1), z.boolean()]).transform(value => (value === true || value === 1 ? 1 : 0))
const saveSchema = z.object({
  areas: z.array(z.object({ key: z.string(), view: bit, add: bit, edit: bit })).max(PURCHASE_AREAS.length),
}).superRefine((value, context) => {
  const keys = value.areas.map(area => area.key)
  if (keys.some(key => !PURCHASE_AREAS.some(area => area.key === key))) context.addIssue({ code: 'custom', message: 'Unknown purchase screen.' })
  if (new Set(keys).size !== keys.length) context.addIssue({ code: 'custom', message: 'A purchase screen is listed twice.' })
})

export class ClientPurchaseAdminService {
  private readonly prisma: PrismaClient
  private readonly clock: () => Date
  constructor(prisma: PrismaClient, clock: () => Date = () => new Date()) { this.prisma = prisma; this.clock = clock }

  async settings(clientId: bigint) {
    const client = await this.prisma.users.findFirst({ where: { id: clientId, trash: 0 }, select: { plan_id: true, plan_trial_ends_at: true } })
    if (!client) throw new ApiError(404, 'Client not found.')
    const [limit, rows, plan] = await Promise.all([
      loadClientPurchaseLimit(this.prisma, clientId),
      this.prisma.clientPurchaseAccess.count({ where: { client_id: clientId } }),
      client.plan_id ? this.prisma.subscriptionPlans.findFirst({ where: { id: client.plan_id, trash: 0 }, select: { plan_name: true, modules: true } }) : null,
    ])
    const modules = Array.isArray(plan?.modules) ? plan.modules : []
    const now = this.clock()
    return {
      // custom: false while the store has never been limited (every screen open).
      custom: rows > 0,
      plan: { name: plan?.plan_name ?? null, includesPurchase: modules.includes('purchase'), trialActive: Boolean(client.plan_trial_ends_at && client.plan_trial_ends_at > now) },
      areas: PURCHASE_AREAS.map(area => ({ key: area.key, name: area.name, ...limit[area.key] })),
    }
  }

  async save(clientId: bigint, body: unknown, adminId: bigint) {
    const parsed = saveSchema.safeParse(body)
    if (!parsed.success) throw new ApiError(422, parsed.error.issues[0]?.message ?? 'Check the purchase screens.')
    const exists = await this.prisma.users.count({ where: { id: clientId, trash: 0 } })
    if (!exists) throw new ApiError(404, 'Client not found.')
    // Screens left out of the request are switched off.
    const sent = new Map(parsed.data.areas.map(area => [area.key, area]))
    const limit = Object.fromEntries(PURCHASE_AREAS.map(area => {
      const value = sent.get(area.key)
      return [area.key, value ? { view: value.view, add: value.add, edit: value.edit } : { view: 0, add: 0, edit: 0 }]
    })) as Record<PurchaseArea, PurchaseGrant>
    await this.prisma.$transaction(transaction => saveClientPurchaseLimit(transaction, clientId, limit, adminId, this.clock()))
    return this.settings(clientId)
  }
}

const wrap = (handler: RequestHandler): RequestHandler => (request, response, next) => { Promise.resolve(handler(request, response, next)).catch(next) }
const parameter = (value: unknown) => Array.isArray(value) ? String(value[0] ?? '') : String(value ?? '')
const ok = (response: Response, message: string, data: unknown) => { response.set('Cache-Control', 'no-store'); response.status(200).json({ success: true, message, data }) }

export function createClientPurchaseAdminRouter(admins: { store: Pick<AdminStore, 'findAdminById'> }, service: ClientPurchaseAdminService, secret: string, rawPath = '/admin') {
  const router = Router(), path = '/' + rawPath.replace(/^\/+|\/+$/g, '')
  const auth: RequestHandler = (request, response, next) => { void (async () => {
    const session = readAdminSession(cookieValue(request.headers.cookie, 'zenx_admin'), secret), admin = session && await admins.store.findAdminById(session.adminId)
    if (!session || !admin || admin.status !== 1) throw new ApiError(401, 'Admin authentication required.')
    response.locals.admin = admin as AdminIdentity; next()
  })().catch(next) }
  const actor = (response: Response) => (response.locals.admin as AdminIdentity).id
  const client = (raw: unknown) => { const value = parameter(raw); if (!/^[1-9]\d*$/.test(value)) throw new ApiError(422, 'Invalid client id.'); return BigInt(value) }
  router.get(path + '/client/:id/purchase', auth, wrap(async (request, response) => { ok(response, 'Purchase access fetched.', await service.settings(client(request.params.id))) }))
  router.post(path + '/client/:id/purchase', auth, wrap(async (request, response) => { ok(response, 'Purchase access saved.', await service.save(client(request.params.id), request.body, actor(response))) }))
  router.use((error: unknown, _request: unknown, response: Response, next: (error: unknown) => void) => {
    if (error instanceof ApiError) { response.status(error.status).json({ errors: error.message }); return }
    next(error)
  })
  return router
}

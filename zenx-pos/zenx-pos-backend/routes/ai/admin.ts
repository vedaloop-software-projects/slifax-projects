import { Router, type RequestHandler, type Response } from 'express'
import type { PrismaClient } from '@prisma/client'
import { z } from 'zod'
import type { AdminIdentity, AdminStore } from '../../models/admin/contracts.ts'
import { AI_FEATURES, defaultAiDailyCredits, isAiFeature } from '../../models/ai/credits.ts'
import { businessCalendarDay, validTimeZone, DEFAULT_TIME_ZONE } from '../../models/system/business-time.ts'
import { cookieValue, readAdminSession } from '../admin/session.ts'
import { ApiError } from '../auth/service.ts'

// Super admin: a store's ZenxPOS AI switch, credits per day and recent use.
// <ADMIN_PATH>/client/:id/ai

const DAY = 86_400_000
const RECENT_DAYS = 7
const iso = (date: Date) => date.toISOString().slice(0, 10)
const settingsSchema = z.object({
  enabled: z.boolean({ message: 'Choose whether ZenxPOS AI is on.' }),
  // null: the platform default.
  dailyCredits: z.union([z.null(), z.coerce.number().int('AI credits must be a whole number.').min(0, 'AI credits cannot be negative.').max(10_000, 'At most 10,000 AI credits a day.')]),
})

export class ClientAiAdminService {
  private readonly prisma: PrismaClient
  private readonly clock: () => Date
  constructor(prisma: PrismaClient, clock: () => Date = () => new Date()) { this.prisma = prisma; this.clock = clock }

  async settings(clientId: bigint) {
    const client = await this.prisma.users.findFirst({ where: { id: clientId, trash: 0 }, select: { ai_enabled: true, ai_daily_credits: true, time_zone: true } })
    if (!client) throw new ApiError(404, 'Client not found.')
    // Days are the store's business days, in its own time zone.
    const today = businessCalendarDay(this.clock(), validTimeZone(client.time_zone) ?? DEFAULT_TIME_ZONE)
    const from = new Date(today.getTime() - (RECENT_DAYS - 1) * DAY)
    const [defaultDailyCredits, todayRows, dayRows] = await Promise.all([
      defaultAiDailyCredits(this.prisma),
      this.prisma.aiUsage.groupBy({ by: ['feature'], where: { client_id: clientId, usage_date: today }, _count: { _all: true }, _sum: { credits: true } }),
      this.prisma.aiUsage.groupBy({ by: ['usage_date'], where: { client_id: clientId, usage_date: { gte: from, lte: today } }, _count: { _all: true }, _sum: { credits: true } }),
    ])
    const enabled = client.ai_enabled === 1
    const effectiveDailyCredits = enabled ? client.ai_daily_credits ?? defaultDailyCredits : 0
    const used = todayRows.reduce((sum, row) => sum + (row._sum.credits ?? 0), 0)
    const byDay = new Map(dayRows.map(row => [iso(row.usage_date), { runs: row._count._all, credits: row._sum.credits ?? 0 }]))
    return {
      enabled, dailyCredits: client.ai_daily_credits, defaultDailyCredits, effectiveDailyCredits,
      today: {
        day: iso(today), used, left: Math.max(0, effectiveDailyCredits - used),
        usage: todayRows.map(row => ({ feature: row.feature, label: isAiFeature(row.feature) ? AI_FEATURES[row.feature].label : row.feature, runs: row._count._all, credits: row._sum.credits ?? 0 })).sort((a, b) => b.credits - a.credits),
      },
      recent: Array.from({ length: RECENT_DAYS }, (_unused, index) => {
        const day = iso(new Date(today.getTime() - index * DAY))
        return { day, ...(byDay.get(day) ?? { runs: 0, credits: 0 }) }
      }),
    }
  }

  async save(clientId: bigint, body: unknown) {
    const parsed = settingsSchema.safeParse(body)
    if (!parsed.success) throw new ApiError(422, parsed.error.issues[0]?.message ?? 'Check the ZenxPOS AI settings.')
    const updated = await this.prisma.users.updateMany({ where: { id: clientId, trash: 0 }, data: { ai_enabled: parsed.data.enabled ? 1 : 0, ai_daily_credits: parsed.data.dailyCredits, updated_at: this.clock() } })
    if (updated.count === 0) throw new ApiError(404, 'Client not found.')
    return this.settings(clientId)
  }
}

const wrap = (handler: RequestHandler): RequestHandler => (request, response, next) => { Promise.resolve(handler(request, response, next)).catch(next) }
const parameter = (value: unknown) => Array.isArray(value) ? String(value[0] ?? '') : String(value ?? '')
const ok = (response: Response, message: string, data: unknown) => { response.set('Cache-Control', 'no-store'); response.status(200).json({ success: true, message, data }) }

export function createClientAiAdminRouter(admins: { store: Pick<AdminStore, 'findAdminById'> }, service: ClientAiAdminService, secret: string, rawPath = '/admin') {
  const router = Router(), path = '/' + rawPath.replace(/^\/+|\/+$/g, '')
  const auth: RequestHandler = (request, response, next) => { void (async () => {
    const session = readAdminSession(cookieValue(request.headers.cookie, 'zenx_admin'), secret), admin = session && await admins.store.findAdminById(session.adminId)
    if (!session || !admin || admin.status !== 1) throw new ApiError(401, 'Admin authentication required.')
    response.locals.admin = admin as AdminIdentity; next()
  })().catch(next) }
  const client = (raw: unknown) => { const value = parameter(raw); if (!/^[1-9]\d*$/.test(value)) throw new ApiError(422, 'Invalid client id.'); return BigInt(value) }
  router.get(path + '/client/:id/ai', auth, wrap(async (request, response) => { ok(response, 'ZenxPOS AI settings fetched.', await service.settings(client(request.params.id))) }))
  router.post(path + '/client/:id/ai', auth, wrap(async (request, response) => { ok(response, 'ZenxPOS AI settings saved.', await service.save(client(request.params.id), request.body)) }))
  router.use((error: unknown, _request: unknown, response: Response, next: (error: unknown) => void) => {
    if (error instanceof ApiError) { response.status(error.status).json({ errors: error.message }); return }
    next(error)
  })
  return router
}

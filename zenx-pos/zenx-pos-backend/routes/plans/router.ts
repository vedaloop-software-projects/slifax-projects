import { Router, type RequestHandler, type Response } from 'express'
import { authenticate, type AuthenticatedLocals } from '../../middlewares/auth/authenticate.ts'
import type { AdminIdentity, AdminStore } from '../../models/admin/contracts.ts'
import type { PlanModule } from '../../models/plans/contracts.ts'
import { cookieValue, readAdminSession } from '../admin/session.ts'
import { ApiError, type AuthService } from '../auth/service.ts'
import type { PlanService } from './service.ts'

const wrap = (handler: RequestHandler): RequestHandler => (request, response, next) => { Promise.resolve(handler(request, response, next)).catch(next) }
const errors = (error: unknown, _request: unknown, response: Response, next: (error: unknown) => void) => {
  if (error instanceof ApiError) { response.status(error.status).json({ errors: error.message, ...(error.details === undefined ? {} : { data: error.details }) }); return }
  next(error)
}
const planId = (raw: string | string[] | undefined) => { const value = Array.isArray(raw) ? raw[0] : raw; if (!value || !/^[1-9]\d{0,18}$/.test(value)) throw new ApiError(422, 'Invalid plan id.'); return BigInt(value) }

// Website and store app: /api/plans (public) and /api/plans/current (signed in).
export function createPlanRouter(auth: AuthService, plans: PlanService) {
  const router = Router()
  router.get('/plans', wrap(async (_request, response) => {
    response.set('Cache-Control', 'public, max-age=300').json({ success: true, message: 'Plans fetched.', data: await plans.offered() })
  }))
  router.get('/plans/current', authenticate(auth), wrap(async (_request, response) => {
    response.set('Cache-Control', 'no-store').json({ success: true, message: 'Plan fetched.', data: await plans.current((response.locals as AuthenticatedLocals).account) })
  }))
  router.use(errors)
  return router
}

// Locks a module's routes for stores whose plan does not include it (403, code PLAN_UPGRADE_REQUIRED).
// Runs after authenticate, which puts the account on response.locals.
export const requirePlanModule = (plans: PlanService, module: PlanModule): RequestHandler => (_request, response, next) => {
  plans.requireModule((response.locals as AuthenticatedLocals).account, module).then(() => next(), next)
}

// Super admin: /admin/plans.
export function createPlanAdminRouter(admins: { store: Pick<AdminStore, 'findAdminById'> }, plans: PlanService, secret: string, rawPath = '/admin') {
  const router = Router(), path = '/' + rawPath.replace(/^\/+|\/+$/g, '') + '/plans'
  const auth: RequestHandler = (request, response, next) => { void (async () => {
    const session = readAdminSession(cookieValue(request.headers.cookie, 'zenx_admin'), secret)
    const admin = session && await admins.store.findAdminById(session.adminId)
    if (!session || !admin || admin.status !== 1) throw new ApiError(401, 'Admin authentication required.')
    response.locals.admin = admin
    response.set('Cache-Control', 'no-store')
    next()
  })().catch(next) }
  const actor = (response: Response) => (response.locals.admin as AdminIdentity).id
  router.get(path, auth, wrap(async (_request, response) => { response.json({ success: true, data: await plans.adminList() }) }))
  router.post(path, auth, wrap(async (request, response) => { response.status(201).json({ success: true, message: 'Plan added.', data: await plans.create(request.body, actor(response)) }) }))
  router.put(path + '/:id', auth, wrap(async (request, response) => { response.json({ success: true, message: 'Plan saved.', data: await plans.update(planId(request.params.id), request.body, actor(response)) }) }))
  router.delete(path + '/:id', auth, wrap(async (request, response) => { await plans.remove(planId(request.params.id), actor(response)); response.json({ success: true, message: 'Plan deleted.' }) }))
  router.use(path, errors)
  return router
}

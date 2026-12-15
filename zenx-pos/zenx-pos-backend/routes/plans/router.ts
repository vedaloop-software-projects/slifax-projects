import { Router, type RequestHandler, type Response } from 'express'
import { authenticate, type AuthenticatedLocals } from '../../middlewares/auth/authenticate.ts'
import type { AdminIdentity, AdminStore } from '../../models/admin/contracts.ts'
import type { PlanModule } from '../../models/plans/contracts.ts'
import { cookieValue, readAdminSession } from '../admin/session.ts'
import { ApiError, isRestaurantBusinessType, RESTAURANT_ACCOUNT_MESSAGE, type AuthService } from '../auth/service.ts'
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
  const account = (response: Response) => (response.locals as AuthenticatedLocals).account
  // display: show, contact (no prices: "Contact us for pricing") or hidden (no plans).
  router.get('/plans', wrap(async (_request, response) => {
    const { display, plans: list } = await plans.catalog()
    response.set('Cache-Control', 'public, max-age=300').json({ success: true, message: 'Plans fetched.', data: list, display })
  }))
  router.get('/plans/current', authenticate(auth), wrap(async (request, response) => {
    // Only the retail app asks for the current plan, so a restaurant account asking for it is
    // signed in to the retail app (builds that send no app name at login): end that session.
    // The retail app treats the 401 as signed out and shows the message on Login.
    if (isRestaurantBusinessType(account(response).businessType) && request.query.app !== 'restaurant') {
      await auth.logout(account(response))
      throw new ApiError(401, RESTAURANT_ACCOUNT_MESSAGE, { code: 'WRONG_APP', app: 'restaurant' })
    }
    response.set('Cache-Control', 'no-store').json({ success: true, message: 'Plan fetched.', data: await plans.overview(account(response)) })
  }))
  router.post('/plans/request', authenticate(auth), wrap(async (request, response) => {
    response.status(201).json({ success: true, message: 'Request sent. ZenxPOS will contact you to confirm the plan.', data: await plans.request(account(response), request.body) })
  }))
  router.post('/plans/trial', authenticate(auth), wrap(async (_request, response) => {
    const trial = await plans.startTrial(account(response))
    response.status(201).json({ success: true, message: `Your free trial has started. It ends on ${trial.endsAt}.`, data: trial })
  }))
  router.post('/plans/request/cancel', authenticate(auth), wrap(async (_request, response) => {
    await plans.cancelRequest(account(response))
    response.json({ success: true, message: 'Plan request cancelled.' })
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
  const base = '/' + rawPath.replace(/^\/+|\/+$/g, ''), router = Router(), path = base + '/plans', requests = base + '/plan-requests'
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
  router.get(requests, auth, wrap(async (request, response) => { response.json({ success: true, data: await plans.requestList(request.query.status, request.query.page) }) }))
  // Approving starts the plan today (store's time zone) for 12 months and records the payment, if any.
  router.post(requests + '/:id/approve', auth, wrap(async (request, response) => { response.json({ success: true, message: 'Plan approved. It starts today and runs 12 months.', data: await plans.approve(planId(request.params.id), request.body, actor(response)) }) }))
  router.post(requests + '/:id/reject', auth, wrap(async (request, response) => { response.json({ success: true, message: 'Request rejected.', data: await plans.reject(planId(request.params.id), request.body, actor(response)) }) }))
  router.use(path, errors)
  router.use(requests, errors)
  return router
}

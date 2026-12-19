import { Router, type Request, type RequestHandler, type Response } from 'express'
import { authenticate, type AuthenticatedLocals } from '../../middlewares/auth/authenticate.ts'
import type { PurchaseAccess } from '../../models/access/purchase.ts'
import type { Account } from '../../models/auth/contracts.ts'
import { PurchaseError } from '../../models/purchase/rules.ts'
import { ApiError, type AuthService } from '../auth/service.ts'
import { requirePlanModule } from '../plans/router.ts'
import type { PlanService } from '../plans/service.ts'
import { requirePurchaseAccess, type PurchaseRule } from '../purchase/access.ts'
import type { RiskEdgeService } from './service.ts'

const wrap = (handler: RequestHandler): RequestHandler => (request, response, next) => { Promise.resolve(handler(request, response, next)).catch(next) }
const account = (response: Response) => (response.locals as AuthenticatedLocals).account
const ok = (response: Response, message: string, data: unknown, status = 200) => { response.set('Cache-Control', 'no-store'); response.status(status).json({ success: true, message, data }) }
const idOf = (request: Request) => {
  const value = String(request.params.id ?? '')
  if (!/^[1-9]\d{0,18}$/.test(value)) throw new ApiError(422, 'Invalid id.')
  return BigInt(value)
}
const header = (request: Request, name: string) => { const value = request.headers[name]; return Array.isArray(value) ? value[0] : value }

// RiskEdge Invoice Vision.
//   POST /api/integrations/riskedge/launch   app: one-time sign-in link for this cashier (GRN add access)
//   POST /api/integrations/riskedge/webhook  RiskEdge: one exported bill, signed (no login)
//   GET  /api/purchase/imports[?status=]     bills received from Invoice Vision (GRN view)
//   GET  /api/purchase/imports/:id           one bill, with the GRN form's starting values
//   POST /api/purchase/imports/:id/grn       save the reviewed bill as a GRN (GRN add)
//   POST /api/purchase/imports/:id/discard   delete a bill that is not a GRN yet (GRN edit)
export function createRiskEdgeRouter(auth: AuthService, service: RiskEdgeService, plans?: PlanService, access?: (account: Account) => Promise<PurchaseAccess>) {
  const router = Router(), base: RequestHandler[] = [authenticate(auth) as RequestHandler, ...(plans ? [requirePlanModule(plans, 'purchase')] : [])]
  const guard = (rule: PurchaseRule): RequestHandler[] => access ? [...base, requirePurchaseAccess(access, rule)] : base

  router.post('/integrations/riskedge/webhook', wrap(async (request, response) => {
    const reply = await service.receive((request as Request & { rawBody?: Buffer }).rawBody, {
      timestamp: header(request, 'x-riskedge-timestamp'), signature: header(request, 'x-riskedge-signature'), event: header(request, 'x-riskedge-event'),
    })
    response.set('Cache-Control', 'no-store').status(reply.status).json(reply.body)
  }))

  router.post('/integrations/riskedge/launch', guard({ areas: ['grn'], action: 'add' }), wrap(async (_request, response) => ok(response, 'Invoice Vision sign-in link created.', await service.launch(account(response)), 201)))
  router.get('/purchase/imports', guard({ areas: ['grn'], action: 'view' }), wrap(async (request, response) => ok(response, 'Invoice Vision bills fetched.', await service.list(account(response), request.query))))
  router.get('/purchase/imports/:id', guard({ areas: ['grn'], action: 'view' }), wrap(async (request, response) => ok(response, 'Invoice Vision bill fetched.', await service.get(account(response), idOf(request)))))
  router.post('/purchase/imports/:id/grn', guard({ areas: ['grn'], action: 'add' }), wrap(async (request, response) => ok(response, 'GRN saved from the Invoice Vision bill.', await service.createGrn(account(response), idOf(request), request.body), 201)))
  router.post('/purchase/imports/:id/discard', guard({ areas: ['grn'], action: 'edit' }), wrap(async (request, response) => ok(response, 'Invoice Vision bill deleted.', await service.discard(account(response), idOf(request)))))

  router.use((error: unknown, request: Request, response: Response, next: (error: unknown) => void) => {
    // RiskEdge reads { error: { code, message } } from the webhook, whatever went wrong.
    if (request.path === '/integrations/riskedge/webhook') { console.error('RiskEdge webhook failed:', error instanceof Error ? error.message : error); response.status(500).json({ error: { code: 'server_error', message: 'ZenxPOS could not save the bill. Try again.' } }); return }
    if (error instanceof ApiError) { response.status(error.status).json({ errors: error.message, ...(error.details === undefined ? {} : { data: error.details }) }); return }
    if (error instanceof PurchaseError) { response.status(error.status).json({ errors: error.message }); return }
    next(error)
  })
  return router
}

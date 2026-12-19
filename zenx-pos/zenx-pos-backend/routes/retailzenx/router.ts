import { Router, type Request, type RequestHandler, type Response } from 'express'
import type { AdminIdentity, AdminStore } from '../../models/admin/contracts.ts'
import { cookieValue, readAdminSession } from '../admin/session.ts'
import { ApiError } from '../auth/service.ts'
import type { RetailZenxService, SyncContext } from './service.ts'

const wrap = (handler: RequestHandler): RequestHandler => (request, response, next) => { Promise.resolve(handler(request, response, next)).catch(next) }
const ok = (response: Response, message: string, data: unknown) => { response.set('Cache-Control', 'no-store'); response.status(200).json({ success: true, message, data }) }
const parameter = (value: unknown) => Array.isArray(value) ? String(value[0] ?? '') : String(value ?? '')
const errors = (error: unknown, _request: Request, response: Response, next: (error: unknown) => void) => {
  if (error instanceof ApiError) { response.status(error.status).json({ errors: error.message }); return }
  next(error)
}

// RetailZenx (desktop POS) sync, called by RetailZenx with its store sync key:
//   GET  /api/retailzenx/v1/status
//   PUT  /api/retailzenx/v1/masters/:kind        categories, sub-categories, brands, taxes, units, sizes, colours, suppliers
//   PUT  /api/retailzenx/v1/products/:skuCode    one SkuMaster row with its PLUMaster rows
//   POST /api/retailzenx/v1/products/bulk        up to 500 products
//   GET  /api/retailzenx/v1/bills?cursor=&limit= ZenxPOS bills changed after the cursor
export function createRetailZenxRouter(service: RetailZenxService) {
  const router = Router()
  const guard: RequestHandler = (request, response, next) => {
    service.authenticate(parameter(request.headers.authorization)).then(context => { response.locals.retailzenx = context; next() }, next)
  }
  const context = (response: Response) => response.locals.retailzenx as SyncContext
  router.get('/retailzenx/v1/status', guard, wrap(async (_request, response) => ok(response, 'RetailZenx sync is ready.', service.status(context(response)))))
  router.put('/retailzenx/v1/masters/:kind', guard, wrap(async (request, response) => ok(response, 'Masters saved.', await service.masters(context(response), parameter(request.params.kind), request.body))))
  // Registered before :skuCode so "bulk" is never read as a SKU (it is a different method anyway).
  router.post('/retailzenx/v1/products/bulk', guard, wrap(async (request, response) => ok(response, 'Products saved.', await service.bulk(context(response), request.body))))
  router.put('/retailzenx/v1/products/:skuCode', guard, wrap(async (request, response) => ok(response, 'Product saved.', await service.product(context(response), parameter(request.params.skuCode), request.body))))
  router.get('/retailzenx/v1/bills', guard, wrap(async (request, response) => ok(response, 'Bills fetched.', await service.bills(context(response), request.query))))
  router.use(errors)
  return router
}

// Super admin: a store's RetailZenx sync switch, settings and key.
//   GET  <ADMIN_PATH>/client/:id/retailzenx
//   POST <ADMIN_PATH>/client/:id/retailzenx       { enabled, settings }
//   POST <ADMIN_PATH>/client/:id/retailzenx/key   { environment } -> the new key, shown once
export function createRetailZenxAdminRouter(admins: { store: Pick<AdminStore, 'findAdminById'> }, service: RetailZenxService, secret: string, rawPath = '/admin') {
  const router = Router(), path = '/' + rawPath.replace(/^\/+|\/+$/g, '')
  const auth: RequestHandler = (request, response, next) => { void (async () => {
    const session = readAdminSession(cookieValue(request.headers.cookie, 'zenx_admin'), secret), admin = session && await admins.store.findAdminById(session.adminId)
    if (!session || !admin || admin.status !== 1) throw new ApiError(401, 'Admin authentication required.')
    response.locals.admin = admin as AdminIdentity; next()
  })().catch(next) }
  const client = (raw: unknown) => { const value = parameter(raw); if (!/^[1-9]\d{0,18}$/.test(value)) throw new ApiError(422, 'Invalid client id.'); return BigInt(value) }
  const adminId = (response: Response) => (response.locals.admin as AdminIdentity).id
  router.get(path + '/client/:id/retailzenx', auth, wrap(async (request, response) => ok(response, 'RetailZenx settings fetched.', await service.adminView(client(request.params.id)))))
  router.post(path + '/client/:id/retailzenx', auth, wrap(async (request, response) => ok(response, 'RetailZenx settings saved.', await service.adminSave(client(request.params.id), adminId(response), request.body))))
  router.post(path + '/client/:id/retailzenx/key', auth, wrap(async (request, response) => ok(response, 'RetailZenx sync key generated. Copy it now: it is not shown again.', await service.generateKey(client(request.params.id), adminId(response), request.body))))
  router.use(errors)
  return router
}

import { Router, type RequestHandler, type Response } from 'express'
import { authenticateForRenewal, type AuthenticatedLocals } from '../../middlewares/auth/authenticate.ts'
import { ApiError, type AuthService } from '../auth/service.ts'
import type { SubscriptionService } from './service.ts'
import type { PlanService } from '../plans/service.ts'
import type { Account } from '../../models/auth/contracts.ts'
import { planPrice } from '../../models/plans/contracts.ts'

const wrap = (handler: RequestHandler): RequestHandler => (request, response, next) => { Promise.resolve(handler(request, response, next)).catch(next) }
const account = (response: Response) => (response.locals as AuthenticatedLocals).account
const invoiceId = (value: unknown) => {
  const text = Array.isArray(value) ? value[0] : value
  if (typeof text !== 'string' || !/^\d{1,15}$/.test(text)) throw new ApiError(422, 'Invalid invoice.')
  return BigInt(text)
}

// Uses the renewal guard so an expired client can still see and download its invoices.
// With plans, details also carry the store's plan, the plans on offer (prices per month,
// left out when super admin hides prices), any pending plan request, and the add-ons
// charged outside the plan (WhatsApp messages, ZenxPOS AI credits).
export type SubscriptionAddOns = { whatsapp: { enabled: boolean; freePerMonth: number; pricePerMessage: number } | null; ai: { creditsPerDay: number } | null }
export function createSubscriptionRouter(auth: AuthService, service: SubscriptionService, plans?: PlanService, addOns?: (current: Account) => Promise<SubscriptionAddOns>) {
  const router = Router(), guard = authenticateForRenewal(auth)
  const withPlans = async (current: ReturnType<typeof account>) => {
    const details = await service.details(current)
    const extras = addOns ? await addOns(current).catch(() => null) : null
    if (!plans) return { ...details, addOns: extras }
    const overview = await plans.overview(current)
    // What the store's plan costs now (super admin's offer price × 12 + the store's GST);
    // renewals and upgrades charge this. Null when prices are hidden or there is no plan.
    const price = overview.plan?.offerPrice != null ? planPrice(overview.plan.offerPrice, Number(details.plan.gstPercent) || 0) : null
    return { ...details, subscriptionPlan: overview.plan, planPrice: price, plans: overview.plans, planDisplay: overview.display, planRequest: overview.request, canRequestPlan: overview.canRequest, addOns: extras }
  }
  router.get('/subscription/details', guard, wrap(async (_request, response) => { response.json({ success: true, message: 'Subscription details fetched.', data: await withPlans(account(response)) }) }))
  router.get('/subscription/invoices/:id/pdf', guard, wrap(async (request, response) => {
    const { filename, content } = await service.invoicePdf(account(response), invoiceId(request.params.id))
    response.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${filename}"`, 'Cache-Control': 'no-store' }).send(content)
  }))
  router.post('/subscription/invoices/:id/email', guard, wrap(async (request, response) => { response.json({ success: true, message: 'Invoice emailed.', data: await service.emailInvoice(account(response), invoiceId(request.params.id)) }) }))
  router.use((error: unknown, _request: unknown, response: Response, next: (error: unknown) => void) => { if (error instanceof ApiError) { response.status(error.status).json({ errors: error.message }); return } next(error) })
  return router
}

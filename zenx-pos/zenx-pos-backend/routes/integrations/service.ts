import { z } from 'zod'
import type { Account } from '../../models/auth/contracts.ts'
import { CredentialVault } from '../../models/integrations/credential-vault.ts'
import type { IntegrationEnvironment, IntegrationStatus, IntegrationStore } from '../../models/integrations/contracts.ts'
import { ApiError } from '../auth/service.ts'
import { PineLabsGateway } from './pinelabs.ts'
import { CashfreeGateway } from './cashfree.ts'
import { randomUUID } from 'node:crypto'
import { planPrice, splitGst } from '../../models/plans/contracts.ts'
import { DEFAULT_TIME_ZONE, businessCalendarDay, validTimeZone } from '../../models/system/business-time.ts'
import { planTerm } from '../plans/service.ts'

const requestSchema = z.object({ notes: z.string().trim().max(1000).nullish() })
const configurationSchema = z.object({
  environment: z.enum(['sandbox', 'production']).default('sandbox'),
  credentials: z.record(z.string(), z.string().trim().min(1).max(2000)),
  publicConfig: z.record(z.string(), z.json()).default({}),
  notes: z.string().trim().max(1000).optional(),
})
const statusSchema = z.object({ status: z.enum(['in_review', 'rejected', 'disabled']), notes: z.string().trim().max(1000).optional() })
const checkoutSchema = z.object({ merchantOrderReference: z.string().trim().min(1).max(50).regex(/^[A-Za-z0-9_-]+$/), amountInPaise: z.number().int().positive().max(100_000_000), notes: z.string().trim().max(255).optional(), customer: z.object({ emailId: z.email().optional(), firstName: z.string().trim().max(100).optional(), lastName: z.string().trim().max(100).optional(), customerId: z.string().trim().max(100).optional(), mobileNumber: z.string().regex(/^\d{10,15}$/).optional() }).optional() })
const renewalVerifySchema = z.object({ orderId: z.string().trim().regex(/^REN_[A-Za-z0-9_-]{8,45}$/) }).strict()
const upgradeSchema = z.object({ planId: z.coerce.number({ error: 'Choose a plan.' }).int().positive('Choose a plan.').safe() })
// UPG_<plan id>_<client id>_<time>_<random>: the plan being bought travels in the order id.
const upgradeVerifySchema = z.object({ orderId: z.string().trim().regex(/^UPG_(\d{1,12})_[A-Za-z0-9_-]{8,40}$/) }).strict()
const DURATION_LABEL: Record<number, string> = { 1: 'Quarterly', 2: 'Half yearly', 3: 'Yearly' }
const dateText = (value: Date) => value.toISOString().slice(0, 10).split('-').reverse().join('-')

export type PlatformCashfreeConfig = {
  appId: string
  secretKey: string
  environment: IntegrationEnvironment
  returnUrl: string
}

export class IntegrationService {
  readonly store: IntegrationStore
  private readonly vault?: CredentialVault
  private readonly pineLabs: PineLabsGateway
  private readonly cashfree: CashfreeGateway
  private readonly platformCashfree?: PlatformCashfreeConfig
  private readonly clock: () => Date
  constructor(store: IntegrationStore, vault?: CredentialVault, pineLabs = new PineLabsGateway(), cashfree = new CashfreeGateway(), platformCashfree?: PlatformCashfreeConfig, clock: () => Date = () => new Date()) { this.store = store; this.vault = vault; this.pineLabs = pineLabs; this.cashfree = cashfree; this.platformCashfree = platformCashfree; this.clock = clock }

  list(account: Account) { return this.store.listForTenant(account.client.id) }

  async request(account: Account, providerCode: string, body: unknown) {
    const parsed = requestSchema.safeParse(body)
    if (!parsed.success || !/^[a-z0-9_-]{2,50}$/.test(providerCode)) throw new ApiError(422, 'Invalid integration request.')
    const result = await this.store.request(account.client.id, account.user.id, providerCode, parsed.data.notes ?? null)
    if (result === 'missing') throw new ApiError(404, 'Integration provider is not available.')
    return result
  }

  adminList(status?: string) { return this.store.listForAdmin(status) }

  async configure(requestId: bigint, adminId: bigint, body: unknown) {
    if (!this.vault) throw new ApiError(503, 'Integration credential encryption is not configured.')
    const parsed = configurationSchema.safeParse(body)
    if (!parsed.success) throw new ApiError(422, 'Invalid integration configuration.')
    const requests = await this.store.listForAdmin()
    const request = requests.find(row => row.requestId === requestId)
    if (!request) throw new ApiError(404, 'Integration request not found.')
    const allowed = new Set(request.credentialSchema.map(field => field.key))
    if (Object.keys(parsed.data.credentials).some(key => !allowed.has(key))) throw new ApiError(422, 'Configuration contains an unsupported credential field.')
    const missing = request.credentialSchema.filter(field => field.required && !parsed.data.credentials[field.key]).map(field => field.label)
    if (missing.length) throw new ApiError(422, `Missing required credentials: ${missing.join(', ')}.`)
    const encryptedCredentials = this.vault.encrypt(parsed.data.credentials, request.clientId, request.code)
    const result = await this.store.configure({ requestId, adminId, environment: parsed.data.environment as IntegrationEnvironment, encryptedCredentials, configuredFields: Object.keys(parsed.data.credentials).sort(), publicConfig: parsed.data.publicConfig, notes: parsed.data.notes ?? null })
    if (result === 'missing') throw new ApiError(404, 'Integration request not found.')
  }

  async updateStatus(requestId: bigint, adminId: bigint, body: unknown) {
    const parsed = statusSchema.safeParse(body)
    if (!parsed.success) throw new ApiError(422, 'Invalid integration status update.')
    const result = await this.store.updateRequest({ requestId, adminId, status: parsed.data.status as IntegrationStatus, notes: parsed.data.notes ?? null })
    if (result === 'missing') throw new ApiError(404, 'Integration request not found.')
  }

  async initialize(account: Account, providerCode: string) {
    const integration = await this.store.findActive(account.client.id, providerCode)
    const label = providerCode === 'pinelabs' ? 'Pine Labs' : providerCode === 'cashfree' ? 'Cashfree' : providerCode
    if (!integration) throw new ApiError(409, `${label} is not configured for this tenant. Open Settings > Integrations, request ${label}, and ask the technical team to add the required API credentials.`)
    if (!this.vault) throw new ApiError(503, 'Payment integration security is not configured on the server. Contact technical support.')
    const credentials = this.vault.decrypt(integration.encryptedCredentials, account.client.id, providerCode)
    return { provider: providerCode, environment: integration.environment, initialized: true, configuredFields: Object.keys(credentials).sort(), publicConfig: integration.publicConfig }
  }

  async createPineLabsCheckout(account: Account, body: unknown) {
    const parsed = checkoutSchema.safeParse(body)
    if (!parsed.success) throw new ApiError(422, 'Pine Labs payment details are incomplete. Verify the bill reference, amount, and customer details.')
    const integration = await this.store.findActive(account.client.id, 'pinelabs')
    if (!integration) throw new ApiError(409, 'Pine Labs is not configured for this tenant. Open Settings > Integrations, request Pine Labs, and ask the technical team to add the required API credentials.')
    if (!this.vault) throw new ApiError(503, 'Payment integration security is not configured on the server. Contact technical support.')
    const credentials = this.vault.decrypt(integration.encryptedCredentials, account.client.id, 'pinelabs')
    const config = integration.publicConfig && typeof integration.publicConfig === 'object' && !Array.isArray(integration.publicConfig) ? integration.publicConfig : {}
    const callbackUrl = typeof config.callbackUrl === 'string' ? config.callbackUrl : ''
    if (!/^https:\/\//i.test(callbackUrl)) throw new ApiError(409, 'Pine Labs callback URL is not configured.')
    const supported = new Set(['CARD', 'UPI', 'POINTS', 'NETBANKING', 'WALLET', 'CREDIT_EMI', 'DEBIT_EMI', 'BNPL'])
    const methods = Array.isArray(config.allowedPaymentMethods) ? config.allowedPaymentMethods.map(String).filter(value => supported.has(value)) : ['CARD', 'UPI']
    try { const checkout = await this.pineLabs.checkout(integration.environment, credentials, { ...parsed.data, callbackUrl, allowedPaymentMethods: methods.length ? methods : ['CARD', 'UPI'] }); await this.store.recordCheckout({ clientId: account.client.id, userId: account.user.id, providerCode: 'pinelabs', merchantReference: parsed.data.merchantOrderReference, externalOrderId: checkout.orderId, amountInPaise: parsed.data.amountInPaise, redirectUrl: checkout.redirectUrl }); return checkout }
    catch (error) { throw new ApiError(502, error instanceof Error ? error.message : 'Pine Labs is unavailable.') }
  }

  // What a renewal costs. A store on a subscription plan pays the plan's price from super admin
  // (offer price x 12 months + the store's subscription GST); older contracts keep their stored amount.
  private async quote(account: Account) {
    const quote = await this.store.renewalQuote(account.client.id)
    if (!quote) throw new ApiError(404, 'Subscription profile was not found.')
    if (quote.plan) {
      const price = planPrice(quote.plan.offerPrice, quote.gstPercent)
      if (price.total <= 0) throw new ApiError(409, `The ${quote.plan.name} plan has no price set. Contact ZenxPOS support.`)
      return { ...quote, amount: price.total, duration: 3, price: { planId: Number(quote.plan.id), planName: quote.plan.name, ...price } }
    }
    if (!Number.isFinite(quote.amount) || quote.amount <= 0 || ![1, 2, 3].includes(quote.duration)) throw new ApiError(409, 'Subscription pricing is not configured. Contact the ZenxPOS technical team.')
    return { ...quote, price: null }
  }

  async renewalQuote(account: Account) {
    const quote = await this.quote(account)
    return { amount: quote.amount, amountInPaise: Math.round(quote.amount * 100), duration: quote.duration, durationLabel: DURATION_LABEL[quote.duration], currentExpiry: quote.endDate, cashfreeConfigured: Boolean(this.platformCashfree), plan: quote.price }
  }

  private cashfreeConfig(kind: string) {
    const config = this.platformCashfree
    if (!config) throw new ApiError(503, `ZenxPOS Cashfree ${kind} payments are not configured. Contact the ZenxPOS technical team.`)
    return config
  }

  private async checkout(account: Account, orderId: string, amount: number, quote: { contactPerson: string; businessName: string; email: string | null; mobile: string }, config: PlatformCashfreeConfig) {
    try {
      const credentials = { appId: config.appId, secretKey: config.secretKey }
      const returnUrl = config.returnUrl.replace('{order_id}', orderId)
      const checkout = await this.cashfree.createOrder(config.environment, credentials, { orderId, amount, customerId: account.client.id.toString(), customerName: quote.contactPerson || quote.businessName, customerEmail: quote.email, customerPhone: quote.mobile, returnUrl })
      await this.store.recordCheckout({ clientId: account.client.id, userId: account.user.id, providerCode: 'cashfree', merchantReference: orderId, externalOrderId: checkout.orderId, amountInPaise: Math.round(amount * 100), redirectUrl: returnUrl })
      return { ...checkout, amount, environment: config.environment }
    } catch (error) { throw new ApiError(502, error instanceof Error ? error.message : 'Cashfree is unavailable.') }
  }

  // A paid order, or { paid: false } with Cashfree's status while it is not paid yet.
  private async paidOrder(orderId: string, config: PlatformCashfreeConfig) {
    try {
      const order = await this.cashfree.getOrder(config.environment, { appId: config.appId, secretKey: config.secretKey }, orderId)
      return order.status === 'PAID' ? { paid: true as const, order } : { paid: false as const, status: order.status ?? 'UNKNOWN' }
    } catch (error) { throw new ApiError(502, error instanceof Error ? error.message : 'Cashfree verification failed.') }
  }

  async createCashfreeRenewal(account: Account) {
    const quote = await this.quote(account), config = this.cashfreeConfig('renewal')
    const orderId = `REN_${account.client.id}_${Date.now()}_${randomUUID().slice(0, 8)}`.slice(0, 50)
    return this.checkout(account, orderId, quote.amount, quote, config)
  }

  async verifyCashfreeRenewal(account: Account, body: unknown) {
    const parsed = renewalVerifySchema.safeParse(body)
    if (!parsed.success) throw new ApiError(422, 'Invalid Cashfree renewal order.')
    const result = await this.paidOrder(parsed.data.orderId, this.cashfreeConfig('renewal'))
    if (!result.paid) return { paid: false, status: result.status }
    const amountInPaise = Math.round(result.order.amount * 100), quote = await this.store.renewalQuote(account.client.id)
    const planTerm = quote?.plan ? splitGst(amountInPaise / 100, quote.gstPercent) : undefined
    const done = await this.store.completeRenewal({ clientId: account.client.id, userId: account.user.id, providerCode: 'cashfree', orderId: result.order.orderId, gatewayReference: result.order.gatewayReference, amountInPaise, paidAt: this.clock(), ...(planTerm ? { planTerm } : {}) })
    if (done.status === 'missing') throw new ApiError(404, 'Renewal transaction was not found.')
    if (done.status === 'amount_mismatch') throw new ApiError(409, 'Cashfree payment amount does not match the subscription amount.')
    return { paid: true, status: 'PAID', serviceResumed: true, invoice: done.invoice }
  }

  // Upgrade (or move) to another plan, paid now: the new plan starts today in the store's time zone
  // and runs 12 months; days left on the current plan are not carried forward.
  private async upgrade(account: Account, rawPlanId: unknown) {
    if (account.user.isAdmin !== 1) throw new ApiError(403, 'Only the primary admin can change the plan.')
    const parsed = upgradeSchema.safeParse({ planId: rawPlanId })
    if (!parsed.success) throw new ApiError(422, parsed.error.issues[0]?.message ?? 'Choose a plan.')
    const quote = await this.store.renewalQuote(account.client.id)
    if (!quote) throw new ApiError(404, 'Subscription profile was not found.')
    const plan = await this.store.findPlan(BigInt(parsed.data.planId))
    if (!plan || !plan.active) throw new ApiError(422, 'That plan is not available. Choose another plan.')
    if (quote.plan?.id === plan.id) throw new ApiError(422, `Your store is already on the ${plan.name} plan.`)
    const price = planPrice(plan.offerPrice, quote.gstPercent)
    if (price.total <= 0) throw new ApiError(409, `The ${plan.name} plan has no price set. Contact ZenxPOS support.`)
    const zone = validTimeZone(account.client.timeZone) ?? DEFAULT_TIME_ZONE
    return { quote, plan, price, term: planTerm(businessCalendarDay(this.clock(), zone)) }
  }

  async upgradeQuote(account: Account, rawPlanId: unknown) {
    const { quote, plan, price, term } = await this.upgrade(account, rawPlanId)
    return {
      plan: { id: Number(plan.id), name: plan.name }, currentPlanName: quote.plan?.name ?? null, ...price, amount: price.total, amountInPaise: Math.round(price.total * 100),
      startsOn: dateText(term.startsOn), endsOn: dateText(term.endsOn), currentExpiry: quote.endDate ? dateText(quote.endDate) : null, cashfreeConfigured: Boolean(this.platformCashfree),
    }
  }

  async createCashfreeUpgrade(account: Account, body: unknown) {
    const { quote, plan, price } = await this.upgrade(account, (body as { planId?: unknown } | null)?.planId), config = this.cashfreeConfig('upgrade')
    const orderId = `UPG_${plan.id}_${account.client.id}_${Date.now()}_${randomUUID().slice(0, 8)}`.slice(0, 50)
    return { ...await this.checkout(account, orderId, price.total, quote, config), plan: { id: Number(plan.id), name: plan.name } }
  }

  async verifyCashfreeUpgrade(account: Account, body: unknown) {
    const parsed = upgradeVerifySchema.safeParse(body)
    if (!parsed.success) throw new ApiError(422, 'Invalid Cashfree upgrade order.')
    if (account.user.isAdmin !== 1) throw new ApiError(403, 'Only the primary admin can change the plan.')
    const result = await this.paidOrder(parsed.data.orderId, this.cashfreeConfig('upgrade'))
    if (!result.paid) return { paid: false, status: result.status }
    const planId = BigInt(/^UPG_(\d+)_/.exec(parsed.data.orderId)![1]!), quote = await this.store.renewalQuote(account.client.id)
    const amountInPaise = Math.round(result.order.amount * 100), paidAt = this.clock()
    const term = planTerm(businessCalendarDay(paidAt, validTimeZone(account.client.timeZone) ?? DEFAULT_TIME_ZONE))
    const split = splitGst(amountInPaise / 100, quote?.gstPercent ?? 0)
    const done = await this.store.completeUpgrade({ clientId: account.client.id, userId: account.user.id, providerCode: 'cashfree', orderId: result.order.orderId, gatewayReference: result.order.gatewayReference, amountInPaise, paidAt, planId, ...term, subtotal: split.subtotal, gst: split.gst })
    if (done.status === 'missing') throw new ApiError(404, 'Upgrade payment was not found.')
    if (done.status === 'amount_mismatch') throw new ApiError(409, 'Cashfree payment amount does not match the plan price.')
    return { paid: true, status: 'PAID', invoice: done.invoice }
  }
}

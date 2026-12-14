import assert from 'node:assert/strict'
import test from 'node:test'
import type { Account } from '../../../models/auth/contracts.ts'
import type { IntegrationStore } from '../../../models/integrations/contracts.ts'
import { CashfreeGateway } from '../cashfree.ts'
import { IntegrationService } from '../service.ts'

const config = { appId: 'zenxpos-app', secretKey: 'zenxpos-secret', environment: 'sandbox' as const, returnUrl: 'https://example.test/return?order_id={order_id}' }
const basic = { id: 1n, name: 'Basic', offerPrice: 249, active: true }
const premium = { id: 2n, name: 'Premium', offerPrice: 499, active: true }
const profile = { businessName: 'KPN Freshmart', contactPerson: 'Praveen', email: 'store@example.com', mobile: '9999999999', amount: 2500, duration: 1, endDate: new Date('2027-03-31'), gstPercent: 18, plan: basic }
const admin = { user: { id: 13n, isAdmin: 1 }, client: { id: 8n, timeZone: 'Asia/Kolkata' } } as unknown as Account
// 20:00 UTC on 12 Dec is already 13 Dec in India: the store's day, not the server's, starts the plan.
const clock = () => new Date('2026-12-12T20:00:00Z')

function service(store: Partial<IntegrationStore>, order?: { orderId: string; amount: number }) {
  const request = async (input: string | URL | Request) => {
    if (String(input).endsWith('/orders')) return new Response(JSON.stringify({ order_id: 'UPG_2_8_1_abcdefgh', payment_session_id: 'session', order_status: 'ACTIVE' }), { status: 200 })
    return new Response(JSON.stringify({ order_id: order?.orderId, order_amount: order?.amount, order_status: 'PAID', cf_order_id: 'cf-1' }), { status: 200 })
  }
  return new IntegrationService({ renewalQuote: async () => profile, findPlan: async (id: bigint) => [basic, premium].find(plan => plan.id === id) ?? null, ...store } as unknown as IntegrationStore, undefined, undefined, new CashfreeGateway(request as typeof fetch), config, clock)
}

test('renewal on a plan charges the super admin price for 12 months plus the store GST', async () => {
  const quote = await service({}).renewalQuote(admin)
  assert.equal(quote.duration, 3)
  assert.equal(quote.amount, 3525.84) // 249 x 12 = 2988 + 18% GST 537.84
  assert.deepEqual(quote.plan, { planId: 1, planName: 'Basic', monthly: 249, months: 12, subtotal: 2988, gstPercent: 18, gst: 537.84, total: 3525.84 })
})

test('renewal without a plan keeps the stored contract amount', async () => {
  const quote = await service({ renewalQuote: async () => ({ ...profile, plan: null }) }).renewalQuote(admin)
  assert.equal(quote.amount, 2500); assert.equal(quote.duration, 1); assert.equal(quote.plan, null)
})

test('upgrade starts today in the store zone and runs 12 months, ignoring the days left', async () => {
  const quote = await service({}).upgradeQuote(admin, '2')
  assert.equal(quote.plan.name, 'Premium'); assert.equal(quote.currentPlanName, 'Basic')
  assert.equal(quote.total, 7065.84) // 499 x 12 = 5988 + 18% GST 1077.84
  assert.equal(quote.startsOn, '13-12-2026'); assert.equal(quote.endsOn, '12-12-2027')
  assert.equal(quote.currentExpiry, '31-03-2027')
})

test('upgrade is for the primary admin, to another active plan', async () => {
  const staff = { ...admin, user: { id: 14n, isAdmin: 0 } } as unknown as Account
  await assert.rejects(() => service({}).upgradeQuote(staff, '2'), /primary admin/)
  await assert.rejects(() => service({}).upgradeQuote(admin, '1'), /already on the Basic plan/)
  await assert.rejects(() => service({}).upgradeQuote(admin, '9'), /not available/)
  await assert.rejects(() => service({}).upgradeQuote(admin, 'x'), /Choose a plan/)
})

test('paid upgrade switches the plan with the new term and the GST split', async () => {
  let checkout: { amountInPaise: number } | undefined, completed: Record<string, unknown> | undefined
  const orderId = 'UPG_2_8_1765569600000_abcdefgh'
  const svc = service({
    recordCheckout: async (input: { amountInPaise: number }) => { checkout = input },
    completeUpgrade: async (input: Record<string, unknown>) => { completed = input; return { status: 'completed', invoice: { invoiceNumber: 'UPG-1' } } },
  } as unknown as Partial<IntegrationStore>, { orderId, amount: 7065.84 })
  assert.equal((await svc.createCashfreeUpgrade(admin, { planId: 2 })).plan.name, 'Premium')
  assert.equal(checkout?.amountInPaise, 706584)
  const result = await svc.verifyCashfreeUpgrade(admin, { orderId })
  assert.equal(result.paid, true)
  assert.equal(completed?.planId, 2n)
  assert.equal(completed?.amountInPaise, 706584)
  assert.equal((completed?.startsOn as Date).toISOString().slice(0, 10), '2026-12-13')
  assert.equal((completed?.endsOn as Date).toISOString().slice(0, 10), '2027-12-12')
  assert.equal(completed?.subtotal, 5988); assert.equal(completed?.gst, 1077.84)
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AddressInfo } from 'node:net'
import express from 'express'
import type { Account } from '../../../models/auth/contracts.ts'
import type { Plan, PlanInput, PlanStore } from '../../../models/plans/contracts.ts'
import type { AuthService } from '../../auth/service.ts'
import { issueAdminSession } from '../../admin/session.ts'
import { createPlanAdminRouter, createPlanRouter, requirePlanModule } from '../router.ts'
import { PlanService } from '../service.ts'

const basic: Plan = { id: 1n, name: 'Basic', tagline: null, mrp: 399, offerPrice: 249, modules: [], features: ['GST billing'], priceNote: 'Per month. WhatsApp messages and ZenxPOS AI credits are charged separately.', sortOrder: 1, active: true }
const premium: Plan = { id: 2n, name: 'Premium', tagline: null, mrp: 699, offerPrice: 499, modules: ['purchase'], features: ['Everything in Basic', 'Purchase orders'], priceNote: null, sortOrder: 2, active: true }

class MemoryPlans implements PlanStore {
  rows: Plan[] = [{ ...basic }, { ...premium }]
  clients = new Map<bigint, bigint | null>([[7n, 1n], [8n, 2n], [9n, null]])
  reads = 0
  async list(withClients = false) {
    this.reads++
    const rows = [...this.rows].sort((a, b) => a.sortOrder - b.sortOrder)
    return withClients ? rows.map(plan => ({ ...plan, clients: [...this.clients.values()].filter(id => id === plan.id).length })) : rows
  }
  async find(id: bigint) { return this.rows.find(plan => plan.id === id) ?? null }
  async create(input: PlanInput) { const plan = { ...input, id: BigInt(this.rows.length + 1) }; this.rows.push(plan); return plan }
  async update(id: bigint, input: PlanInput) { const index = this.rows.findIndex(plan => plan.id === id); if (index < 0) return null; this.rows[index] = { ...input, id }; return this.rows[index]! }
  async remove(id: bigint) { const before = this.rows.length; this.rows = this.rows.filter(plan => plan.id !== id); return this.rows.length < before }
  async clientPlanId(clientId: bigint) { return this.clients.get(clientId) ?? null }
}

const account = (planId: bigint | null): Account => ({
  user: { id: 3n, clientId: 7n, name: 'Owner', mobile: null, email: null, passwordHash: null, roleId: 1, isAdmin: 1, updatedAt: null },
  client: { id: 7n, businessTypeId: 1, businessName: 'Store', logo: null, address: '', city: '', startDate: null, endDate: null, planId },
  businessType: 'Retail', roleTitle: 'Admin',
})

test('plans on sale come in display order with per-month prices and the discount', async () => {
  const store = new MemoryPlans(), service = new PlanService(store)
  store.rows.push({ ...premium, id: 3n, name: 'Old', active: false, sortOrder: 0 })
  const plans = await service.offered()
  assert.deepEqual(plans.map(plan => [plan.name, plan.mrp, plan.offerPrice, plan.discountPercent, plan.period]), [['Basic', 399, 249, 38, 'month'], ['Premium', 699, 499, 29, 'month']])
  assert.deepEqual(plans[1]!.moduleLabels, ['Purchase module'])
  await service.offered()
  assert.equal(store.reads, 1, 'plans are cached between requests')
})

test('a store on Basic or without a plan is refused the purchase module; Premium is not', async () => {
  const service = new PlanService(new MemoryPlans())
  await assert.rejects(() => service.requireModule(account(1n), 'purchase'), (error: any) => error.status === 403 && /not part of your Basic plan/.test(error.message) && /Premium plan/.test(error.message) && error.details.code === 'PLAN_UPGRADE_REQUIRED')
  await service.requireModule(account(2n), 'purchase')
  await assert.rejects(() => service.requireModule(account(null), 'purchase'), (error: any) => error.status === 403 && /needs a subscription plan/.test(error.message) && /free trial/.test(error.message) && error.details.code === 'PLAN_UPGRADE_REQUIRED')
  assert.deepEqual(await service.current(account(1n)).then(value => [value.plan?.name, value.modules, value.locked]), ['Basic', [], ['purchase']])
  assert.deepEqual(await service.current(account(null)).then(value => [value.plan, value.modules, value.locked]), [null, [], ['purchase']])
})

test('the purchase lock answers 403 with the upgrade code before the route runs', async () => {
  const service = new PlanService(new MemoryPlans())
  const app = express()
  let reached = false
  app.use((_request, response, next) => { response.locals.account = account(1n); next() })
  app.get('/purchase/dashboard', requirePlanModule(service, 'purchase'), (_request, response) => { reached = true; response.json({}) })
  app.use((error: any, _request: express.Request, response: express.Response, _next: express.NextFunction) => { response.status(error.status).json({ errors: error.message, data: error.details }) })
  const server = app.listen(0)
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/purchase/dashboard`)
    assert.equal(response.status, 403)
    assert.equal((await response.json()).data.code, 'PLAN_UPGRADE_REQUIRED')
    assert.equal(reached, false)
  } finally { server.close() }
})

test('super admin adds, edits and deletes plans; the public list follows', async () => {
  const store = new MemoryPlans(), service = new PlanService(store), secret = 'x'.repeat(40)
  const app = express()
  app.use(express.json())
  app.use(createPlanRouter({} as AuthService, service))
  app.use(createPlanAdminRouter({ store: { findAdminById: async (id: bigint) => id === 1n ? { id: 1n, name: 'Admin', mobile: '9000000000', passwordHash: '', status: 1 } : null } }, service, secret))
  const server = app.listen(0), base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const cookie = `zenx_admin=${issueAdminSession(1n, secret)}`
  const send = (method: string, path: string, body?: unknown, withCookie = true) => fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(withCookie ? { Cookie: cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
  try {
    const open = await fetch(base + '/plans')
    assert.equal(open.status, 200)
    assert.match(open.headers.get('cache-control') ?? '', /public/)
    assert.deepEqual((await open.json()).data.map((plan: any) => plan.name), ['Basic', 'Premium'])

    assert.equal((await send('GET', '/admin/plans', undefined, false)).status, 401)
    const listed = await (await send('GET', '/admin/plans')).json()
    assert.deepEqual(listed.data.map((plan: any) => [plan.name, plan.clients]), [['Basic', 1], ['Premium', 1]])

    assert.equal((await send('POST', '/admin/plans', { name: 'Pro', mrp: 999, offerPrice: 1200 })).status, 422, 'offer above MRP')
    assert.equal((await send('POST', '/admin/plans', { name: 'Pro', mrp: 999, offerPrice: 799, modules: ['kitchen'] })).status, 422, 'unknown module')
    const created = await send('POST', '/admin/plans', { name: ' Pro ', mrp: 999, offerPrice: 799, modules: ['purchase', 'purchase'], features: 'Everything in Premium\n\nPriority support', sortOrder: 3 })
    assert.equal(created.status, 201)
    const pro = (await created.json()).data
    assert.deepEqual([pro.name, pro.modules, pro.features, pro.active], ['Pro', ['purchase'], ['Everything in Premium', 'Priority support'], true])
    assert.deepEqual((await (await fetch(base + '/plans')).json()).data.map((plan: any) => plan.name), ['Basic', 'Premium', 'Pro'])

    const edited = await send('PUT', `/admin/plans/${pro.id}`, { ...pro, offerPrice: 749, active: false })
    assert.equal(edited.status, 200)
    assert.deepEqual((await (await fetch(base + '/plans')).json()).data.map((plan: any) => plan.name), ['Basic', 'Premium'], 'a switched-off plan is not on sale')

    const refused = await send('DELETE', '/admin/plans/1')
    assert.equal(refused.status, 409, 'a plan with stores on it cannot be deleted')
    assert.equal((await send('DELETE', `/admin/plans/${pro.id}`)).status, 200)
    assert.equal((await send('PUT', '/admin/plans/99', pro)).status, 404)
  } finally { server.close() }
})

test('a restaurant account asking for its plan is signed out of the retail app; retail accounts get the plan', async () => {
  let signedIn = account(1n)
  const loggedOut: Account[] = []
  const auth = {
    authenticate: async () => signedIn,
    clock: () => ({ serverTime: '2026-12-15T06:00:00.000Z', timeZone: 'Asia/Kolkata' }),
    logout: async (who: Account) => { loggedOut.push(who) },
  } as unknown as AuthService
  const app = express()
  app.use(createPlanRouter(auth, new PlanService(new MemoryPlans())))
  const server = app.listen(0), base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    assert.equal((await fetch(`${base}/plans/current`)).status, 200)
    signedIn = { ...account(1n), businessType: 'Food & Beverage' }
    const refused = await fetch(`${base}/plans/current`)
    assert.equal(refused.status, 401)
    const body = await refused.json()
    assert.equal(body.errors, 'This is a restaurant account. Please sign in with the ZenxPOS Restaurant app.')
    assert.equal(body.data.code, 'WRONG_APP')
    assert.deepEqual(loggedOut, [signedIn])
    // A restaurant app that names itself is answered normally.
    assert.equal((await fetch(`${base}/plans/current?app=restaurant`)).status, 200)
  } finally { server.close() }
})

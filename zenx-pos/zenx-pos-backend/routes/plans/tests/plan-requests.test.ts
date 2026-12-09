import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Account } from '../../../models/auth/contracts.ts'
import type { Plan, PlanApproval, PlanInput, PlanRequest, PlanRequestStatus, PlanRequestStore, PlanStore } from '../../../models/plans/contracts.ts'
import { PlanService, planTerm } from '../service.ts'

const basic: Plan = { id: 1n, name: 'Basic', tagline: null, mrp: 399, offerPrice: 249, modules: [], features: ['GST billing'], priceNote: 'Per month.', sortOrder: 1, active: true }
const premium: Plan = { id: 2n, name: 'Premium', tagline: null, mrp: 699, offerPrice: 499, modules: ['purchase'], features: ['Purchase orders'], priceNote: null, sortOrder: 2, active: true }

class Plans implements PlanStore {
  rows = [basic, premium]
  async list() { return this.rows }
  async find(id: bigint) { return this.rows.find(plan => plan.id === id) ?? null }
  async create(input: PlanInput) { return { ...input, id: 9n } }
  async update() { return null }
  async remove() { return false }
  async clientPlanId() { return null }
}

class Requests implements PlanRequestStore {
  rows: PlanRequest[] = []
  approved: PlanApproval[] = []
  zone: string | null = 'Asia/Kolkata'
  async pending(clientId: bigint) { return this.rows.find(row => row.clientId === clientId && row.status === 'pending') ?? null }
  async create(input: { clientId: bigint; planId: bigint; currentPlanId: bigint | null; userId: bigint; note: string | null }) {
    for (const row of this.rows) if (row.clientId === input.clientId && row.status === 'pending') row.status = 'cancelled'
    const row: PlanRequest = { id: BigInt(this.rows.length + 1), clientId: input.clientId, planId: input.planId, currentPlanId: input.currentPlanId, status: 'pending', note: input.note, reviewNote: null, requestedBy: input.userId, reviewedBy: null, reviewedAt: null, startsOn: null, endsOn: null, createdAt: new Date('2026-12-07T05:00:00Z') }
    this.rows.push(row)
    return row
  }
  async cancel(clientId: bigint) { const row = await this.pending(clientId); if (row) row.status = 'cancelled'; return Boolean(row) }
  async find(id: bigint) { return this.rows.find(row => row.id === id) ?? null }
  async list(status: PlanRequestStatus | undefined) { const rows = this.rows.filter(row => !status || row.status === status).map(row => ({ ...row, businessName: 'Asha Stores', mobile: '9876543210', requestedByName: 'Asha' })); return { rows, total: rows.length, pending: this.rows.filter(row => row.status === 'pending').length } }
  async clientZone() { return this.zone }
  async approve(input: PlanApproval) { const row = await this.find(input.id); if (!row || row.status !== 'pending') return false; row.status = 'approved'; row.startsOn = input.startsOn; row.endsOn = input.endsOn; this.approved.push(input); return true }
  async reject(id: bigint, _adminId: bigint, note: string | null) { const row = await this.find(id); if (!row || row.status !== 'pending') return false; row.status = 'rejected'; row.reviewNote = note; return true }
  trialEndsAt: Date | null = null
  async startTrial(_clientId: bigint, endsAt: Date) { if (this.trialEndsAt) return false; this.trialEndsAt = endsAt; return true }
}

const account = (planId: bigint | null, isAdmin = 1, planTrialEndsAt: Date | null = null): Account => ({
  user: { id: 3n, clientId: 7n, name: 'Owner', mobile: null, email: null, passwordHash: null, roleId: 1, isAdmin, updatedAt: null },
  client: { id: 7n, businessTypeId: 1, businessName: 'Store', logo: null, address: '', city: '', startDate: null, endDate: null, planId, timeZone: 'Asia/Kolkata', planTrialEndsAt },
  businessType: 'Retail', roleTitle: 'Admin',
})

test('super admin can hide prices or the plans themselves', async () => {
  let display = 'contact'
  const service = new PlanService(new Plans(), { display: async () => display })
  const hidden = await service.catalog()
  assert.equal(hidden.display, 'contact')
  assert.deepEqual(hidden.plans.map(plan => [plan.name, plan.mrp, plan.offerPrice, plan.discountPercent, plan.priceNote]), [['Basic', null, null, 0, null], ['Premium', null, null, 0, null]])
  assert.deepEqual(hidden.plans[1]!.moduleLabels, ['Purchase module'], 'modules and features stay')
  assert.equal((await service.current(account(1n))).plan?.offerPrice, null, 'the store does not see its own price either')
  display = 'hidden'
  assert.deepEqual(await service.catalog(), { display: 'hidden', plans: [] })
  display = 'nonsense'
  assert.equal((await service.catalog()).plans[0]!.offerPrice, 249, 'an unknown setting shows prices')
})

test('a store without a plan is asked to choose; its request replaces the pending one', async () => {
  const requests = new Requests(), service = new PlanService(new Plans(), { requests, now: () => new Date('2026-12-07T20:00:00Z') })
  const overview = await service.overview(account(null))
  assert.equal(overview.needsPlan, true)
  assert.equal(overview.canRequest, true)
  assert.equal(overview.businessDate, '08-12-2026', 'the store date in its own zone, not UTC')
  await service.request(account(null), { planId: 1, note: 'Call after 6' })
  const second = await service.request(account(null), { planId: 2 })
  assert.deepEqual([second.planName, second.status, second.currentPlanName], ['Premium', 'pending', null])
  assert.equal(requests.rows[0]!.status, 'cancelled')
  assert.equal((await service.overview(account(null))).request?.planName, 'Premium')
  assert.equal('suggestedAmount' in second, false, 'no price in the store view')
  await assert.rejects(() => service.request(account(2n), { planId: 2 }), /already on the Premium plan/)
  await assert.rejects(() => service.request(account(1n, 0), { planId: 2 }), (error: any) => error.status === 403)
  await assert.rejects(() => service.request(account(1n), { planId: 5 }), /not available/)
})

test('approving an upgrade starts Premium today for 12 months, without carrying Basic days forward', async () => {
  const requests = new Requests(), service = new PlanService(new Plans(), { requests, now: () => new Date('2026-12-07T20:00:00Z') })
  const sent = await service.request(account(1n), { planId: 2 })
  const list = await service.requestList('pending', 1)
  assert.deepEqual([list.pending, list.rows[0]!.businessName, list.rows[0]!.currentPlanName, list.rows[0]!.suggestedAmount], [1, 'Asha Stores', 'Basic', 5988])
  await assert.rejects(() => service.approve(BigInt(sent.id), { paidAmount: 5988, paymentMode: 3 }, 1n), /reference number/)
  const approved = await service.approve(BigInt(sent.id), { paidAmount: 5988, paymentMode: 3, referenceNumber: 'UTR123' }, 1n)
  assert.deepEqual([approved.status, approved.startsOn, approved.endsOn], ['approved', '08-12-2026', '07-12-2027'])
  const [input] = requests.approved
  assert.deepEqual([input!.plan.name, input!.amount, input!.payment?.amount, input!.payment?.date.toISOString().slice(0, 10)], ['Premium', 5988, 5988, '2026-12-08'])
  await assert.rejects(() => service.approve(BigInt(sent.id), {}, 1n), (error: any) => error.status === 409)
})

test('rejecting keeps the store on its plan; the 12-month term handles month ends and leap days', async () => {
  const requests = new Requests(), service = new PlanService(new Plans(), { requests })
  const sent = await service.request(account(1n), { planId: 2 })
  assert.equal((await service.reject(BigInt(sent.id), { reviewNote: 'Payment not received' }, 1n)).reviewNote, 'Payment not received')
  assert.equal(requests.approved.length, 0)
  const end = (start: string) => planTerm(new Date(`${start}T00:00:00Z`)).endsOn.toISOString().slice(0, 10)
  assert.equal(end('2026-12-07'), '2027-12-06')
  assert.equal(end('2027-03-01'), '2028-02-29')
  assert.equal(end('2028-02-29'), '2029-02-28')
  assert.equal(end('2027-01-01'), '2027-12-31')
})

test('a store without purchase gets one 24-hour free trial, started by the primary admin', async () => {
  let now = new Date('2026-12-07T10:15:00Z')
  const requests = new Requests(), service = new PlanService(new Plans(), { requests, now: () => now })
  const before = await service.current(account(null))
  assert.deepEqual([before.locked, before.trial.used, before.canStartTrial], [['purchase'], false, true])
  assert.equal((await service.current(account(null, 0))).canStartTrial, false, 'staff cannot start it')
  assert.equal((await service.current(account(2n))).canStartTrial, false, 'nothing to try on Premium')
  await assert.rejects(() => service.startTrial(account(null, 0)), /primary admin/)
  await assert.rejects(() => service.startTrial(account(2n)), /already includes every module/)
  const started = await service.startTrial(account(1n))
  assert.deepEqual(started, { endsAt: '08-12-2026, 3:45 pm', modules: ['purchase'] }, 'ends 24 hours later, shown in the store zone')
  const onTrial = account(1n, 1, requests.trialEndsAt)
  await service.requireModule(onTrial, 'purchase')
  const during = await service.current(onTrial)
  assert.deepEqual([during.locked, during.trial.active, during.trial.onTrial, during.canStartTrial], [[], true, ['purchase'], false])
  await assert.rejects(() => service.startTrial(onTrial), /already running/)
  now = new Date('2026-12-08T10:15:00Z')
  await assert.rejects(() => service.requireModule(onTrial, 'purchase'), (error: any) => error.status === 403 && error.details.code === 'PLAN_UPGRADE_REQUIRED')
  const after = await service.current(onTrial)
  assert.deepEqual([after.locked, after.trial.used, after.trial.active, after.canStartTrial], [['purchase'], true, false, false])
  await assert.rejects(() => service.startTrial(onTrial), /already used/)
})

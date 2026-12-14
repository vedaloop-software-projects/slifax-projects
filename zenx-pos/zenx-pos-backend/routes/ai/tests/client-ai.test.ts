import assert from 'node:assert/strict'
import test from 'node:test'
import { aiDailyCredits } from '../../../models/ai/credits.ts'
import { ClientAiAdminService } from '../admin.ts'

// 06:00 UTC on 11 Dec is 11:30 the same day in Kolkata.
const now = new Date('2026-12-11T06:00:00Z')
const day = (text: string) => new Date(`${text}T00:00:00Z`)

function database(client: { ai_enabled: number; ai_daily_credits: number | null }, platformDefault: string | null = '40') {
  const usage = [
    { feature: 'dailyBrief', usage_date: day('2026-12-11'), credits: 1 },
    { feature: 'smartReorder', usage_date: day('2026-12-11'), credits: 5 },
    { feature: 'dailyBrief', usage_date: day('2026-12-09'), credits: 1 },
  ]
  const db = {
    client: { ...client, time_zone: 'Asia/Kolkata' },
    saved: null as null | Record<string, unknown>,
    users: {
      findFirst: async () => db.client,
      findUnique: async () => db.client,
      updateMany: async ({ data }: { data: Record<string, unknown> }) => { db.saved = data; Object.assign(db.client, data); return { count: 1 } },
    },
    platformSettings: { findUnique: async () => (platformDefault === null ? null : { setting_value: platformDefault }) },
    aiUsage: {
      groupBy: async ({ by, where }: { by: string[]; where: { usage_date: Date | { gte: Date; lte: Date } } }) => {
        const rows = usage.filter(row => where.usage_date instanceof Date ? row.usage_date.getTime() === where.usage_date.getTime() : row.usage_date >= where.usage_date.gte && row.usage_date <= where.usage_date.lte)
        const groups = new Map<string, { key: string | Date; runs: number; credits: number }>()
        for (const row of rows) {
          const key = by[0] === 'feature' ? row.feature : row.usage_date
          const id = String(key instanceof Date ? key.getTime() : key)
          const group = groups.get(id) ?? { key, runs: 0, credits: 0 }
          group.runs += 1; group.credits += row.credits; groups.set(id, group)
        }
        return [...groups.values()].map(group => ({ [by[0]!]: group.key, _count: { _all: group.runs }, _sum: { credits: group.credits } }))
      },
    },
  }
  return db
}

test('super admin sees a store\'s ZenxPOS AI credits and today\'s use', async () => {
  const service = new ClientAiAdminService(database({ ai_enabled: 1, ai_daily_credits: null }) as never, () => now)
  const data = await service.settings(1n)
  assert.equal(data.enabled, true)
  assert.equal(data.dailyCredits, null)
  assert.equal(data.defaultDailyCredits, 40)
  assert.equal(data.effectiveDailyCredits, 40, 'blank follows the platform default')
  assert.deepEqual(data.today, { day: '2026-12-11', used: 6, left: 34, usage: [{ feature: 'smartReorder', label: 'AI reorder', runs: 1, credits: 5 }, { feature: 'dailyBrief', label: 'Daily brief', runs: 1, credits: 1 }] })
  assert.equal(data.recent.length, 7)
  assert.deepEqual(data.recent[0], { day: '2026-12-11', runs: 2, credits: 6 })
  assert.deepEqual(data.recent[2], { day: '2026-12-09', runs: 1, credits: 1 })
})

test('switching ZenxPOS AI off leaves the store no credits; the number is kept', async () => {
  const db = database({ ai_enabled: 1, ai_daily_credits: 20 })
  const service = new ClientAiAdminService(db as never, () => now)
  const off = await service.save(1n, { enabled: false, dailyCredits: 20 })
  assert.equal(off.enabled, false)
  assert.equal(off.dailyCredits, 20)
  assert.equal(off.effectiveDailyCredits, 0)
  assert.equal(await aiDailyCredits(db as never, 1n), 0, 'the store app gets no credits')
  await service.save(1n, { enabled: true, dailyCredits: null })
  assert.equal(await aiDailyCredits(db as never, 1n), 40)
  await assert.rejects(service.save(1n, { enabled: true, dailyCredits: -1 }), /cannot be negative/)
})

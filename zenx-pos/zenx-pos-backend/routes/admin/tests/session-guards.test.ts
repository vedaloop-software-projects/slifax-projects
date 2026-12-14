import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Request, Response } from 'express'
import { adminOriginGuard, createAttemptLimiter } from '../session.ts'

const run = (guard: ReturnType<typeof adminOriginGuard>, method: string, path: string, headers: Record<string, string>) => {
  let status = 0, passed = false
  const request = { method, path, get: (name: string) => headers[name.toLowerCase()], accepts: () => 'json', is: () => true } as unknown as Request
  const response = { status: (code: number) => { status = code; return response }, json: () => response, type: () => response, send: () => response } as unknown as Response
  guard(request, response, () => { passed = true })
  return passed ? 'passed' : status
}

test('admin writes must come from the admin origin', () => {
  const guard = adminOriginGuard('/admin', ['https://console.zenxpos.com'], true)
  const host = { host: 'retail-api.zenxpos.com' }
  assert.equal(run(guard, 'POST', '/admin/client', { ...host, origin: 'https://retail-api.zenxpos.com' }), 'passed')
  assert.equal(run(guard, 'POST', '/admin/client', { ...host, origin: 'https://console.zenxpos.com' }), 'passed')
  assert.equal(run(guard, 'POST', '/admin/client', { ...host, origin: 'https://evil.example' }), 403)
  assert.equal(run(guard, 'DELETE', '/admin/client/4', { ...host, referer: 'https://evil.example/page' }), 403)
  // Reads, non-admin paths and clients that send no Origin/Referer are not affected.
  assert.equal(run(guard, 'GET', '/admin/clients', { ...host, origin: 'https://evil.example' }), 'passed')
  assert.equal(run(guard, 'POST', '/api/login', { ...host, origin: 'https://evil.example' }), 'passed')
  assert.equal(run(guard, 'POST', '/admin/client', host), 'passed')
  // localhost (the Vite dev server) only outside production.
  assert.equal(run(guard, 'POST', '/admin/client', { ...host, origin: 'http://localhost:5173' }), 403)
  assert.equal(run(adminOriginGuard('/admin', [], false), 'POST', '/admin/client', { ...host, origin: 'http://localhost:5173' }), 'passed')
})

test('admin sign-in stops after 5 failures for 15 minutes', () => {
  let now = 0
  const limiter = createAttemptLimiter(5, 15 * 60_000, () => now)
  for (let i = 0; i < 5; i++) { assert.equal(limiter.retryAfter('1.1.1.1', '9000000001'), 0); limiter.fail('1.1.1.1', '9000000001') }
  assert.equal(limiter.retryAfter('1.1.1.1', '9000000001'), 900)
  // The same mobile from another IP, and another mobile from the same IP, are both held.
  assert.equal(limiter.retryAfter('2.2.2.2', '9000000001'), 900)
  assert.equal(limiter.retryAfter('1.1.1.1', '9000000002'), 900)
  now = 15 * 60_000
  assert.equal(limiter.retryAfter('1.1.1.1', '9000000001'), 0)
  limiter.fail('3.3.3.3', '9000000003'); limiter.succeed('9000000003')
  assert.equal(limiter.retryAfter('4.4.4.4', '9000000003'), 0)
})

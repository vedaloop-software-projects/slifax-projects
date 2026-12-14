import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Request, RequestHandler } from 'express'

export type AdminSession = { adminId: bigint; expiresAt: number }

function signature(value: string, secret: string) {
  return createHmac('sha256', secret).update(value).digest('base64url')
}

export function issueAdminSession(adminId: bigint, secret: string, now = Date.now(), ttlMs = 8 * 60 * 60 * 1000) {
  const payload = Buffer.from(JSON.stringify({ adminId: adminId.toString(), expiresAt: now + ttlMs })).toString('base64url')
  return `${payload}.${signature(payload, secret)}`
}

export function readAdminSession(token: string | undefined, secret: string, now = Date.now()): AdminSession | null {
  if (!token) return null
  const [payload, supplied, extra] = token.split('.')
  if (!payload || !supplied || extra) return null
  const expected = signature(payload, secret)
  const left = Buffer.from(supplied)
  const right = Buffer.from(expected)
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { adminId?: string; expiresAt?: number }
    if (!parsed.adminId || !Number.isSafeInteger(parsed.expiresAt) || (parsed.expiresAt ?? 0) <= now) return null
    return { adminId: BigInt(parsed.adminId), expiresAt: parsed.expiresAt! }
  } catch { return null }
}

export function cookieValue(header: string | undefined, name: string) {
  for (const part of (header ?? '').split(';')) {
    const [key, ...value] = part.trim().split('=')
    if (key === name) return value.join('=')
  }
  return undefined
}

// Super admin hardening: origin check for admin writes and sign-in attempt limits.

// Cross-site request forgery: a browser sends Origin (or at least Referer) with every POST,
// PUT, PATCH and DELETE. An admin write is accepted only when that origin is this server
// itself, one of ADMIN_ALLOWED_ORIGINS, or localhost outside production (the Vite dev
// server). Requests with neither header come from non-browser clients, which cannot carry
// the admin's cookie, so they go on to the normal session check.
export function adminOriginGuard(adminPath: string, allowedOrigins: string[], production: boolean): RequestHandler {
  const prefix = '/' + adminPath.replace(/^\/+|\/+$/g, '')
  const allowed = new Set(allowedOrigins.map(origin => origin.trim().replace(/\/$/, '').toLowerCase()).filter(Boolean))
  return (request, response, next) => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method) || !(request.path === prefix || request.path.startsWith(prefix + '/'))) { next(); return }
    const source = request.get('origin') || request.get('referer')
    if (!source || sameSource(source, request, allowed, production)) { next(); return }
    const message = 'This request did not come from the ZenxPOS admin, so it was blocked. Open the admin page and try again.'
    if (request.accepts(['json', 'html']) === 'html' && !request.is('application/json')) response.status(403).type('text').send(message)
    else response.status(403).json({ errors: message })
  }
}

function sameSource(source: string, request: Request, allowed: Set<string>, production: boolean) {
  let url: URL
  try { url = new URL(source) } catch { return false }
  const origin = url.origin.toLowerCase()
  if (allowed.has(origin)) return true
  if (!production && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return true
  const host = (request.get('x-forwarded-host') || request.get('host') || '').split(',')[0]!.trim().toLowerCase()
  return !!host && url.host.toLowerCase() === host
}

// Sign-in attempts: after `limit` failures within `windowMs` for the same IP or the same
// mobile number, sign-in is refused (429) until the oldest failure leaves the window.
// A successful sign-in clears that mobile's failures. Kept in memory per server process.
export function createAttemptLimiter(limit = 5, windowMs = 15 * 60_000, now = Date.now) {
  const failures = new Map<string, number[]>()
  const recent = (key: string) => {
    const kept = (failures.get(key) ?? []).filter(at => now() - at < windowMs)
    if (kept.length) failures.set(key, kept); else failures.delete(key)
    return kept
  }
  const keys = (ip: string, mobile: unknown) => [`ip:${ip}`, ...(typeof mobile === 'string' && mobile.trim() ? [`mobile:${mobile.trim()}`] : [])]
  return {
    // Seconds until another attempt is allowed, or 0 when allowed now.
    retryAfter(ip: string, mobile: unknown) {
      let wait = 0
      for (const key of keys(ip, mobile)) {
        const list = recent(key)
        if (list.length >= limit) wait = Math.max(wait, Math.ceil((list[0]! + windowMs - now()) / 1000))
      }
      return wait
    },
    fail(ip: string, mobile: unknown) {
      if (failures.size > 50_000) failures.clear()
      for (const key of keys(ip, mobile)) failures.set(key, [...recent(key), now()])
    },
    succeed(mobile: unknown) { for (const key of keys('', mobile).slice(1)) failures.delete(key) },
  }
}

export const clientIp = (request: Request) => (request.get('x-forwarded-for') || '').split(',')[0]!.trim() || request.socket.remoteAddress || 'unknown'

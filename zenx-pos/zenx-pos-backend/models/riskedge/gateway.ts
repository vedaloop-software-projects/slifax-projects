import type { IntegrationEnvironment } from '../integrations/contracts.ts'

// RiskEdge Invoice Vision servers. Super admin may point a store elsewhere with publicConfig.apiBaseUrl.
export const RISKEDGE_API: Record<IntegrationEnvironment, string> = {
  sandbox: 'https://ocr-server-staged.riskedgesolutions.com',
  production: 'https://ocr-server.riskedgesolutions.com',
}
const TIMEOUT_MS = 10_000

export class RiskEdgeError extends Error {
  readonly status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}

type Fetch = typeof globalThis.fetch
export type LaunchLink = { url: string; expiresAt: string | null; expiresIn: number | null }

export class RiskEdgeGateway {
  private readonly request: Fetch
  constructor(request: Fetch = globalThis.fetch) { this.request = request }

  // POST /v1/sso/launch-link with the store's SSO sign-in secret: a link that signs this cashier in
  // once, within 60 seconds. The link works like a password until used, so it is never logged.
  async launchLink(baseUrl: string, secret: string, input: { clientCode: string; posUserId: string }): Promise<LaunchLink> {
    let response: Response
    try {
      response = await this.request(`${baseUrl.replace(/\/+$/, '')}/v1/sso/launch-link`, {
        method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ client_code: input.clientCode, pos_user_id: input.posUserId }), signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    } catch { throw new RiskEdgeError(502, 'Invoice Vision did not answer. Try again in a minute.') }
    const body = await response.json().catch(() => null) as Record<string, unknown> | null
    if (!response.ok) throw new RiskEdgeError(response.status, errorMessage(body) ?? `Invoice Vision refused the sign-in (HTTP ${response.status}).`)
    const url = typeof body?.url === 'string' ? body.url : ''
    if (!/^https:\/\//i.test(url)) throw new RiskEdgeError(502, 'Invoice Vision did not return a sign-in link.')
    return { url, expiresAt: typeof body?.expires_at === 'string' ? body.expires_at : null, expiresIn: typeof body?.expires_in === 'number' ? body.expires_in : null }
  }
}

function errorMessage(body: Record<string, unknown> | null) {
  if (!body) return null
  const error = body.error
  if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') return (error as { message: string }).message
  for (const key of ['message', 'detail', 'error']) if (typeof body[key] === 'string' && body[key]) return (body[key] as string).slice(0, 300)
  return null
}

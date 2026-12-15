  import { compare, hash } from 'bcryptjs'
  import { createHash, randomBytes } from 'node:crypto'
  import { decodeJwt, jwtVerify, SignJWT } from 'jose'
  import { z } from 'zod'
  import type { AuthConfig } from '../../models/auth/config.ts'
  import type { Account, AuthStore, PermissionRow } from '../../models/auth/contracts.ts'
  import type { PurchaseAccess } from '../../models/access/purchase.ts'
  import type { PlatformSettingsStore, SessionStore } from '../../models/platform/contracts.ts'
  import type { IpLocator } from '../../models/platform/geo.ts'
  import { businessDateText, DEFAULT_TIME_ZONE, validTimeZone, zonedParts } from '../../models/system/business-time.ts'

  export class ApiError extends Error {
    readonly status: number
    readonly details?: unknown
    constructor(status: number, message: string, details?: unknown) {
      super(message)
      this.status = status
      if (details !== undefined) this.details = details
    }
  }

  const optionalText = (limit: number) => z.preprocess(value => typeof value === 'string' && value.trim() ? value.trim().slice(0, limit) : null, z.string().nullable())
  const foodAndBeverageTypeId = 2
  const loginSchema = z.object({
    appType: z.enum(['retail', 'restaurant']).optional(),
    mobileEmail: z.string().trim().min(1).max(255),
    password: z.string().min(1).max(128),
    // Older app builds send no device details; they share one 'unknown' device slot.
    deviceId: optionalText(191), deviceName: optionalText(255), platform: optionalText(50),
    // "Sign out on <device>" (my device is unavailable): after the password matches, ends the
    // other device's session instead of refusing the login. The user confirms a warning first.
    signOutOtherDevice: z.preprocess(value => value === true || value === 'true' || value === 1 || value === '1', z.boolean()),
    // Builds released before 05-11-2026 send the device's zone. It is accepted so they can
    // still log in, and never used.
    timeZone: optionalText(64),
    // Older clients use "app" and expect WRONG_APP on a mismatch.
    app: z.preprocess(value => typeof value === 'string' ? value.trim().toLowerCase() : value, z.enum(['retail', 'restaurant']).optional()),
  })
  const alertResponseSchema = z.object({ alertId: z.coerce.number().int().positive().safe(), response: z.enum(['me', 'not_me', 'dismissed']) })

  // Food & Beverage is the restaurant business type; restaurants use the restaurant app.
  export function isRestaurantBusinessType(name: string | null | undefined) {
    const value = name?.trim().toLowerCase() ?? ''
    return value === 'food & beverage' || value.includes('restaurant')
  }

  export const RESTAURANT_ACCOUNT_MESSAGE = 'This is a restaurant account. Please sign in with the ZenxPOS Restaurant app.'

  export type LoginContext = { ip?: string | null }

  const passwordSchema = z.object({
    oldPassword: z.string().min(1).max(128),
    newPassword: z.string().min(8).max(128).regex(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&]).+$/),
    confirmPassword: z.string().min(1).max(128),
  }).refine((body) => body.newPassword === body.confirmPassword, { message: 'Passwords do not match.' })

  function normalizeLaravelHash(value: string) {
    return value.startsWith('$2y$') ? `$2b$${value.slice(4)}` : value
  }

  function passwordVersion(value: string | null) {
    return createHash('sha256').update(value ?? '').digest('base64url').slice(0, 22)
  }

  function calendarDate(now: Date, zone: string) {
    const { year, month, day } = zonedParts(now, zone)
    return `${year}-${month}-${day}`
  }

  function addDays(isoDate: string, days: number) {
    return new Date(Date.parse(`${isoDate}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)
  }

  // A contract keeps full access for `graceDays` after its end date; after that the
  // client is inactive and only the renewal routes work.
  export function contractState(account: Account, now: Date, graceDays: number) {
    const today = calendarDate(now, validTimeZone(account.client.timeZone) ?? DEFAULT_TIME_ZONE)
    const start = account.client.startDate?.toISOString().slice(0, 10)
    const end = account.client.endDate?.toISOString().slice(0, 10)
    const daysLeft = end ? Math.round((Date.parse(end) - Date.parse(today)) / 86_400_000) : null
    if (!start || !end || today < start) return { active: false, inGrace: false, endDate: end ?? null, graceEndsOn: null, graceDaysLeft: 0, daysLeft }
    const graceEndsOn = addDays(end, graceDays)
    const inGrace = end < today && today <= graceEndsOn
    return { active: today <= graceEndsOn, inGrace, endDate: end, graceEndsOn, graceDaysLeft: inGrace ? Math.round((Date.parse(graceEndsOn) - Date.parse(today)) / 86_400_000) : 0, daysLeft }
  }

  function deviceLabel(name: string | null, platform: string | null) {
    return name ?? (platform ? `${platform} device` : 'another device')
  }

  function safeId(value: bigint) {
    const result = Number(value)
    if (!Number.isSafeInteger(result)) throw new Error('Database ID exceeds the legacy JSON number range.')
    return result
  }

  function groupPermissions(rows: PermissionRow[], includePriority: boolean) {
    const groups = new Map<bigint, Record<string, unknown>>()
    for (const row of rows) {
      let group = groups.get(row.featureId)
      if (!group) {
        group = { featureId: safeId(row.featureId), feature: row.feature, subFeatures: [] }
        if (includePriority) group.featurePriority = row.featurePriority
        groups.set(row.featureId, group)
      }
      const subFeature: Record<string, unknown> = {
        subFeatureId: row.subFeatureId === null ? null : safeId(row.subFeatureId),
        subFeature: row.subFeature, view: row.view, add: row.add, edit: row.edit,
      }
      if (includePriority) subFeature.subfeaturePriority = row.subFeaturePriority
      ;(group.subFeatures as Record<string, unknown>[]).push(subFeature)
    }
    return [...groups.values()]
  }

  export class AuthService {
    private readonly store: AuthStore
    private readonly config: AuthConfig
    private readonly now: () => Date
    private readonly sessions?: SessionStore
    private readonly settings?: PlatformSettingsStore
    private readonly locator?: IpLocator

    constructor(store: AuthStore, config: AuthConfig, now = () => new Date(), options: { sessions?: SessionStore; settings?: PlatformSettingsStore; locator?: IpLocator } = {}) {
      this.store = store
      this.config = config
      this.now = now
      if (options.sessions) this.sessions = options.sessions
      if (options.settings) this.settings = options.settings
      if (options.locator) this.locator = options.locator
    }

    private async contract(account: Account) {
      return contractState(account, this.now(), await this.settings?.renewalGraceDays() ?? 0)
    }

    private async assertContract(account: Account) {
      // The code lets apps send the user to renewal instead of failing each screen.
      if (!(await this.contract(account)).active) throw new ApiError(422, 'Client account is inactive or contract expired.', { code: 'CONTRACT_EXPIRED' })
    }

    private async token(account: Account, sessionId?: string) {
      return new SignJWT({ cid: account.user.clientId.toString(), pv: passwordVersion(account.user.passwordHash), ...(sessionId ? { sid: sessionId } : {}) })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setSubject(account.user.id.toString()).setIssuer(this.config.jwtIssuer).setAudience(this.config.jwtAudience)
        .setIssuedAt().setExpirationTime(this.config.jwtLifetime).sign(this.config.jwtSecret)
    }

    private async purchaseAccess(account: Account) {
      return await this.store.listPurchaseAccess?.(account.user.clientId, account.user.roleId, account.user.isAdmin === 1) ?? {}
    }

    private async aiEnabled(account: Account) {
      return await this.store.aiEnabled?.(account.client.id) ?? true
    }

    // purchaseAccess: purchase screens the user may use ({ orders: { view, add, edit }, ... }): the
    // role's (the primary admin: all) within what super admin allows the store. The store's plan
    // decides whether Purchase opens at all. aiEnabled: ZenxPOS AI is on for the store.
    private user(account: Account, permissions: PermissionRow[], token?: string, priority = false, renewalRequired = false, purchaseAccess: PurchaseAccess = {}, aiEnabled = true) {
      return {
        id: safeId(account.user.id), name: account.user.name, mobile: account.user.mobile, email: account.user.email,
        businessTypeId: account.client.businessTypeId, businessType: account.businessType,
        roleId: account.user.roleId, roleTitle: account.roleTitle, isAdmin: account.user.isAdmin ?? 0, clientId: safeId(account.client.id),
        businessName: account.client.businessName, logo: account.client.logo, address: account.client.address,
        city: account.client.city, ...(token ? { token } : {}), renewalRequired, permissions: groupPermissions(permissions, priority), purchaseAccess, aiEnabled,
      }
    }

    async login(input: unknown, context: LoginContext = {}) {
      const parsed = loginSchema.safeParse(input)
      if (!parsed.success || (parsed.data.app && parsed.data.appType && parsed.data.app !== parsed.data.appType)) {
        throw new ApiError(422, 'Invalid login details.')
      }
      const account = await this.store.findAccountByLogin(parsed.data.mobileEmail)
      if (!account?.user.passwordHash || !await compare(parsed.data.password, normalizeLaravelHash(account.user.passwordHash))) {
        throw new ApiError(422, 'Invalid email/mobile or password.')
      }
      const app = parsed.data.appType ?? parsed.data.app ?? 'retail'
      const restaurant = account.client.businessTypeId === foodAndBeverageTypeId || isRestaurantBusinessType(account.businessType)
      if ((app === 'restaurant') !== restaurant) {
        const appName = restaurant ? 'Restaurant' : 'Retail'
        const message = `Please use the Zenx POS ${appName} app to sign in with this email or mobile number.`
        if (parsed.data.app && !parsed.data.appType) {
          throw new ApiError(403, restaurant ? RESTAURANT_ACCOUNT_MESSAGE : message, { code: 'WRONG_APP' })
        }
        throw new ApiError(422, message, { code: 'APP_TYPE_MISMATCH' })
      }
      const [permissions, purchaseAccess, aiEnabled] = await Promise.all([this.store.listPermissions(account.user.clientId, account.user.roleId), this.purchaseAccess(account), this.aiEnabled(account)])
      if (permissions.length === 0 && Object.keys(purchaseAccess).length === 0) throw new ApiError(422, 'No menu access assigned. Contact store admin.')
      const sessionId = this.sessions ? randomBytes(32).toString('hex') : undefined
      const token = await this.token(account, sessionId)
      if (this.sessions && sessionId) {
        const device = { deviceId: parsed.data.deviceId ?? 'unknown', deviceName: parsed.data.deviceName, platform: parsed.data.platform, ipAddress: context.ip ?? null, location: await this.locator?.locate(context.ip ?? null) ?? null }
        const opened = await this.sessions.open(account.user.clientId, account.user.id, sessionId, device, new Date(decodeJwt(token).exp! * 1000), await this.settings?.maxDevicesPerUser() ?? 1, parsed.data.signOutOtherDevice)
        if (opened.opened && opened.signedOut.length) {
          await this.store.recordAudit(account, 'login_takeover', `Signed in on ${deviceLabel(device.deviceName, device.platform)}; signed out ${opened.signedOut.map(other => deviceLabel(other.deviceName, other.platform)).join(', ')}`)
        }
        if (!opened.opened) {
          await this.sessions.recordAlert(account.user.clientId, account.user.id, device).catch(() => undefined)
          await this.store.recordAudit(account, 'login_blocked', `Login blocked on ${deviceLabel(device.deviceName, device.platform)}; already active on ${deviceLabel(opened.blockedBy.deviceName, opened.blockedBy.platform)}`)
          const active = opened.blockedBy
          const where = `${deviceLabel(active.deviceName, active.platform)}${active.location ? ` (${active.location})` : ''}`
          throw new ApiError(409, opened.limit === 1
            ? `This account is already logged in on ${where}. Log out there first, or ask your administrator to sign that device out.`
            : `This account is already logged in on ${opened.limit} devices, including ${where}. Log out on one of them first.`, {
            code: 'SESSION_ACTIVE_ELSEWHERE', deviceLimit: opened.limit, canSignOutOtherDevice: true,
            activeDevice: { deviceName: active.deviceName, platform: active.platform, location: active.location, loggedInAt: active.createdAt, lastActiveAt: active.lastSeenAt },
          })
        }
      }
      await this.rememberTimeZone(account, context.ip ?? null)
      await this.store.recordAudit(account, 'login', `${account.user.name ?? 'User'} logged in`)
      const contract = await this.contract(account)
      return { user: { ...this.user(account, permissions, token, false, !contract.active, purchaseAccess, aiEnabled), contract: { endDate: contract.endDate, inGrace: contract.inGrace, graceEndsOn: contract.graceEndsOn, graceDaysLeft: contract.graceDaysLeft, daysLeft: contract.daysLeft }, ...this.clock(account) } }
    }

    // The store's zone comes from the IP lookup at its first login and is then kept; super
    // admin changes it on purpose. A device's own timezone setting is never used: devices
    // (emulators, tablets set to another zone) must not move the store's business day.
    private async rememberTimeZone(account: Account, ip: string | null) {
      if (validTimeZone(account.client.timeZone)) return
      const detected = validTimeZone(await this.locator?.timeZone?.(ip).catch(() => null))
      if (!detected) return
      await this.store.setTimeZone?.(account.client.id, detected)
      account.client.timeZone = detected
    }

    // Server time and the store's business date, so the app never trusts the device clock.
    clock(account: Account, now = this.now()) {
      const timeZone = validTimeZone(account.client.timeZone) ?? DEFAULT_TIME_ZONE
      return { timeZone, serverTime: now.toISOString(), businessDate: businessDateText(now, timeZone) }
    }

    async logout(account: Account) {
      if (account.sessionId) await this.sessions?.revoke(account.sessionId, 'logout')
    }

    async loginAlerts(account: Account) {
      const alerts = await this.sessions?.pendingAlerts(account.user.id) ?? []
      return { alerts: alerts.map(alert => ({ id: safeId(alert.id), deviceName: alert.deviceName, platform: alert.platform, location: alert.location, attemptedAt: alert.attemptedAt })) }
    }

    async respondLoginAlert(account: Account, input: unknown) {
      const parsed = alertResponseSchema.safeParse(input)
      if (!parsed.success) throw new ApiError(422, 'Invalid login alert response.')
      if (!await this.sessions?.respondAlert(account.user.id, BigInt(parsed.data.alertId), parsed.data.response)) throw new ApiError(404, 'Login alert not found.')
      if (parsed.data.response === 'not_me') await this.store.recordAudit(account, 'login_alert', 'User reported an unrecognised login attempt')
    }

    private async authenticatedAccount(header: string | undefined) {
      const match = /^Bearer\s+([^\s]+)$/i.exec(header ?? '')
      if (!match) throw new ApiError(401, 'Unauthorized.')
      try {
        const verified = await jwtVerify(match[1], this.config.jwtSecret, {
          algorithms: ['HS256'], issuer: this.config.jwtIssuer, audience: this.config.jwtAudience,
        })
        if (!/^\d+$/.test(verified.payload.sub ?? '') || !/^\d+$/.test(String(verified.payload.cid ?? ''))) throw new Error('claims')
        const account = await this.store.findAccountByIdentity(BigInt(verified.payload.sub!), BigInt(String(verified.payload.cid)))
        if (!account || verified.payload.pv !== passwordVersion(account.user.passwordHash)) throw new Error('account')
        // Tokens issued before single-device sessions carry no sid and stay valid until they expire.
        const sessionId = typeof verified.payload.sid === 'string' ? verified.payload.sid : undefined
        if (sessionId && this.sessions && !await this.sessions.isActive(sessionId, account.user.id)) {
          const reason = await this.sessions.endedReason?.(sessionId, account.user.id).catch(() => null)
          throw new ApiError(401, reason === 'signed_in_elsewhere'
            ? 'You were signed out because this account was signed in on another device. If that was not you, change your password.'
            : 'Your session has ended. Please log in again.', { code: 'SESSION_ENDED', ...(reason === 'signed_in_elsewhere' ? { reason } : {}) })
        }
        return sessionId ? { ...account, sessionId } : account
      } catch (error) {
        if (error instanceof ApiError) throw error
        throw new ApiError(401, 'Unauthorized.')
      }
    }

    async authenticate(header: string | undefined) {
      const account = await this.authenticatedAccount(header)
      await this.assertContract(account)
      return account
    }

    authenticateForRenewal(header: string | undefined) {
      return this.authenticatedAccount(header)
    }

    async changePassword(account: Account, input: unknown) {
      const parsed = passwordSchema.safeParse(input)
      if (!parsed.success) {
        const mismatch = parsed.error.issues.find((issue) => issue.message === 'Passwords do not match.')
        throw new ApiError(422, mismatch?.message ?? 'Password must have at least 8 characters, including uppercase, lowercase, number, and @$!%*?&.')
      }
      if (!account.user.passwordHash || !await compare(parsed.data.oldPassword, normalizeLaravelHash(account.user.passwordHash))) {
        throw new ApiError(400, 'Old password is incorrect.')
      }
      if (await compare(parsed.data.newPassword, normalizeLaravelHash(account.user.passwordHash))) {
        throw new ApiError(422, 'New password must be different from the old password.')
      }
      await this.store.changePassword(account, account.user.passwordHash, await hash(parsed.data.newPassword, 12))
    }

    async permissions(account: Account) {
      await this.assertContract(account)
      const [rows, purchaseAccess, aiEnabled] = await Promise.all([this.store.listPermissions(account.user.clientId, account.user.roleId), this.purchaseAccess(account), this.aiEnabled(account)])
      if (rows.length === 0 && Object.keys(purchaseAccess).length === 0) throw new ApiError(422, 'No menu access assigned. Contact store admin.')
      return { user: this.user(account, rows, undefined, true, false, purchaseAccess, aiEnabled) }
    }

    async profile(account: Account) {
      const profile = await this.store.getProfile(account.user.clientId)
      if (!profile) throw new ApiError(404, 'Profile not found.')
      return profile
    }
  }

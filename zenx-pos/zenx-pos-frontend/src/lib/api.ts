// Same-origin requests use the explicit public-endpoint rewrites in next.config.ts.
// A public URL can override this when the website and API are hosted separately.
export const apiBaseUrl = process.env.NEXT_PUBLIC_API_BASE_URL?.trim().replace(/\/$/, '') || '/api'

export type BusinessType = { id: number; name: string }

/** A subscription plan currently on sale, as managed by the super admin. Prices are null when super admin hides them. */
export type Plan = {
  id: number
  name: string
  tagline: string | null
  mrp: number | null
  offerPrice: number | null
  discountPercent: number
  period: string
  modules: string[]
  moduleLabels: string[]
  features: string[]
  priceNote: string | null
  sortOrder: number
  active: boolean
}

export type EnquiryInput = {
  type: 'quote' | 'contact'
  /** A plan name currently on sale, 'Help me choose', or null for contact messages. */
  selectedPlan: string | null
  submissionId: string
  businessName: string
  contactPersonName: string
  mobile: string
  email: string
  businessTypeId: number | null
  city: string | null
  subject: string
  message: string
}

export async function businessTypes(): Promise<BusinessType[]> {
  const response = await fetch(`${apiBaseUrl}/registrationBusinessTypes`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) })
  if (!response.ok) return []
  const body = (await response.json()) as { data?: BusinessType[] }
  return Array.isArray(body.data) ? body.data : []
}

const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim() !== '') : []
const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : null
const amount = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null

function toPlan(row: unknown): Plan | null {
  if (!row || typeof row !== 'object') return null
  const value = row as Record<string, unknown>
  const name = text(value.name)
  const offerPrice = amount(value.offerPrice)
  if (!name || value.active === false) return null
  const mrp = offerPrice === null ? null : amount(value.mrp) ?? offerPrice
  const modules = strings(value.modules)
  const labels = Array.isArray(value.moduleLabels) ? value.moduleLabels : []
  return {
    id: typeof value.id === 'number' ? value.id : 0,
    name, offerPrice, mrp,
    tagline: text(value.tagline),
    discountPercent: amount(value.discountPercent) ?? 0,
    period: text(value.period) ?? 'month',
    modules,
    moduleLabels: modules.map((module, index) => text(labels[index]) ?? module),
    features: strings(value.features),
    priceNote: text(value.priceNote),
    sortOrder: typeof value.sortOrder === 'number' ? value.sortOrder : 0,
    active: true,
  }
}

/** How super admin shows plans: with prices, without prices ("contact us"), or not at all. */
export type PlanDisplay = 'show' | 'contact' | 'hidden'

/** Live plans in display order. Throws when they cannot be loaded, so callers can fall back. */
export async function plans(): Promise<{ display: PlanDisplay; plans: Plan[] }> {
  const response = await fetch(`${apiBaseUrl}/plans`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) })
  if (!response.ok) throw new Error(`Plans request failed (${response.status}).`)
  const body = (await response.json()) as { success?: boolean; data?: unknown; display?: unknown }
  if (body.success === false || !Array.isArray(body.data)) throw new Error('Plans response was not understood.')
  const display: PlanDisplay = body.display === 'contact' || body.display === 'hidden' ? body.display : 'show'
  const list = body.data.map(toPlan).filter((plan): plan is Plan => plan !== null).sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id)
  // A plan without a price can only be shown as "contact us".
  return { display: display === 'show' && list.some(plan => plan.offerPrice === null) ? 'contact' : display, plans: display === 'hidden' ? [] : list }
}

/** Indian-style rupees: ₹249, ₹1,299, ₹1,299.50. */
export function formatRupees(value: number): string {
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: Number.isInteger(value) ? 0 : 2, maximumFractionDigits: 2 }).format(value)
}

/** Persists a website enquiry for the authenticated super-admin inbox. */
export async function sendEnquiry(input: EnquiryInput): Promise<string> {
  let response: Response
  try {
    response = await fetch(`${apiBaseUrl}/website-enquiries`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(20_000),
    })
  } catch {
    throw new Error('We could not confirm your submission. Please try again; retrying the same request will not create a duplicate.')
  }
  const body = (await response.json().catch(() => ({}))) as { success?: boolean; message?: string; errors?: string }
  if (!response.ok) throw new Error(body.errors || 'Something went wrong. Please try again, or call or email us.')
  if (!body.success) throw new Error('We could not confirm your submission. Please try again.')
  return body.message || 'Thank you! Our team will contact you shortly.'
}

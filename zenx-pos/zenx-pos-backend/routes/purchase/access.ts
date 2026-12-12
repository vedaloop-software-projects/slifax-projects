import type { RequestHandler } from 'express'
import type { AuthenticatedLocals } from '../../middlewares/auth/authenticate.ts'
import type { Account } from '../../models/auth/contracts.ts'
import { purchaseAreaName, type PurchaseAccess, type PurchaseArea } from '../../models/access/purchase.ts'
import { ApiError } from '../auth/service.ts'

export type PurchaseAction = 'view' | 'add' | 'edit'
// areas: the screens whose access opens the route ('any' = any purchase screen, for shared
// look-ups such as products and suppliers in a document's pickers).
export type PurchaseRule = { areas: PurchaseArea[] | 'any'; action: PurchaseAction }

// Which purchase screen a route belongs to, and whether it reads (view), creates (add) or
// changes (edit). Some reads serve other screens too: a GRN is made from a purchase order, and
// invoices and returns are made from GRNs.
export function purchaseRule(method: 'GET' | 'POST', path: string): PurchaseRule {
  const parts = path.replace(/^\/purchase\/?/, '').split('/').filter(Boolean)
  const [head = '', second = '', third = ''] = parts
  const read = method === 'GET'
  const action = (create: boolean): PurchaseAction => (read ? 'view' : create ? 'add' : 'edit')
  const one = parts.length === 1
  switch (head) {
    case 'dashboard': return { areas: ['dashboard'], action: 'view' }
    case 'analytics': return { areas: ['analytics'], action: 'view' }
    case 'states': case 'products': return { areas: 'any', action: 'view' }
    case 'suppliers':
      if (second === 'options') return { areas: 'any', action: 'view' }
      if (third === 'ledger') return { areas: ['ledger'], action: 'view' }
      if (third === 'open-items') return { areas: ['payments'], action: 'view' }
      if (third === 'references') return { areas: ['suppliers', 'notes'], action: 'view' }
      return { areas: ['suppliers'], action: action(one || second === 'import') }
    case 'product-settings': case 'product-sourcing': return { areas: ['suppliers'], action: action(false) }
    case 'auto-po': return { areas: ['orders'], action: second === 'suggest' ? 'view' : 'add' }
    case 'orders': return { areas: read ? ['orders', 'grn'] : ['orders'], action: action(one) }
    case 'grns': return { areas: read ? ['grn', 'invoices', 'returns'] : ['grn'], action: action(one) }
    case 'invoices': return { areas: ['invoices'], action: action(one) }
    case 'returns': return { areas: ['returns'], action: action(one) }
    case 'notes': case 'debit-notes': case 'credit-notes': return { areas: ['notes'], action: action(one) }
    case 'reports': return { areas: ['reports'], action: 'view' }
    case 'outstanding': return { areas: ['outstanding'], action: 'view' }
    case 'payments': return { areas: ['payments'], action: action(one) }
  }
  throw new Error(`No purchase access rule for ${method} ${path}.`)
}

// access: what the user may use (models/access/purchase.ts loadPurchaseAccess): the role's
// access, or everything for the store's primary admin, within what super admin allows the store.
export function purchaseAllowed(access: PurchaseAccess, rule: PurchaseRule) {
  const areas = rule.areas === 'any' ? Object.keys(access) as PurchaseArea[] : rule.areas
  return areas.some(area => {
    const grant = access[area]
    if (!grant) return false
    return rule.areas === 'any' ? Boolean(grant.view || grant.add || grant.edit) : grant[rule.action] === 1
  })
}

const verbs: Record<PurchaseAction, string> = { view: 'open', add: 'create in', edit: 'change' }

// Runs after authenticate and the plan check.
export const requirePurchaseAccess = (load: (account: Account) => Promise<PurchaseAccess>, rule: PurchaseRule): RequestHandler => (_request, response, next) => {
  const account = (response.locals as AuthenticatedLocals).account
  load(account).then((access) => {
    if (purchaseAllowed(access, rule)) { next(); return }
    const name = rule.areas === 'any' ? 'Purchase' : purchaseAreaName(rule.areas[0]!)
    const ask = account.user.isAdmin === 1 ? 'Contact ZenxPOS support to add it to your store.' : 'Ask your store admin to allow it in Access Levels.'
    next(new ApiError(403, `You do not have access to ${verbs[rule.action]} ${name}. ${ask}`, { code: 'PURCHASE_ACCESS_DENIED', area: rule.areas === 'any' ? null : rule.areas[0], action: rule.action }))
  }, next)
}

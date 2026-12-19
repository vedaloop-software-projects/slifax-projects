import type { Account } from '../../models/auth/contracts.ts'
import type { CredentialVault } from '../../models/integrations/credential-vault.ts'
import type { IntegrationStore } from '../../models/integrations/contracts.ts'
import { RISKEDGE_API, RiskEdgeError, RiskEdgeGateway } from '../../models/riskedge/gateway.ts'
import {
  clientIdOfShop, contentHash, draftNumberText, expiryDate, exportSchema, externalShopId, firstProblem, FLAG_TEXT, lineTaxable, matchLine,
  recalculatedTotal, reviewFlags, verifySignature, type ExportedInvoice,
} from '../../models/riskedge/invoice.ts'
import type { ImportContent, ImportRow, ImportStatus, InvoiceImportStore } from '../../models/riskedge/prisma-store.ts'
import { ApiError } from '../auth/service.ts'

const PROVIDER = 'riskedge'

// Webhook answer: Invoice Vision shows `message` to the shop owner word for word (except on 401).
export type WebhookReply = { status: number; body: Record<string, unknown> }
const refuse = (status: number, code: string, message: string): WebhookReply => ({ status, body: { error: { code, message } } })

type GrnSaver = { saveGrn(account: Account, grnId: bigint | null, body: unknown): Promise<{ id: bigint; number: string; status: string }> }

// The id Invoice Vision knows this cashier by. RiskEdge links each cashier once, so it must not
// change: the user's login mobile, or the user id when there is none.
export const posUserId = (account: Account) => account.user.mobile?.trim() || `zenx-${account.client.id}-u${account.user.id}`

// Purchase screens show and send dates as DD-MM-YYYY.
const dayText = (iso: string | null) => iso ? iso.split('-').reverse().join('-') : null
const isoDate = (value: Date | null) => value ? dayText(value.toISOString().slice(0, 10)) : null
const parseDate = (value: string | null | undefined) => value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : null
const parseTimestamp = (value: string | null | undefined) => { const date = value ? new Date(value) : null; return date && !Number.isNaN(date.getTime()) ? date : null }

export class RiskEdgeService {
  private readonly store: InvoiceImportStore
  private readonly integrations: IntegrationStore
  private readonly grns: GrnSaver
  private readonly vault?: CredentialVault
  private readonly gateway: RiskEdgeGateway
  private readonly clock: () => Date
  constructor(store: InvoiceImportStore, integrations: IntegrationStore, grns: GrnSaver, vault?: CredentialVault, gateway = new RiskEdgeGateway(), clock: () => Date = () => new Date()) {
    this.store = store; this.integrations = integrations; this.grns = grns; this.vault = vault; this.gateway = gateway; this.clock = clock
  }

  // The store's Invoice Vision settings from super admin (Integrations), or null when it is not switched on.
  private async settings(clientId: bigint) {
    const integration = await this.integrations.findActive(clientId, PROVIDER)
    if (!integration || !this.vault) return null
    const credentials = this.vault.decrypt(integration.encryptedCredentials, clientId, PROVIDER)
    const config = integration.publicConfig && typeof integration.publicConfig === 'object' && !Array.isArray(integration.publicConfig) ? integration.publicConfig as Record<string, unknown> : {}
    const override = typeof config.apiBaseUrl === 'string' && /^https:\/\/[^\s/]+/i.test(config.apiBaseUrl) ? config.apiBaseUrl : null
    return {
      baseUrl: override ?? RISKEDGE_API[integration.environment] ?? RISKEDGE_API.sandbox,
      clientCode: credentials.clientCode?.trim() ?? '', ssoSecret: credentials.ssoSecret?.trim() ?? '', webhookSecret: credentials.webhookSecret?.trim() ?? '',
    }
  }

  // ---------------------------------------------------------------- sign-in link (app button)

  async launch(account: Account) {
    if (!this.vault) throw new ApiError(503, 'Integration security is not configured on the server. Contact ZenxPOS support.')
    const settings = await this.settings(account.client.id)
    if (!settings) throw new ApiError(409, 'Invoice Vision is not switched on for your store. Contact ZenxPOS support to add it.', { code: 'RISKEDGE_NOT_ENABLED' })
    if (!settings.clientCode || !settings.ssoSecret) throw new ApiError(409, 'Invoice Vision is not fully set up for your store. Contact ZenxPOS support.', { code: 'RISKEDGE_NOT_ENABLED' })
    try {
      const link = await this.gateway.launchLink(settings.baseUrl, settings.ssoSecret, { clientCode: settings.clientCode, posUserId: posUserId(account) })
      return { url: link.url, expiresAt: link.expiresAt, externalShopId: externalShopId(account.client.id) }
    } catch (error) {
      if (error instanceof RiskEdgeError) throw new ApiError(502, `Invoice Vision could not open: ${error.message}`)
      throw error
    }
  }

  // ---------------------------------------------------------------- POS Export webhook

  async receive(rawBody: Buffer | undefined, headers: { timestamp?: string; signature?: string; event?: string }): Promise<WebhookReply> {
    if (!rawBody?.length) return refuse(400, 'invalid_body', 'The request had no JSON body.')
    let body: Record<string, unknown>
    try { body = JSON.parse(rawBody.toString('utf8')) } catch { return refuse(400, 'invalid_body', 'The request body is not valid JSON.') }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return refuse(400, 'invalid_body', 'The request body is not a JSON object.')
    const clientId = clientIdOfShop(body.externalShopId)
    const settings = clientId ? await this.settings(clientId) : null
    if (!clientId || !settings) return refuse(404, 'shop_not_linked', 'This shop is not linked to Invoice Vision in ZenxPOS. Contact ZenxPOS support.')
    if (!settings.webhookSecret || !verifySignature(rawBody, headers.timestamp, headers.signature, settings.webhookSecret, this.clock().getTime())) return refuse(401, 'invalid_signature', 'Could not send. Contact support.')
    const event = headers.event ?? (typeof body.event === 'string' ? body.event : '')
    if (event !== 'invoice.exported') return refuse(400, 'unknown_event', `ZenxPOS does not take ${event || 'this'} event.`)

    const parsed = exportSchema.safeParse(body)
    if (!parsed.success) return refuse(422, 'invalid_invoice', firstProblem(parsed.error))
    const invoice = parsed.data, documentId = invoice.documentId, now = this.clock()
    const hash = contentHash(body), existing = await this.store.findByDocument(clientId, documentId)
    if (existing) {
      const draftNumber = draftNumberText(existing.draftNumber)
      // A bill the owner deleted comes back as pending when it is sent again, even unchanged.
      if (existing.contentHash === hash && existing.status !== 'discarded') { await this.store.touch(clientId, existing.id, now); return { status: 200, body: { status: 'duplicate', draftNumber } } }
      if (existing.status === 'converted') return refuse(409, 'already_posted', `This bill was already moved into a GRN in ZenxPOS (${draftNumber}). Make the change on the GRN.`)
    }

    const supplierGstin = invoice.supplier.gstin?.toUpperCase() ?? null
    if (!existing) {
      const same = await this.store.findSameBill(clientId, { supplierInvoiceNo: invoice.invoice.number, supplierGstin, supplierName: invoice.supplier.name, documentId })
      if (same) return refuse(409, 'duplicate_bill', `Bill ${invoice.invoice.number} from ${invoice.supplier.name} was already sent to ZenxPOS as ${draftNumberText(same.draftNumber)}.`)
    }
    const content = await this.review(clientId, invoice, body, hash, supplierGstin)
    if (content.supplierId && !existing) {
      const entered = await this.store.enteredBill(clientId, content.supplierId, invoice.invoice.number)
      if (entered) return refuse(409, 'already_posted', `Bill ${invoice.invoice.number} from ${invoice.supplier.name} is already entered in ZenxPOS as ${entered}.`)
    }
    if (existing) {
      if (!await this.store.replace(clientId, existing.id, content, now)) return refuse(409, 'already_posted', `This bill was already moved into a GRN in ZenxPOS (${draftNumberText(existing.draftNumber)}). Make the change on the GRN.`)
      return { status: 200, body: { status: 'updated', draftNumber: draftNumberText(existing.draftNumber), flags: content.flags } }
    }
    const draftNumber = await this.store.create(clientId, documentId, content, now)
    return { status: 201, body: { status: 'created', draftNumber: draftNumberText(draftNumber), flags: content.flags } }
  }

  // Supplier and products matched, and the flags the owner must check.
  private async review(clientId: bigint, invoice: ExportedInvoice, body: Record<string, unknown>, hash: string, supplierGstin: string | null): Promise<ImportContent> {
    const [supplierId, catalog, storeGstin] = await Promise.all([
      this.store.matchSupplier(clientId, supplierGstin, invoice.supplier.name), this.store.catalog(clientId, invoice.lines), this.store.storeGstin(clientId),
    ])
    const matches = invoice.lines.map(line => matchLine(line, catalog))
    return {
      contentHash: hash, supplierName: invoice.supplier.name, supplierGstin, supplierId, supplierInvoiceNo: invoice.invoice.number,
      supplierInvoiceDate: parseDate(invoice.invoice.date), grandTotal: invoice.totals.grandTotal, lineCount: invoice.lines.length,
      flags: reviewFlags(invoice, { supplierMatched: Boolean(supplierId), matches, storeGstin }), payload: body, matches,
      exportedBy: invoice.exportedBy, exportedAt: parseTimestamp(invoice.exportedAt),
    }
  }

  // ---------------------------------------------------------------- owner's review in the app

  async list(account: Account, query: unknown) {
    const raw = typeof (query as { status?: unknown } | null)?.status === 'string' ? (query as { status: string }).status : 'pending'
    const status = raw === 'all' ? null : (['pending', 'converted', 'discarded'].includes(raw) ? raw as ImportStatus : 'pending')
    const [rows, integration, providers] = await Promise.all([this.store.list(account.client.id, status), this.integrations.findActive(account.client.id, PROVIDER), this.integrations.listForTenant(account.client.id)])
    // enabled: super admin has switched it on (the app shows Open Invoice Vision). requested: the store
    // asked for it (POST /api/integrations/riskedge/request) and support has not set it up yet.
    const request = providers.find(provider => provider.code === PROVIDER)?.requestStatus ?? null
    return { enabled: Boolean(integration), requested: !integration && (request === 'requested' || request === 'in_review'), rows: rows.map(row => this.summary(row)) }
  }

  private summary(row: ImportRow) {
    return {
      id: row.id, draftNumber: draftNumberText(row.draftNumber), status: row.status, supplierName: row.supplierName, supplierGstin: row.supplierGstin, supplierId: row.supplierId,
      supplierInvoiceNo: row.supplierInvoiceNo, supplierInvoiceDate: isoDate(row.supplierInvoiceDate), grandTotal: row.grandTotal, lineCount: row.lineCount,
      flags: row.flags.map(code => ({ code, text: FLAG_TEXT[code] ?? code.replaceAll('_', ' ') })), exportedBy: row.exportedBy, receivedAt: row.updatedAt.toISOString(), grnId: row.grnId,
    }
  }

  async get(account: Account, id: bigint) {
    const row = await this.store.get(account.client.id, id)
    if (!row) throw new ApiError(404, 'This Invoice Vision bill was not found.')
    const parsed = exportSchema.safeParse(row.payload)
    if (!parsed.success) throw new ApiError(422, 'This Invoice Vision bill could not be read. Send it again from Invoice Vision.')
    const invoice = parsed.data, totals = invoice.totals
    const variants = await this.store.variants(account.client.id, row.matches.flatMap(match => match ? [BigInt(match.variantId)] : []))
    const charges = [
      ...(totals.freight ? [`Freight ${totals.freight}`] : []), ...(totals.tcs ? [`TCS ${totals.tcs}`] : []),
      ...(totals.otherCharges ?? []).flatMap(charge => charge.amount ? [`${charge.label ?? 'Other charge'} ${charge.amount}`] : []),
    ]
    const remarks = [
      `From Invoice Vision (${draftNumberText(row.draftNumber)}).`, ...(charges.length ? [`Charges on the bill: ${charges.join(', ')}.`] : []),
      ...(invoice.invoice.ewayBillNo ? [`E-way bill ${invoice.invoice.ewayBillNo}.`] : []), ...(invoice.invoice.irn ? [`IRN ${invoice.invoice.irn}.`] : []),
    ].join(' ')
    return {
      ...this.summary(row),
      invoice: invoice.invoice, supplier: invoice.supplier, buyer: invoice.buyer ?? null, totals, recalculatedTotal: recalculatedTotal(invoice),
      source: invoice.source ?? null, other: invoice.other ?? null, annotations: invoice.annotations ?? null, extra: invoice.extra ?? null,
      // What the GRN form starts from; lines with no variantId need the owner to pick the product.
      grnDraft: {
        supplierId: row.supplierId, invoiceAvailable: 1, supplierInvoiceNo: invoice.invoice.number, supplierInvoiceDate: dayText(invoice.invoice.date),
        vehicleNo: invoice.invoice.vehicleNo, remarks,
        lines: invoice.lines.map((line, index) => {
          const match = row.matches[index] ?? null, product = match ? variants.get(BigInt(match.variantId)) ?? null : null, taxable = lineTaxable(line)
          const gross = line.gross ?? line.qty * (line.rate ?? 0)
          const discountPercent = line.discountPercent ?? (line.discountAmount && gross > 0 ? Math.round(line.discountAmount / gross * 10000) / 100 : 0)
          return {
            // A product that matched but is now inactive is left for the owner to pick again.
            variantId: product ? String(product.variantId) : null, matchedBy: product ? match!.matchedBy : null,
            product: product ? {
              productId: String(product.productId), productName: product.name, productCode: product.productCode, variantCode: product.variantCode, eanCode: product.eanCode,
              packSize: product.packSize, hsn: product.hsn, baseUnit: product.baseUnit, taxPercent: product.taxPercent, mrp: product.mrp, salePrice: product.salePrice,
            } : null,
            description: line.description, hsn: line.hsn, ean: line.ean, itemCode: line.itemCode, unit: line.unit, packSize: line.packSize, gstPercent: line.gstPercent,
            receivedQty: line.qty, freeQty: line.freeQty ?? 0, rate: line.rate ?? Math.round(taxable / line.qty * 100) / 100, mrp: line.mrp, discountPercent,
            schemeAmount: line.schemeAmount, batchNo: line.batch, expiryDate: dayText(expiryDate(line.expiry)), taxable, net: line.net,
          }
        }),
      },
    }
  }

  // The owner saves the reviewed bill as a GRN (same body and checks as POST /purchase/grns).
  async createGrn(account: Account, id: bigint, body: unknown) {
    const row = await this.store.get(account.client.id, id)
    if (!row) throw new ApiError(404, 'This Invoice Vision bill was not found.')
    if (row.status !== 'pending') throw new ApiError(409, row.status === 'converted' ? 'This bill is already a GRN.' : 'This bill was deleted. Send it again from Invoice Vision.')
    const now = this.clock()
    if (!await this.store.claim(account.client.id, id, account.user.id, now)) throw new ApiError(409, 'This bill is already a GRN.')
    try {
      const grn = await this.grns.saveGrn(account, null, body)
      await this.store.finish(account.client.id, id, grn.id, this.clock())
      return { ...grn, draftNumber: draftNumberText(row.draftNumber) }
    } catch (error) {
      await this.store.release(account.client.id, id, this.clock())
      throw error
    }
  }

  async discard(account: Account, id: bigint) {
    const row = await this.store.get(account.client.id, id)
    if (!row) throw new ApiError(404, 'This Invoice Vision bill was not found.')
    if (!await this.store.discard(account.client.id, id, account.user.id, this.clock())) throw new ApiError(409, row.status === 'converted' ? 'This bill is already a GRN and cannot be deleted here.' : 'This bill was already deleted.')
    return { id, status: 'discarded' }
  }
}

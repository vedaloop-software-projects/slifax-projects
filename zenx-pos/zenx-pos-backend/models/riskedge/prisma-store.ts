import { Prisma, type PrismaClient } from '@prisma/client'
import { nextNumber, variantInfo, type VariantInfo } from '../purchase/shared.ts'
import type { CatalogVariant, ExportedLine, ImportFlag, LineMatch } from './invoice.ts'

export type ImportStatus = 'pending' | 'converted' | 'discarded'
export type ImportRow = {
  id: bigint; documentId: string; draftNumber: bigint; contentHash: string; status: ImportStatus; supplierName: string; supplierGstin: string | null
  supplierId: bigint | null; supplierInvoiceNo: string; supplierInvoiceDate: Date | null; grandTotal: number; lineCount: number; flags: ImportFlag[]
  payload: Record<string, unknown>; matches: LineMatch[]; exportedBy: string | null; exportedAt: Date | null; receivedCount: number; grnId: bigint | null
  createdAt: Date; updatedAt: Date
}
export type ImportContent = {
  contentHash: string; supplierName: string; supplierGstin: string | null; supplierId: bigint | null; supplierInvoiceNo: string; supplierInvoiceDate: Date | null
  grandTotal: number; lineCount: number; flags: ImportFlag[]; payload: Record<string, unknown>; matches: LineMatch[]; exportedBy: string | null; exportedAt: Date | null
}

export interface InvoiceImportStore {
  findByDocument(clientId: bigint, documentId: string): Promise<ImportRow | null>
  // Another export of the same supplier bill that is still open or already turned into a GRN.
  findSameBill(clientId: bigint, input: { supplierInvoiceNo: string; supplierGstin: string | null; supplierName: string; documentId: string }): Promise<ImportRow | null>
  // The GRN or purchase invoice that already has this supplier bill number, e.g. "GRN-00012".
  enteredBill(clientId: bigint, supplierId: bigint, supplierInvoiceNo: string): Promise<string | null>
  storeGstin(clientId: bigint): Promise<string | null>
  matchSupplier(clientId: bigint, gstin: string | null, name: string): Promise<bigint | null>
  catalog(clientId: bigint, lines: ExportedLine[]): Promise<CatalogVariant[]>
  // Active variants with what the GRN form needs (name, GST %, prices, codes).
  variants(clientId: bigint, variantIds: bigint[]): Promise<Map<bigint, VariantInfo>>
  create(clientId: bigint, documentId: string, content: ImportContent, now: Date): Promise<bigint>
  // Pending or discarded -> pending with the new content.
  replace(clientId: bigint, id: bigint, content: ImportContent, now: Date): Promise<boolean>
  touch(clientId: bigint, id: bigint, now: Date): Promise<void>
  list(clientId: bigint, status: ImportStatus | null): Promise<ImportRow[]>
  get(clientId: bigint, id: bigint): Promise<ImportRow | null>
  // pending -> converted (grn_id set by finish); false when it is no longer pending.
  claim(clientId: bigint, id: bigint, userId: bigint, now: Date): Promise<boolean>
  finish(clientId: bigint, id: bigint, grnId: bigint, now: Date): Promise<void>
  release(clientId: bigint, id: bigint, now: Date): Promise<void>
  discard(clientId: bigint, id: bigint, userId: bigint, now: Date): Promise<boolean>
}

type Row = Prisma.PurchaseInvoiceImportsGetPayload<object>
const view = (row: Row): ImportRow => ({
  id: row.id, documentId: row.document_id, draftNumber: row.draft_number, contentHash: row.content_hash, status: row.status as ImportStatus,
  supplierName: row.supplier_name, supplierGstin: row.supplier_gstin, supplierId: row.supplier_id, supplierInvoiceNo: row.supplier_invoice_no,
  supplierInvoiceDate: row.supplier_invoice_date, grandTotal: Number(row.grand_total), lineCount: row.line_count, flags: (row.flags ?? []) as ImportFlag[],
  payload: (row.payload ?? {}) as Record<string, unknown>, matches: (row.matches ?? []) as LineMatch[], exportedBy: row.exported_by, exportedAt: row.exported_at,
  receivedCount: row.received_count, grnId: row.grn_id, createdAt: row.created_at, updatedAt: row.updated_at,
})
const columns = (content: ImportContent) => ({
  content_hash: content.contentHash, supplier_name: content.supplierName, supplier_gstin: content.supplierGstin, supplier_id: content.supplierId,
  supplier_invoice_no: content.supplierInvoiceNo, supplier_invoice_date: content.supplierInvoiceDate, grand_total: content.grandTotal, line_count: content.lineCount,
  flags: content.flags as Prisma.InputJsonValue, payload: content.payload as Prisma.InputJsonValue, matches: content.matches as Prisma.InputJsonValue,
  exported_by: content.exportedBy, exported_at: content.exportedAt,
})
const SOURCE = 'riskedge'

export class PrismaInvoiceImportStore implements InvoiceImportStore {
  private readonly prisma: PrismaClient
  constructor(prisma: PrismaClient) { this.prisma = prisma }

  async findByDocument(clientId: bigint, documentId: string) {
    const row = await this.prisma.purchaseInvoiceImports.findUnique({ where: { client_id_source_document_id: { client_id: clientId, source: SOURCE, document_id: documentId } } })
    return row ? view(row) : null
  }

  async findSameBill(clientId: bigint, input: { supplierInvoiceNo: string; supplierGstin: string | null; supplierName: string; documentId: string }) {
    const rows = await this.prisma.purchaseInvoiceImports.findMany({ where: { client_id: clientId, supplier_invoice_no: input.supplierInvoiceNo, status: { in: ['pending', 'converted'] }, NOT: { document_id: input.documentId } }, take: 20 })
    const name = input.supplierName.trim().toLowerCase()
    const same = rows.find(row => input.supplierGstin && row.supplier_gstin ? row.supplier_gstin === input.supplierGstin : row.supplier_name.trim().toLowerCase() === name)
    return same ? view(same) : null
  }

  async enteredBill(clientId: bigint, supplierId: bigint, supplierInvoiceNo: string) {
    const where = { client_id: clientId, supplier_id: supplierId, supplier_invoice_no: supplierInvoiceNo, status: { not: 'cancelled' } }
    const [grn, invoice] = await Promise.all([
      this.prisma.grns.findFirst({ where, select: { grn_number: true } }),
      this.prisma.purchaseInvoices.findFirst({ where, select: { invoice_number: true } }),
    ])
    if (invoice) return `PI-${String(invoice.invoice_number).padStart(5, '0')}`
    return grn ? `GRN-${String(grn.grn_number).padStart(5, '0')}` : null
  }

  async storeGstin(clientId: bigint) {
    const store = await this.prisma.users.findFirst({ where: { id: clientId }, select: { gst_number: true } })
    return store?.gst_number?.trim() || null
  }

  async matchSupplier(clientId: bigint, gstin: string | null, name: string) {
    const base = { client_id: clientId, trash: 0, status: 1 }
    if (gstin) {
      const byGstin = await this.prisma.suppliers.findMany({ where: { ...base, gstin }, select: { id: true }, take: 2 })
      if (byGstin.length === 1) return byGstin[0]!.id
    }
    // MySQL compares names without case; two suppliers with the same name stay unmatched.
    const byName = await this.prisma.suppliers.findMany({ where: { ...base, supplier_name: name.trim() }, select: { id: true }, take: 2 })
    return byName.length === 1 ? byName[0]!.id : null
  }

  // Active variants that could match the bill's lines by EAN, item code or product name.
  async catalog(clientId: bigint, lines: ExportedLine[]) {
    const eans = [...new Set(lines.flatMap(line => line.ean ? [line.ean] : []))], codes = [...new Set(lines.flatMap(line => line.itemCode ? [line.itemCode] : []))]
    const names = [...new Set(lines.map(line => line.description.trim().replace(/\s+/g, ' ')))]
    const active = { client_id: clientId, status: 1, trash: 0 }
    const [byVariant, byProduct] = await Promise.all([
      eans.length || codes.length ? this.prisma.productVariants.findMany({ where: { ...active, OR: [...(eans.length ? [{ ean_code: { in: eans } }] : []), ...(codes.length ? [{ variant_code: { in: codes } }] : [])] }, select: { product_id: true }, take: 2000 }) : Promise.resolve([]),
      this.prisma.products.findMany({ where: { ...active, OR: [{ product_full_name: { in: names } }, { product_short_name: { in: names } }, ...(codes.length ? [{ product_code: { in: codes } }] : [])] }, select: { id: true }, take: 2000 }),
    ])
    const productIds = [...new Set([...byVariant.map(row => row.product_id), ...byProduct.map(row => row.id)])]
    if (!productIds.length) return []
    const [products, variants] = await Promise.all([
      this.prisma.products.findMany({ where: { ...active, id: { in: productIds } }, select: { id: true, product_full_name: true, product_short_name: true, product_code: true, hsn_code: true } }),
      this.prisma.productVariants.findMany({ where: { ...active, product_id: { in: productIds } }, select: { id: true, product_id: true, variant_code: true, ean_code: true } }),
    ])
    const productMap = new Map(products.map(row => [row.id, row])), counts = new Map<bigint, number>()
    for (const variant of variants) counts.set(variant.product_id, (counts.get(variant.product_id) ?? 0) + 1)
    return variants.flatMap(variant => {
      const product = productMap.get(variant.product_id)
      return product ? [{ productId: product.id, variantId: variant.id, name: product.product_full_name, shortName: product.product_short_name, productCode: product.product_code, variantCode: variant.variant_code, ean: variant.ean_code, hsn: product.hsn_code ?? '', variantCount: counts.get(product.id) ?? 1 }] : []
    })
  }

  variants(clientId: bigint, variantIds: bigint[]) { return variantInfo(this.prisma, clientId, variantIds) }

  async create(clientId: bigint, documentId: string, content: ImportContent, now: Date) {
    return this.prisma.$transaction(async t => {
      const draftNumber = await nextNumber(t, clientId, 'PID')
      await t.purchaseInvoiceImports.create({ data: { client_id: clientId, source: SOURCE, document_id: documentId, draft_number: draftNumber, status: 'pending', ...columns(content), received_count: 1, created_at: now, updated_at: now } })
      return draftNumber
    })
  }

  async replace(clientId: bigint, id: bigint, content: ImportContent, now: Date) {
    const result = await this.prisma.purchaseInvoiceImports.updateMany({ where: { id, client_id: clientId, status: { in: ['pending', 'discarded'] } }, data: { ...columns(content), status: 'pending', handled_by: null, received_count: { increment: 1 }, updated_at: now } })
    return result.count === 1
  }

  async touch(clientId: bigint, id: bigint, now: Date) {
    await this.prisma.purchaseInvoiceImports.updateMany({ where: { id, client_id: clientId }, data: { received_count: { increment: 1 }, updated_at: now } })
  }

  async list(clientId: bigint, status: ImportStatus | null) {
    const rows = await this.prisma.purchaseInvoiceImports.findMany({ where: { client_id: clientId, ...(status ? { status } : {}) }, orderBy: { id: 'desc' }, take: 200 })
    return rows.map(view)
  }

  async get(clientId: bigint, id: bigint) {
    const row = await this.prisma.purchaseInvoiceImports.findFirst({ where: { id, client_id: clientId } })
    return row ? view(row) : null
  }

  async claim(clientId: bigint, id: bigint, userId: bigint, now: Date) {
    const result = await this.prisma.purchaseInvoiceImports.updateMany({ where: { id, client_id: clientId, status: 'pending' }, data: { status: 'converted', handled_by: userId, updated_at: now } })
    return result.count === 1
  }

  async finish(clientId: bigint, id: bigint, grnId: bigint, now: Date) {
    await this.prisma.purchaseInvoiceImports.updateMany({ where: { id, client_id: clientId }, data: { grn_id: grnId, updated_at: now } })
  }

  async release(clientId: bigint, id: bigint, now: Date) {
    await this.prisma.purchaseInvoiceImports.updateMany({ where: { id, client_id: clientId, status: 'converted', grn_id: null }, data: { status: 'pending', handled_by: null, updated_at: now } })
  }

  async discard(clientId: bigint, id: bigint, userId: bigint, now: Date) {
    const result = await this.prisma.purchaseInvoiceImports.updateMany({ where: { id, client_id: clientId, status: 'pending' }, data: { status: 'discarded', handled_by: userId, updated_at: now } })
    return result.count === 1
  }
}

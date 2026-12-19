import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Account, AuthStore, PermissionRow } from '../../../models/auth/contracts.ts'
import type {
  PaymentCollectionFilters, PaymentSourceRow, ReportStore, SalesReportFilters,
  SalesSourceRow,
  TransferReportFilters, TransferSourceRow,
  StockMovementFilters,
} from '../../../models/reports/contracts.ts'
import type { StockMovementSource } from '../../../models/reports/stock-movement.ts'
import { ApiError } from '../../auth/service.ts'
import { ReportService } from '../service.ts'

const account: Account = {
  user: { id: 3n, clientId: 7n, name: 'Cashier', mobile: '9876543210', email: null, passwordHash: null, roleId: 4, updatedAt: null },
  client: { id: 7n, businessTypeId: 1, businessName: 'Store', logo: null, address: '', city: '', startDate: new Date('2025-01-01'), endDate: new Date('2030-01-01') },
  businessType: 'Retail', roleTitle: 'Cashier',
}

class Auth implements AuthStore {
  permissions: PermissionRow[] = [{ featureId: 1n, feature: 'Reports', featurePriority: 1, subFeatureId: null, subFeature: null, subFeaturePriority: null, view: 1, add: 0, edit: 0 }]
  async findAccountByLogin() { return null }
  async findAccountByIdentity() { return null }
  async listPermissions() { return this.permissions }
  async getProfile() { return null }
  async recordAudit() {}
  async changePassword() { return new Date() }
}

const sale = (overrides: Partial<SalesSourceRow> = {}): SalesSourceRow => ({
  id: 1n, billNumber: 10, billDate: new Date(2026, 9, 21), productId: 2n, variantId: 3n,
  qty: 2, salePrice: 100, discountAmount: 10, gstPercentage: 5, gstAmount: 9, billMode: 1,
  productCode: 'P1', productName: 'Rice', category: 'Food', subCategory: 'Rice', brand: 'Brand', variantCode: '3',
  ...overrides,
})

class Store implements ReportStore {
  async reportVariants() { return [] }
  async dashboard() { return { totalSales: 0, yesterdaySales: 0, salesPercentage: 0, totalBills: 0, paymentSummary: [], income: { totalIncome: 0 }, expenses: { totalExpense: 0 }, collectionSummary: { sales: 0, income: 0, expenses: 0, netProfit: 0 }, salesComparison: { weekly: [], monthly: [], yearly: [] }, recentOrders: [] } }
  salesFilters?: SalesReportFilters
  paymentFilters?: PaymentCollectionFilters
  transferFilters?: TransferReportFilters
  salesRows: SalesSourceRow[] = [sale(), sale({ id: 2n, qty: -1, salePrice: 50, discountAmount: 0, gstAmount: -2.5, billMode: 4 })]
  paymentRows: PaymentSourceRow[] = [
    { id: 1n, billNumber: 10, billDate: new Date(2026, 9, 21), paymentModeId: 1n, paymentMode: 'Cash', userId: 3n, amount: 200, tenderedChange: 1 },
    { id: 2n, billNumber: 10, billDate: new Date(2026, 9, 21), paymentModeId: 1n, paymentMode: 'Cash', userId: 3n, amount: 20, tenderedChange: 2 },
  ]
  async salesSource(clientId: bigint, filters: SalesReportFilters) { assert.equal(clientId, 7n); this.salesFilters = filters; return { rows: this.salesRows, truncated: false } }
  async salesOptions() { return { categories: [{ label: 'Food', value: 1 }], subCategories: [], brands: [], variants: [], taxes: [{ label: '5', value: 5 }] } }
  async paymentSource(clientId: bigint, filters: PaymentCollectionFilters) { assert.equal(clientId, 7n); this.paymentFilters = filters; return { rows: this.paymentRows, truncated: false } }
  async paymentOptions() { return { paymentModes: [{ label: 'Cash', value: 1 }], users: [{ label: 'Cashier', value: 3 }] } }
  async billWiseSource(clientId: bigint, _filters: import('../../../models/reports/contracts.ts').BillWiseReportFilters) {
    assert.equal(clientId, 7n)
    return { rows: this.salesRows.map((row) => ({ ...row, paymentMode: 'Cash' })), truncated: false }
  }
  async transferSource(clientId: bigint, direction: 'in' | 'out', filters: TransferReportFilters) {
    assert.equal(clientId, 7n); this.transferFilters = filters
    const row: TransferSourceRow = {
      id: 1n, transferNumber: 12n, transferDate: new Date(2026, 9, 21), productId: 2n, variantId: 3n,
      qty: direction === 'in' ? 5 : 3, freeQty: direction === 'in' ? 1 : 0, mrp: 120, costPrice: 80, salePrice: 100,
      productCode: 'P1', productName: 'Rice', eanCode: '8901', hsnCode: '1006', category: 'Food',
      subCategory: 'Rice', brand: 'Brand', variantCode: '3',
    }
    return { rows: [row, { ...row, id: 2n, transferNumber: 13n, qty: 2 }], truncated: false }
  }
  async billSummarySource() { return { bills: [{ billNumber: 10, billDate: new Date(2026, 9, 21), userId: 3n, salesmanId: 5n, amount: 190 }], payments: this.paymentRows, salesmanCodes: new Map([[5n, 'SM5']]), truncated: false } }
  async stockSource() { return { rows: [{ id: 1n, stockDate: new Date(2026, 9, 21), productId: 2n, variantId: 3n, productCode: 'P1', productName: 'Rice', category: 'Food', subCategory: 'Rice', brand: 'Brand', variantCode: '3', gstPercentage: 5, sales: 2, purchaseReturn: 1, gstAmount: 9, salesValue: 190, discount: 10 }], truncated: false } }
  async kotSource() { return { rows: [{ id: 1n, kotNo: 'K1', kotDate: new Date(2026, 9, 21), userId: 3n, userName: 'Cashier', status: 1, items: [{ name: 'Rice', qty: 2 }] }, { id: 2n, kotNo: 'K2', kotDate: new Date(2026, 9, 21), userId: 3n, userName: 'Cashier', status: 0, items: [] }], truncated: false } }
  async salesmanSource() { return { rows: [{ id: 1n, billDate: new Date(2026, 9, 21), salesmanId: 5n, salesmanCode: 'SM5', salesmanName: 'Seller', commission: 5, productName: 'Rice', qty: 2, unitPrice: 100, discount: 5 }], truncated: false } }
  async salesmanOptions() { return [{ label: 'SM5 · Seller', value: 5 }] }
  async customerSalesSource() { return { rows: this.salesRows.map((row) => ({ ...row, customerId: 8n, customerName: 'Buyer' })), truncated: false } }
  async customerOptions() { return [{ label: 'Buyer', value: 8 }] }
  movement: StockMovementSource = { variants: [], movements: [], truncated: false }
  movementFilters?: StockMovementFilters
  async stockMovementSource(_clientId: bigint, filters: StockMovementFilters) { this.movementFilters = filters; return this.movement }
}

test('sales report supports detailed, summary and tax-grouped tenant results', async () => {
  const store = new Store(), service = new ReportService(store, new Auth(), 25)
  const detailed = await service.sales(account, { fromDate: '21-10-2026', toDate: '21-10-2026', page: '1', reportType: 'detailed', groupByTax: false, categoryId: '1' })
  assert.equal(detailed.rows.length, 1)
  assert.deepEqual(detailed.totals, { qtySold: 2, qtyRefund: 1, taxAmount: 6.5, netExcl: 133.5, netIncl: 140 })
  assert.equal(store.salesFilters?.categoryId, 1n)
  assert.equal(detailed.pagination.totalRecords, 1)
  const summary = await service.sales(account, { fromDate: '21-10-2026', toDate: '21-10-2026', page: 1, reportType: 'summary', groupByTax: false })
  assert.equal(summary.rows.length, 1)
  assert.equal(summary.rows[0]?.qtyRefund, 1)
  const tax = await service.sales(account, { fromDate: '21-10-2026', toDate: '21-10-2026', page: 1, reportType: 'detailed', groupByTax: true })
  assert.equal(tax.rows.length, 1)
  assert.equal(tax.rows[0]?.taxPercent, 5)
})

test('payment collection groups modes and subtracts tendered change', async () => {
  const store = new Store(), service = new ReportService(store, new Auth(), 25)
  const data = await service.paymentCollection(account, { fromDate: '21-10-2026', toDate: '21-10-2026', page: '1', crossTab: true, paymentModeId: '1', userId: '3' })
  assert.equal(data.rows.length, 1)
  assert.equal(data.rows[0]?.totalCollection, 180)
  assert.equal(data.totalCollection, 180)
  assert.equal(store.paymentFilters?.paymentModeId, 1n)
  assert.equal(store.paymentFilters?.userId, 3n)
})

test('dashboard returns the single tenant-scoped aggregate contract', async () => {
  const service = new ReportService(new Store(), new Auth(), 25)
  const data = await service.dashboard(account)
  assert.equal(data.totalSales, 0)
  assert.deepEqual(data.salesComparison, { weekly: [], monthly: [], yearly: [] })
  assert.deepEqual(data.recentOrders, [])
})

test('reports reject invalid ranges and missing view permission', async () => {
  const auth = new Auth(), service = new ReportService(new Store(), auth)
  await assert.rejects(() => service.sales(account, { fromDate: '22-10-2026', toDate: '21-10-2026' }), (error: ApiError) => error.status === 422)
  auth.permissions[0]!.view = 0
  await assert.rejects(() => service.paymentCollection(account, { fromDate: '21-10-2026', toDate: '21-10-2026' }), (error: ApiError) => error.status === 403)
})

test('tax breakup supports summary and detailed calculations', async () => {
  const store = new Store()
  store.salesRows = [sale({ gstPercentage: 5, gstAmount: 9 }), sale({ id: 2n, billNumber: 11, gstPercentage: 12, gstAmount: 12, salePrice: 56, discountAmount: 0 })]
  const service = new ReportService(store, new Auth(), 25)
  const summary = await service.taxBreakup(account, { fromDate: '21-10-2026', toDate: '21-10-2026', page: 1, reportType: 'summary', gstRegister: true })
  assert.equal(summary.rows.length, 1)
  assert.equal(summary.rows[0]?.gst5Sales, 181)
  assert.equal(summary.rows[0]?.gst12Sales, 100)
  assert.equal(summary.totals.totalAmount, 302)
  const detailed = await service.taxBreakup(account, { fromDate: '21-10-2026', toDate: '21-10-2026', page: 1, reportType: 'detailed', gstRegister: true })
  assert.equal(detailed.rows.length, 2)
})

test('billwise report normalizes legacy bill labels and returns line totals', async () => {
  const store = new Store(), service = new ReportService(store, new Auth(), 25)
  const data = await service.billWiseSales(account, { fromDate: '21-10-2026', toDate: '21-10-2026', page: '1', billNo: 'B10', variantId: '3' })
  assert.equal(data.rows.length, 2)
  assert.equal(data.rows[0]?.paymentMode, 'Cash')
  assert.equal(data.rows[0]?.totalAmount, 190)
  assert.equal(data.totals.qtyRefund, 1)
})

test('transfer reports support summary, detailed filters and totals', async () => {
  const store = new Store(), service = new ReportService(store, new Auth(), 25)
  const incoming = await service.transfer(account, 'in', { fromDate: '21-10-2026', toDate: '21-10-2026', page: '1', reportType: 'summary', categoryId: '1' })
  assert.equal(incoming.rows.length, 1)
  assert.equal(incoming.rows[0]?.qty, 7)
  assert.equal(incoming.rows[0]?.freeQty, 2)
  assert.equal(incoming.totals.cpValue, 560)
  assert.equal(incoming.totals.totalAmount, 700)
  assert.equal(store.transferFilters?.categoryId, 1n)
  const outgoing = await service.transfer(account, 'out', { fromDate: '21-10-2026', toDate: '21-10-2026', page: 1, reportType: 'detailed', variantId: '3' })
  assert.equal(outgoing.rows.length, 1)
  assert.equal(outgoing.rows[0]?.groupType, 'Transfer')
  assert.equal(outgoing.totals.qty, 5)
})

test('restaurant bill summary isolates retail and reconciles archived split payments', async () => {
  const { restaurantBills } = await import('../../../models/reports/restaurant-bills.ts')
  const bill = { bill_no: '007', waiter_id: 8n, bill_date: new Date('2026-10-21T09:30:00Z'), bill_type: 0, grand_total: 100, rel_table_id: { table_name: 'T4' } }
  const old = { ...bill, bill_date: new Date('2026-10-21T08:30:00Z'), bill_type: 2, grand_total: 40 }
  const db = {
    kotBillMast: { findMany: async ({ where }: { where: Record<string, unknown> }) => {
      assert.deepEqual(where.bill_type, { in: [0, 1, 2] })
      assert.deepEqual(where.bill_mode, { not: 5 })
      assert.equal(where.client_id, 7n)
      return [bill]
    } },
    kotPrevBillMast: { findMany: async () => [old, bill] },
    clientUsers: { findMany: async () => [{ id: 8n, name: 'Ravi' }] },
    kotBillPayments: { findMany: async () => [
      { ...bill, payment_mode_id: 1n, amount: 70 }, { ...bill, payment_mode_id: 1n, amount: 10, tendered_change: 2 },
      { ...bill, payment_mode_id: 2n, amount: 40 }, { ...old, payment_mode_id: 2n, amount: 40 },
    ] },
    paymentModes: { findMany: async () => [{ id: 1n, payment_mode: 'Cash' }, { id: 2n, payment_mode: 'UPI' }] },
  }
  const store = Object.assign(new Store(), {
    restaurantBills: (id: bigint, filters: Parameters<typeof restaurantBills>[2], limit: number) =>
      restaurantBills(db as unknown as Parameters<typeof restaurantBills>[0], id, filters, limit),
  })
  const service = new ReportService(store, new Auth(), 1)
  const restaurant = { ...account, client: { ...account.client, businessTypeId: 2 } }
  const dates = { fromDate: '21-10-2026', toDate: '21-10-2026', page: 1, billNo: '007', orderType: null }
  await assert.rejects(service.billSummary(account, dates), /Invalid bill summary/)
  await assert.rejects(service.billSummary(restaurant, { ...dates, orderType: 'delivery' }), /Invalid restaurant/)
  const result = await service.billSummary(restaurant, dates)
  assert.equal(result.rows.length, 1)
  assert.deepEqual(result.totals, { count: 2, amount: 140, billAmount: 140 })
  const all = await service.billSummary(restaurant, { ...dates, exportAll: true })
  assert.deepEqual(all.rows.map(r => 'waiter' in r && r.waiter), ['Ravi', 'Ravi'])
  assert.deepEqual(all.rows.map(r => 'orderType' in r && [r.billNo, r.orderType, r.table]), [['007', 'Dine In', 'T4'], ['007', 'Takeaway', '-']])
  const cash = await service.billSummary(restaurant, { ...dates, paymentModeId: 1 })
  assert.equal(cash.totals.count, 1)
  assert.deepEqual(cash.rows[0]?.payments, [{ mode: 'Cash', amount: 60 }, { mode: 'UPI', amount: 40 }])
})

test('remaining report services return real response contracts', async () => {
  const service = new ReportService(new Store(), new Auth(), 25)
  const dates = { fromDate: '21-10-2026', toDate: '21-10-2026', page: 1 }
  const bills = await service.billSummary(account, dates)
  assert.equal(bills.rows[0] && 'smCode' in bills.rows[0] && bills.rows[0].smCode, 'SM5')
  assert.equal(bills.totals.amount, 180)
  const stock = await service.stockStatus(account, { ...dates, reportType: 'detailed', groupByTax: false })
  assert.equal(stock.rows[0]?.itemCode, 'P1')
  assert.equal(stock.rows[0]?.qtySold, undefined)
  const kot = await service.kot(account, { ...dates, reportType: 'summary' })
  assert.equal(kot.rows[0]?.kotCancelled, 1)
  const salesman = await service.salesman(account, { ...dates, reportType: 'sale' })
  assert.equal(salesman.rows[0]?.amount, 190)
  const customer = await service.customerSales(account, { ...dates, reportType: 'summary' })
  assert.equal(customer.rows[0]?.customerName, 'Buyer')
})

test('billwise reports accept numeric bill numbers after legacy request normalization', async () => {
 const result = await new ReportService(new Store(), new Auth()).billWiseSales(account, {fromDate:'21-10-2026',toDate:'21-10-2026',page:1,billNo:10,variantId:null,itemCode:null,itemName:null}); assert.equal(result.rows.length,2)
})

test('sales timestamps use India day boundaries and transfer dates use date-only boundaries',async()=>{
 const store=new Store(),service=new ReportService(store,new Auth());
 await service.sales(account,{fromDate:'24-10-2026',toDate:'24-10-2026'});
 assert.equal(store.salesFilters?.from.toISOString(),'2026-10-23T18:30:00.000Z');assert.equal(store.salesFilters?.to.toISOString(),'2026-10-24T18:29:59.999Z');
 await service.transfer(account,'in',{fromDate:'24-10-2026',toDate:'24-10-2026'});
 assert.equal(store.transferFilters?.from.toISOString(),'2026-10-24T00:00:00.000Z');assert.equal(store.transferFilters?.to.toISOString(),'2026-10-24T23:59:59.999Z');
})

test('sales source includes archived rows using the same tenant and date filters',async()=>{
 const {PrismaReportStore}=await import('../../../models/reports/prisma-store.ts');
 const billDate=new Date('2026-10-23T18:35:00Z');let archivedWhere:any;
 const empty={findMany:async()=>[]};
 const fake={products:{findMany:async()=>[{id:2n,product_code:'008-00002',product_full_name:'Rice',category_id:1n}]},billTran:empty,billMaster:empty,prevBillTran:{findMany:async({where}:any)=>{archivedWhere=where;return[{id:1n,bill_num:7,bill_date:billDate,product_id:2n,variant_id:3n,qty:1,sale_price:100,manual_discount_value:0,gst_percentage:5,gst_amount:4.76,bill_mode:1}]}},prevBillMaster:{findMany:async()=>[{bill_num:7,bill_date:billDate}]},productVariants:{findMany:async()=>[{id:3n,variant_code:'008-00002-001'}]},categories:{findMany:async()=>[{id:1n,category_name:'Food'}]},subCategories:empty,brands:empty};
 const from=new Date('2026-10-23T18:30:00Z'),to=new Date('2026-10-24T18:29:59.999Z');
 const data=await new PrismaReportStore({ ...fake, $transaction: async (work: any) => work(fake) } as any).salesSource(8n,{from,to,page:1,perPage:25,reportType:'detailed',groupByTax:false},100);
 assert.equal(data.rows.length,1);assert.equal(data.rows[0]?.variantCode,'008-00002-001');assert.equal(archivedWhere.client_id,8n);assert.deepEqual(archivedWhere.bill_date,{gte:from,lte:to});
})

test('free sale lines are not refunds, exclusive GST reconciles in detail and tax groups', async () => {
  const store = new Store()
  store.salesRows = [
    sale({ qty: 2, salePrice: 100, discountAmount: 20, gstAmount: 9, exclusiveGst: true }),
    sale({ id: 2n, variantId: 4n, qty: 1, salePrice: 0, discountAmount: 0, gstAmount: 0, gstPercentage: 0, billMode: 4 }),
    sale({ id: 3n, qty: -1, salePrice: 100, discountAmount: -10, gstAmount: -4.5, exclusiveGst: true, billMode: 4 }),
  ]
  const service = new ReportService(store, new Auth())
  const dates = { fromDate: '21-10-2026', toDate: '21-10-2026' }
  const detailed = await service.sales(account, { ...dates, reportType: 'detailed' })
  assert.deepEqual(detailed.totals, { qtySold: 3, qtyRefund: 1, taxAmount: 4.5, netExcl: 90, netIncl: 94.5 })
  assert.equal(detailed.rows[1]?.qtyRefund, 0)
  const tax = await service.sales(account, { ...dates, groupByTax: true })
  assert.equal(tax.rows.reduce((sum, row) => sum + Number(row.taxAmount), 0), detailed.totals.taxAmount)
  assert.equal(tax.rows.reduce((sum, row) => sum + Number(row.netIncl), 0), detailed.totals.netIncl)
})

test('summary aggregates categories while detail retains individual variant codes', async () => {
  const store = new Store()
  store.salesRows = [sale(), sale({ id: 2n, productId: 9n, variantId: 10n, variantCode: '007-00009-002' })]
  const service = new ReportService(store, new Auth())
  const dates = { fromDate: '21-10-2026', toDate: '21-10-2026' }
  assert.equal((await service.sales(account, { ...dates, reportType: 'summary' })).rows.length, 1)
  const details = await service.sales(account, { ...dates, reportType: 'detailed' })
  assert.equal(details.rows.length, 2)
  assert.equal(details.rows[1]?.variantCode, '007-00009-002')
})

test('transfer summary retains historical prices rather than repricing other transfers', async () => {
  const store = new Store()
  const source = store.transferSource.bind(store)
  store.transferSource = async (...args) => {
    const result = await source(...args)
    result.rows[1]!.mrp = 150
    result.rows[1]!.costPrice = 90
    return result
  }
  const data = await new ReportService(store, new Auth()).transfer(account, 'in', { fromDate: '21-10-2026', toDate: '21-10-2026', reportType: 'summary' })
  assert.equal(data.rows.length, 1)
  assert.equal(data.rows[0]?.cpValue, 580)
  assert.equal(data.rows[0]?.mrpValue, 900)
  assert.equal(data.totals.totalAmount, 700)
  assert.equal(data.rows.reduce((sum, row) => sum + Number(row.cpValue), 0), 580)
})

test('stock status includes variants without period movements and preserves negative availability', async () => {
  const { PrismaReportStore } = await import('../../../models/reports/prisma-store.ts')
  const empty = { findMany: async () => [] }
  const fake = {
    products: { findMany: async () => [{ id: 2n, product_code: '007-00002', product_full_name: 'Rice', category_id: 1n, tax_id: 6n, trash: 0 }] },
    productVariants: { findMany: async () => [
      { id: 3n, product_id: 2n, variant_code: '007-00002-001', pack_size: '1KG', variant_qty: -2, trash: 0 },
      { id: 4n, product_id: 2n, variant_code: '007-00002-002', pack_size: '5KG', variant_qty: 10, trash: 0 },
    ] }, stock: empty, categories: empty, subCategories: empty, brands: empty, taxes: empty, unitTypes: empty,
  }
  const rows = await new PrismaReportStore({ ...fake, $transaction: async (work: any) => work(fake) } as any).stockSource(7n, { from: new Date('2026-10-21'), to: new Date('2026-10-21'), page: 1, perPage: 25, reportType: 'detailed', groupByTax: false }, 100)
  assert.deepEqual(rows.rows.map(row => [row.variantCode, row.availableQty, row.sales]), [['007-00002-001', -2, 0], ['007-00002-002', 10, 0]])
})

test('variant lookup is tenant scoped and returns product names and display codes', async () => {
  const { PrismaReportStore } = await import('../../../models/reports/prisma-store.ts')
  const fake = {
    products: { findMany: async ({ where }: any) => { assert.equal(where.client_id, 7n); return [{ id: 2n, product_code: '007-00002', product_full_name: 'Rice' }] } },
    productVariants: { findMany: async ({ where }: any) => { assert.equal(where.client_id, 7n); return [{ id: 1037n, product_id: 2n, variant_code: '007-00002-001', pack_size: '1KG' }] } },
  }
  const rows = await new PrismaReportStore({ ...fake, $transaction: async (work: any) => work(fake) } as any).reportVariants(7n, '007-00002')
  assert.equal(rows[0]?.value, 1037)
  assert.equal(rows[0]?.code, '007-00002-001')
  assert.equal(rows[0]?.productName, 'Rice')
})

test('stock adjustment report filters completed movements and preserves direction and reasons', async () => {
  const { PrismaReportStore } = await import('../../../models/reports/prisma-store.ts')
  const empty = { findMany: async () => [] }
  const from = new Date('2026-10-21'), to = new Date('2026-10-22')
  const fake = {
    products: { findMany: async () => [{ id: 2n, product_code: '007-00002', product_full_name: 'Rice', category_id: 1n, hsn_code: '1006' }] },
    stockAdjustmentsMast: { findMany: async ({ where }: any) => { assert.deepEqual(where, { client_id: 7n, status: 1, stock_adjustment_date: { gte: from, lte: to } }); return [{ id: 1n, stock_type: 2, stock_adjustment_date: from }] } },
    stockAdjustmentsTran: { findMany: async ({ where }: any) => { assert.equal(where.client_id, 7n); assert.equal(where.variant_id, 3n); return [{ id: 1n, stock_adjustment_id: 1n, product_id: 2n, variant_id: 3n, qty: 2, cost_price: 80, mrp: 120, reason: 'Damage' }] } },
    productVariants: { findMany: async () => [{ id: 3n, variant_code: '007-00002-001' }] }, categories: empty, subCategories: empty, brands: empty,
  }
  const result = await new PrismaReportStore({ ...fake, $transaction: async (work: any) => work(fake) } as any).transferSource(7n, 'adjustment', { from, to, page: 1, perPage: 25, reportType: 'detailed', variantId: 3n }, 100)
  assert.equal(result.rows[0]?.stockType, 'OUT')
  assert.equal(result.rows[0]?.reason, 'Damage')
  assert.equal(result.rows[0]?.qty, 2)
})

test('Laravel positive refund rows and zero-price free sale rows retain their different meanings', async () => {
  const { PrismaReportStore } = await import('../../../models/reports/prisma-store.ts')
  const date = new Date('2026-10-21T10:00:00Z'), empty = { findMany: async () => [] }
  const fake = {
    products: { findMany: async () => [{ id: 2n, product_code: '007-00002', product_full_name: 'Rice', category_id: 1n }] },
    productVariants: { findMany: async () => [{ id: 3n, variant_code: '007-00002-001' }] },
    billMaster: { findMany: async () => [{ bill_num: 1, bill_date: date, refund_against_bill_num: 'B100' }, { bill_num: 2, bill_date: date }] },
    billTran: { findMany: async () => [
      { id: 1n, bill_num: 1, bill_date: date, product_id: 2n, variant_id: 3n, qty: 2, sale_price: 100, manual_discount_value: 10, gst_percentage: 5, gst_amount: 9, bill_mode: 3 },
      { id: 2n, bill_num: 2, bill_date: date, product_id: 2n, variant_id: 3n, qty: 1, sale_price: 0, manual_discount_value: 0, gst_percentage: 0, gst_amount: 0, bill_mode: 4 },
    ] },
    prevBillMaster: empty, prevBillTran: empty, categories: empty, subCategories: empty, brands: empty,
  }
  const result = await new PrismaReportStore({ ...fake, $transaction: async (work: any) => work(fake) } as any).salesSource(7n, { from: date, to: date, page: 1, perPage: 25, reportType: 'detailed', groupByTax: false }, 100)
  const refund = result.rows.find(row => row.billNumber === 1)!
  assert.equal(refund.qty, -2)
  assert.equal(refund.discountAmount, -10)
  assert.equal(refund.gstAmount, -9)
  assert.equal(result.rows.find(row => row.billNumber === 2)?.qty, 1)
})

test('report boolean strings do not accidentally activate tax grouping', async () => {
  const result = await new ReportService(new Store(), new Auth()).sales(account, { fromDate: '21-10-2026', toDate: '21-10-2026', reportType: 'detailed', groupByTax: 'false' })
  assert.equal(result.rows.length, 1)
  assert.equal(result.rows[0]?.taxName, undefined)
})

test('empty GST filters are unrestricted while explicit zero stays zero', async () => {
  const store = new Store(), service = new ReportService(store, new Auth())
  for (const gstPercentage of [null, '', undefined]) {
    await service.sales(account, { fromDate: '21-10-2026', toDate: '21-10-2026', gstPercentage })
    assert.equal(store.salesFilters?.gstPercentage, undefined)
  }
  await service.sales(account, { fromDate: '21-10-2026', toDate: '21-10-2026', gstPercentage: '0' })
  assert.equal(store.salesFilters?.gstPercentage, 0)
})

test('sales detail merges bills by India date and variant without losing refund totals', async () => {
  const store = new Store()
  store.salesRows = [sale(), sale({ id: 2n, billNumber: 11 }), sale({ id: 3n, qty: -1, discountAmount: -5, gstAmount: -4.5 }), sale({ id: 4n, billDate: new Date('2026-10-21T18:31:00Z') })]
  const data = await new ReportService(store, new Auth()).sales(account, { fromDate: '21-10-2026', toDate: '22-10-2026', reportType: 'detailed' })
  assert.equal(data.rows.length, 2)
  assert.equal(data.rows[0]?.qtySold, 4)
  assert.equal(data.rows[0]?.qtyRefund, 1)
  assert.equal(data.rows[0]?.billNumber, undefined)
  assert.equal(data.rows[1]?.date, '22-10-2026')
  assert.equal(data.rows.reduce((sum, row) => sum + Number(row.netIncl), 0), data.totals.netIncl)
})

test('all-page export retains the same filters, grouping, totals and authorization', async () => {
  const store = new Store(), auth = new Auth(), service = new ReportService(store, auth, 2)
  store.salesRows = Array.from({ length: 7 }, (_, i) => sale({ id: BigInt(i + 1), variantId: BigInt(i + 1) }))
  const filters = { fromDate: '21-10-2026', toDate: '21-10-2026', reportType: 'detailed', categoryId: '1', page: 2 }
  const paged = await service.sales(account, filters), all = await service.sales(account, { ...filters, exportAll: 'true' })
  assert.equal(paged.rows.length, 2); assert.equal(all.rows.length, 7)
  assert.deepEqual(paged.totals, all.totals); assert.equal(all.pagination.totalRecords, 7)
  assert.equal(store.salesFilters?.categoryId, 1n)
  auth.permissions[0]!.view = 0
  await assert.rejects(() => service.sales(account, { ...filters, exportAll: true }), (e: ApiError) => e.status === 403)
})

test('tax breakup includes zero and every configured or historical GST rate', async () => {
  const store = new Store()
  store.salesRows = [0, 5, 12, 18, 28].map((gstPercentage, i) => sale({ id: BigInt(i + 1), billNumber: i + 1, qty: 1, salePrice: 100 + gstPercentage, discountAmount: 0, gstPercentage, gstAmount: gstPercentage }))
  store.salesOptions = async () => ({ categories: [], subCategories: [], brands: [], variants: [], taxes: [3, 5, 12].map(value => ({ value, label: String(value) })) })
  const service = new ReportService(store, new Auth())
  for (const reportType of ['summary', 'detailed']) {
    const data = await service.taxBreakup(account, { fromDate: '21-10-2026', toDate: '21-10-2026', reportType, gstRegister: true })
    assert.deepEqual(data.taxRates, [0, 3, 5, 12, 18, 28])
    assert.equal(data.totals['gst0Sales'], 100); assert.equal(data.totals['gst3Sales'], 0)
    assert.equal(data.totals['salesTax28'], 28); assert.equal(data.totals.totalAmount, 563)
    assert.equal(data.rows.reduce((sum, row) => sum + Number(row.gst18Sales), 0), 100)
  }
})

test('profit margin reverses refund cost and offers independent master and transaction bases', async () => {
  const store = new Store()
  store.salesRows = [sale({ qty: 3, salePrice: 105, discountAmount: 31.5, gstAmount: 13.5, costPrice: 60, masterCostPrice: 70 }),
    sale({ id: 2n, qty: -1, salePrice: 105, discountAmount: -10.5, gstAmount: -4.5, costPrice: 60, masterCostPrice: 70 })]
  const service = new ReportService(store, new Auth()), dates = { fromDate: '21-10-2026', toDate: '21-10-2026' }
  const saved = await service.profitMargin(account, { ...dates, costBasis: 'transaction' }), master = await service.profitMargin(account, { ...dates, costBasis: 'master' })
  assert.equal(saved.rows.length, 1); assert.equal(saved.totals.costValue, 120)
  assert.equal(saved.totals.netSales, 180); assert.equal(saved.totals.salesValue, 200); assert.equal(saved.totals.discountAmount, 20)
  assert.equal(saved.totals.netProfit, 60); assert.equal(saved.totals.profitPercent, 33.333)
  assert.equal(master.totals.costValue, 140); assert.equal(master.totals.netProfit, 40)
})

test('stock comparisons apply before summary grouping and totals', async () => {
  const store = new Store()
  store.stockSource = async () => ({ rows: [-2, 0, 4].map((availableQty, i) => ({ id: BigInt(i + 1), stockDate: new Date('2026-10-21'), productId: 2n, variantId: BigInt(i + 1), productCode: 'P1', productName: 'Rice', category: 'Food', subCategory: 'Rice', brand: 'Brand', variantCode: String(i), gstPercentage: 5, availableQty, sales: 0, purchaseReturn: 0, gstAmount: 0, salesValue: 0, discount: 0 })), truncated: false })
  const service = new ReportService(store, new Auth())
  for (const [operator, expected] of [['=', 0], ['<', -2], ['>', 4]] as const) {
    const data = await service.stockStatus(account, { asOnDate: '21-10-2026', reportType: 'summary', quantityOperator: operator, quantity: '0' })
    assert.equal(data.rows.length, 1); assert.equal(data.totals.availableQty, expected); assert.equal(data.rows[0]?.itemCode, undefined)
  }
  await assert.rejects(() => service.stockStatus(account, { asOnDate: '21-10-2026', quantityOperator: '<' }), (e: ApiError) => e.status === 422)
})

test('receipt tax breakup merges duplicate rates and preserves zero and refund amounts', async () => {
  const { groupTaxBreakup } = await import('../../../models/billing/tax-summary.ts')
  assert.deepEqual(groupTaxBreakup([
    { tax_percentage: '5.00', amount: '5', tax_amount: '100' }, { tax_percentage: 5, amount: 10, tax_amount: 200 },
    { tax_percentage: 0, amount: 0, tax_amount: 50 }, { tax_percentage: 5, amount: -2.5, tax_amount: -50 },
  ]), [{ taxPercentage: 0, gstAmount: 0, taxableAmount: 50 }, { taxPercentage: 5, gstAmount: 12.5, taxableAmount: 250 }])
})

test('as-of stock reverses subsequent recorded movements in a consistent snapshot', async () => {
  const { PrismaReportStore } = await import('../../../models/reports/prisma-store.ts')
  const empty = { findMany: async () => [] }, cutoff = new Date('2026-10-21T18:29:59.999Z')
  let readSnapshot = false
  const fake = {
    products: { findMany: async () => { assert.equal(readSnapshot, true); return [{ id: 2n, product_code: '007-00002', product_full_name: 'Oil', category_id: 1n, tax_id: 6n, hsn_code: '1006', unit_type_id: 9n }] } },
    productVariants: { findMany: async () => [
      { id: 3n, product_id: 2n, variant_code: '007-00002-001', ean_code: '8901', pack_size: '1L', variant_qty: 10, cost_price: 80, mrp: 120, sale_price: 110 },
      { id: 4n, product_id: 2n, variant_code: '007-00002-002', ean_code: '8902', pack_size: '2L', variant_qty: 10, created_at: new Date('2026-10-01T05:00:00Z') },
    ] }, categories: empty, subCategories: empty, brands: empty, unitTypes: { findMany: async () => [{ id: 9n, unit_type_code: 'LTR', unit_type_name: 'Litre' }] }, taxes: { findMany: async () => [{ id: 6n, tax_percent: 5 }] },
    $queryRaw: async (query: any) => {
      // Last stock-in dates: variant 3 last received on 19-10, variant 4 never.
      if (query.strings.join('').includes('inward_date')) return [{ variant_id: 3n, stock_date: new Date('2026-10-19') }]
      assert.ok(query.values.some((value: unknown) => value instanceof Date && value.toISOString() === '2026-10-21T18:30:00.000Z'))
      assert.ok(query.values.includes(7n))
      // Variant 3 subsequently sold 5; variant 4 received 7. Today's balances
      // are both 10, so the previous close was 15 and 3 respectively.
      return [{ variant_id: 3n, qty: -5 }, { variant_id: 4n, qty: 7 }]
    },
  }
  const store = new PrismaReportStore({ ...fake, $transaction: async (work: any, options: any) => { assert.equal(options.isolationLevel, 'RepeatableRead'); readSnapshot = true; return work(fake) } } as any)
  const result = await store.stockSource(7n, { from: new Date('2026-10-21'), to: new Date('2026-10-21T23:59:59.999Z'), asOnDate: cutoff, page: 1, perPage: 25, reportType: 'detailed', groupByTax: false }, 100)
  assert.deepEqual(result.rows.map(row => [row.availableQty, row.eanCode, row.gstPercentage, row.hsnCode]), [[15, '8901', 5, '1006'], [3, '8902', 5, '1006']])
  assert.deepEqual(result.rows.map(row => [row.uom, row.costPrice, row.mrp, row.salePrice, row.lastInwardDate?.toISOString()]), [['LTR', 80, 120, 110, '2026-10-19T00:00:00.000Z'], ['LTR', 0, 0, 0, '2026-10-01T05:00:00.000Z']])
})

test('stock status rows carry UOM, rates, stock age and stock value', async () => {
  const store = new Store()
  store.stockSource = async () => ({ rows: [
    { id: 1n, stockDate: new Date('2026-10-21'), productId: 2n, variantId: 3n, productCode: 'P1', productName: 'Pants', category: 'Clothing', subCategory: 'Men', brand: 'B', variantCode: '00001001', gstPercentage: 5, availableQty: 2, uom: 'PCS', costPrice: 100, mrp: 250, salePrice: 200, lastInwardDate: new Date('2026-10-01'), sales: 0, purchaseReturn: 0, gstAmount: 0, salesValue: 0, discount: 0 },
    { id: 2n, stockDate: new Date('2026-10-21'), productId: 2n, variantId: 4n, productCode: 'P1', productName: 'Pants', category: 'Clothing', subCategory: 'Men', brand: 'B', variantCode: '00001002', gstPercentage: 5, availableQty: -1, uom: 'PCS', costPrice: 100, mrp: 250, salePrice: 200, lastInwardDate: null, sales: 0, purchaseReturn: 0, gstAmount: 0, salesValue: 0, discount: 0 },
  ], truncated: false })
  const service = new ReportService(store, new Auth())
  const detailed = await service.stockStatus(account, { asOnDate: '21-10-2026', reportType: 'detailed' })
  assert.deepEqual(
    detailed.rows.map(row => [row.uom, row.costPrice, row.mrp, row.salePrice, row.stockDate, row.stockDays, row.amountCp, row.amountMrp, row.amountSp]),
    [['PCS', 100, 250, 200, '01-10-2026', 20, 200, 500, 400], ['PCS', 100, 250, 200, '', null, -100, -250, -200]],
  )
  assert.deepEqual(detailed.totals, { availableQty: 1, amountCp: 100, amountMrp: 250, amountSp: 200 })
  const summary = await service.stockStatus(account, { asOnDate: '21-10-2026', reportType: 'summary' })
  assert.deepEqual(summary.rows, [{ category: 'Clothing', subCategory: 'Men', brand: 'B', availableQty: 1, id: 1, amountCp: 100, amountMrp: 250, amountSp: 200 }])
})

test('EAN and compact variant lookup restrict sibling packs while product code lists all packs', async () => {
  const { PrismaReportStore } = await import('../../../models/reports/prisma-store.ts')
  const product = { id: 2n, product_code: '007-00002', product_full_name: 'Rice' }
  const variants = [{ id: 10n, product_id: 2n, variant_code: '007-00002-001', ean_code: '8901', pack_size: '1KG' }, { id: 11n, product_id: 2n, variant_code: '007-00002-002', ean_code: '8902', pack_size: '2KG' }]
  const fake = {
    products: { findMany: async ({ where }: any) => { assert.equal(where.client_id, 7n); return where.product_code ? where.product_code.in.includes(product.product_code) ? [product] : [] : [product] } },
    productVariants: { findMany: async ({ where }: any) => { assert.equal(where.client_id, 7n); return where.OR ? variants.filter(v => where.OR.some((condition: any) => condition.variant_code?.in.includes(v.variant_code) || condition.ean_code === v.ean_code)) : variants } },
  }
  const store = new PrismaReportStore(fake as any)
  assert.deepEqual((await store.reportVariants(7n, '8902')).map(row => row.code), ['007-00002-002'])
  assert.deepEqual((await store.reportVariants(7n, '00700002001')).map(row => row.code), ['007-00002-001'])
  assert.equal((await store.reportVariants(7n, '007-00002')).length, 2)
})

test('profit margin requires its report grant and an explicit denial cannot be bypassed by Sales Report', async () => {
  const auth = new Auth(), service = new ReportService(new Store(), auth)
  auth.permissions = [{ ...auth.permissions[0]!, subFeature: 'Sales Report', view: 1 }]
  await assert.rejects(() => service.profitMargin(account, { fromDate: '21-10-2026', toDate: '21-10-2026' }), (e: ApiError) => e.status === 403)
  auth.permissions.push({ ...auth.permissions[0]!, subFeature: 'Profit Margin Report', view: 0 })
  await assert.rejects(() => service.profitMargin(account, { fromDate: '21-10-2026', toDate: '21-10-2026' }), (e: ApiError) => e.status === 403)
})

test('sales tax grouping separates dates and calculates tax shares within each day', async () => {
  const store = new Store()
  store.salesRows = [sale({ qty: 1, salePrice: 100, discountAmount: 0 }), sale({ id: 2n, qty: 1, salePrice: 100, discountAmount: 0, gstPercentage: 12 }),
    sale({ id: 3n, billDate: new Date('2026-10-22T10:00:00Z'), qty: 1, salePrice: 300, discountAmount: 0 })]
  const data = await new ReportService(store, new Auth()).sales(account, { fromDate: '21-10-2026', toDate: '22-10-2026', groupByTax: true })
  assert.equal(data.rows.length, 3)
  assert.equal(data.rows[0]?.date, '22-10-2026'); assert.equal(data.rows[0]?.salePercent, 100)
  assert.equal(data.rows[1]?.salePercent, 50); assert.equal(data.rows[2]?.salePercent, 50)
  assert.equal(data.totals.netIncl, 500)
})

test('dashboard series SQL keeps bound timezone offsets out of GROUP BY', async () => {
  const { PrismaReportStore } = await import('../../../models/reports/prisma-store.ts')
  let query: { sql: string; values: unknown[] } | undefined
  const none = { findMany: async () => [] }
  const fake = { $queryRaw: async (sql: { sql: string; values: unknown[] }) => (query = sql, []), billMaster: none, prevBillMaster: none, billPayments: none, prevBillPayments: none, paymentModes: none, expenses: none, billTran: none, prevBillTran: none, customers: none }
  await new PrismaReportStore(fake as never).dashboard(7n, new Date('2026-10-30T12:00:00Z'))
  // ONLY_FULL_GROUP_BY cannot match a placeholder expression in SELECT to one in GROUP BY (MySQL error 1055).
  for (const clause of query!.sql.match(/GROUP BY [^\n]*/g) ?? []) assert.doesNotMatch(clause, /\?/)
  assert.equal(query!.values.includes('+05:30'), true)
})

test('restaurant dashboard uses KOT totals and keeps the retail response unchanged', async () => {
  const { PrismaReportStore } = await import('../../../models/reports/prisma-store.ts')
  const now = new Date('2026-10-30T12:00:00Z')
  const none = { findMany: async () => [] }
  let restaurantQueries = 0
  const fake = {
    kotMast: {
      groupBy: async ({ where, by }: { where: Record<string, unknown>; by: string[] }) => {
        assert.deepEqual(by, ['kot_status'])
        assert.deepEqual(where, {
          client_id: 7n, table_session_id: { gt: 0n }, kot_status: { in: [1, 2, 3, 4] },
          created_at: { gte: new Date('2026-10-29T18:30:00Z'), lte: new Date('2026-10-30T18:29:59.999Z') },
        })
        return [1, 2, 3, 4].map(kot_status => ({ kot_status, _count: { _all: kot_status } }))
      },
    },
    $queryRaw: async (query: { sql: string } | TemplateStringsArray) => {
      const sql = 'sql' in query ? query.sql : query.join('?')
      if (sql.includes('FROM table_sessions')) return [{ id: 4n, date: now, amount: 300 }]
      if (sql.includes('FROM kot_temp_tran')) return [{ id: 9n, date: now, amount: 125 }]
      if (sql.includes('FROM kot_bill_payments')) return [{ paymentModeId: 1n, paymentMode: 'Cash', amount: 1650 }]
      if (sql.includes('FROM kot_bill_mast')) return [{ period_type: 'weekly', period_key: '2026-10-29', total: 1100 }]
      return []
    },
    $transaction: async (queries: Promise<unknown>[]) => {
      restaurantQueries++
      return Promise.all(queries)
    },
    billMaster: none, prevBillMaster: none, billPayments: none, prevBillPayments: none,
    paymentModes: none, expenses: none, billTran: none, prevBillTran: none, customers: none,
    kotBillMast: {
      groupBy: async () => [{ bill_type: 0, _count: { _all: 12 }, _sum: { grand_total: 1200 } }],
      findMany: async () => [{ id: 1n, bill_no: 'K1', bill_date: now, bill_type: 0, grand_total: 100, bill_mode: 5 }],
    },
    kotPrevBillMast: {
      ...none,
      groupBy: async () => [{ bill_type: 2, _count: { _all: 3 }, _sum: { grand_total: 450 } }],
    },
  }
  const store = new PrismaReportStore(fake as never)
  const retail = await store.dashboard(7n, now)
  assert.equal(restaurantQueries, 0)
  assert.equal('restaurant' in retail, false)
  assert.equal(retail.totalSales, 0)

  const restaurant = await store.dashboard(7n, now, true)
  assert.equal(restaurantQueries, 1)
  assert.equal(restaurant.totalSales, 1650)
  assert.equal(restaurant.totalBills, 15)
  assert.equal(restaurant.salesPercentage, 50)
  assert.equal(restaurant.paymentSummary[0]?.amount, 1650)
  assert.deepEqual(restaurant.restaurant?.dineIn, { count: 12, amount: 1200 })
  assert.deepEqual(restaurant.restaurant?.takeAway, { count: 3, amount: 450 })
  assert.deepEqual(restaurant.restaurant?.active, { dineInCount: 1, takeAwayCount: 1, amount: 425 })
  assert.deepEqual(restaurant.restaurant?.dineInKots, { pending: 6, completed: 4 })
  assert.deepEqual(restaurant.restaurant?.recentOrders.map(order => order.status), ['Active', 'Active', 'Cancelled'])
})

test('stock movement balances work back from current stock and add up per day and per group', async () => {
  const store = new Store(), service = new ReportService(store, new Auth(), 25)
  const variant = (variantId: bigint, currentQty: number) => ({ productId: 2n, variantId, productCode: 'P1', variantCode: `V${variantId}`, productName: 'Rice', category: 'Food', subCategory: 'Grains', brand: 'Acme', currentQty })
  const move = (day: string, kind: StockMovementSource['movements'][number]['kind'], qty: number) => ({ variantId: 3n, day, kind, qty })
  store.movement = { truncated: false, variants: [variant(3n, 50), variant(4n, 7)], movements: [
    move('2026-10-01', 'stockIn', 20), move('2026-10-01', 'freeIn', 2), move('2026-10-01', 'sales', 4), move('2026-10-01', 'freeSales', 1),
    move('2026-10-02', 'stockOut', 3), move('2026-10-02', 'adjust', -2), move('2026-10-02', 'refund', 1),
    // After the range: undone from the current 50 to get the closing balance.
    move('2026-10-03', 'sales', 6), move('2026-10-03', 'stockIn', 10),
  ] }
  const detailed = await service.stockMovement(account, { fromDate: '01-10-2026', toDate: '02-10-2026', reportType: 'detailed' })
  assert.deepEqual((detailed.rows as Array<Record<string, unknown>>).map(row => [row.date, row.openingBalance, row.closingBalance]), [['01-10-2026', 33, 50], ['02-10-2026', 50, 46]])
  assert.deepEqual(store.movementFilters?.fromDay, new Date('2026-10-01T00:00:00Z'))
  assert.deepEqual(store.movementFilters?.from, new Date('2026-09-30T18:30:00Z'))
  const summary = await service.stockMovement(account, { fromDate: '01-10-2026', toDate: '02-10-2026' })
  // The variant without movements still counts towards the group's balances.
  assert.deepEqual(summary.rows, [{ id: 1, category: 'Food', subCategory: 'Grains', brand: 'Acme', openingBalance: 40, stockIn: 20, freeQty: 2, purchase: 0, purchaseFree: 0, purchaseReturn: 0, stockOut: 3, stockAdjust: -2, sales: 4, freeSales: 1, refund: 1, closingBalance: 53 }])
  assert.equal(summary.totals.closingBalance, 53)
  store.movement = { variants: [], movements: [], truncated: true }
  await assert.rejects(() => service.stockMovement(account, { fromDate: '01-10-2026', toDate: '02-10-2026' }), (error: any) => error.status === 422)
})

test('stock movement source classifies transfers, adjustments, bills, KOT lines, GRNs and purchase returns', async () => {
  const { PrismaReportStore } = await import('../../../models/reports/prisma-store.ts')
  const list = (rows: unknown[]) => ({ findMany: async () => rows })
  const at = (iso: string) => new Date(iso)
  const fake = {
    products: list([{ id: 2n, product_code: 'P1', product_full_name: 'Rice', category_id: 1n, sub_category_id: null, brand_id: null }]),
    productVariants: list([{ id: 3n, product_id: 2n, variant_code: 'V3', variant_qty: 40 }]),
    categories: list([{ id: 1n, category_name: 'Food' }]), subCategories: list([]), brands: list([]),
    transferInMast: list([{ id: 11n, transfer_in_date: at('2026-10-01T00:00:00Z') }]),
    transferInTran: list([{ transfer_in_id: 11n, variant_id: 3n, qty: 10, free_qty: 2 }]),
    transferOutMast: list([{ id: 12n, transfer_out_date: at('2026-10-01T00:00:00Z') }]),
    transferOutTran: list([{ transfer_out_id: 12n, variant_id: 3n, qty: 1 }]),
    stockAdjustmentsMast: list([{ id: 13n, stock_adjustment_date: at('2026-10-01T00:00:00Z'), stock_type: 2 }]),
    stockAdjustmentsTran: list([{ stock_adjustment_id: 13n, variant_id: 3n, qty: 2 }]),
    // Bill 1 is a sale, bill 2 a refund; bill 3 was cancelled, so it has no master in the query result.
    billMaster: list([{ bill_num: 1, bill_date: at('2026-10-01T05:00:00Z'), bill_mode: 1 }, { bill_num: 2, bill_date: at('2026-10-01T19:00:00Z'), bill_mode: 4 }]),
    billTran: list([
      { bill_num: 1, bill_date: at('2026-10-01T05:00:00Z'), variant_id: 3n, qty: 3, bill_mode: 1, mrp: 50, sale_price: 45 },
      { bill_num: 1, bill_date: at('2026-10-01T05:00:00Z'), variant_id: 3n, qty: 1, bill_mode: 4, mrp: 0, sale_price: 0 },
      { bill_num: 2, bill_date: at('2026-10-01T19:00:00Z'), variant_id: 3n, qty: -2, bill_mode: 4, mrp: 50, sale_price: 45 },
      { bill_num: 2, bill_date: at('2026-10-01T19:00:00Z'), variant_id: 3n, qty: -1, bill_mode: 4, mrp: 0, sale_price: 0 },
      { bill_num: 3, bill_date: at('2026-10-01T06:00:00Z'), variant_id: 3n, qty: 9, bill_mode: 1, mrp: 50, sale_price: 45 },
    ]),
    prevBillMaster: list([]), prevBillTran: list([]),
    kotBillMast: list([{ bill_no: 'K1' }]), kotBillTran: list([{ bill_date: at('2026-10-01T06:00:00Z'), variant_id: 3n, qty: 4 }]),
    // A posted GRN brings 15 + 1 free in; a posted purchase return takes 2 out.
    grns: list([{ id: 21n, grn_date: at('2026-10-01T00:00:00Z') }]), grnLines: list([{ grn_id: 21n, variant_id: 3n, accepted_qty: 15, free_qty: 1 }]),
    purchaseReturns: list([{ id: 22n, prn_date: at('2026-10-01T00:00:00Z') }]), purchaseReturnLines: list([{ prn_id: 22n, variant_id: 3n, return_qty: 2 }]),
  }
  const source = await new PrismaReportStore(fake as never).stockMovementSource(7n, { fromDay: at('2026-10-01T00:00:00Z'), from: at('2026-09-30T18:30:00Z') }, 100)
  // The refunds at 19:00 UTC fall on 2 Oct in India; a free item refunded at price 0 returns stock too.
  assert.deepEqual(source.movements.map(move => [move.day, move.kind, move.qty]), [
    ['2026-10-01', 'stockIn', 10], ['2026-10-01', 'freeIn', 2], ['2026-10-01', 'stockOut', 1], ['2026-10-01', 'adjust', -2],
    ['2026-10-01', 'sales', 3], ['2026-10-01', 'freeSales', 1], ['2026-10-02', 'refund', 2], ['2026-10-02', 'refund', 1], ['2026-10-01', 'sales', 4],
    ['2026-10-01', 'purchase', 15], ['2026-10-01', 'purchaseFree', 1], ['2026-10-01', 'purchaseReturn', 2],
  ])
  assert.deepEqual(source.variants.map(row => [row.category, row.currentQty]), [['Food', 40]])
  assert.equal((await new PrismaReportStore(fake as never).stockMovementSource(7n, { fromDay: at('2026-10-01T00:00:00Z'), from: at('2026-09-30T18:30:00Z') }, 5)).truncated, true)
})

test('restaurant reports enforce exact permissions, page results and total all rows', async () => {
  const auth = new Auth()
  auth.permissions[0]!.subFeature = 'Discounts & Offers Report'
  const store = Object.assign(new Store(), { restaurantRows: async (client: bigint) => {
    assert.equal(client, 7n)
    return [{ discountAmount: 4.20, billAmount: 91 }, { discountAmount: 2.1, billAmount: 35 }]
  } })
  const service = new ReportService(store, auth, 1)
  const request = { fromDate: '01-12-2026', toDate: '02-12-2026' }
  await assert.rejects(service.restaurant(account, 'reservation', request), /permission/)
  await assert.rejects(service.restaurant(account, 'cancellation', request), /permission/)
  const data = await service.restaurant(account, 'discounts', request)
  assert.equal(data.rows.length, 1)
  assert.equal(data.totals.discountAmount, 6.3)
  assert.equal(data.pagination.totalRecords, 2)
  assert.equal((await service.restaurant(account, 'discounts', { ...request, exportAll: true })).rows.length, 2)
})

test('restaurant reports distinguish checked out bookings, offers and partial cancellations', async () => {
  const { restaurantRows } = await import('../../../models/reports/restaurant.ts')
  const day = new Date('2026-12-01T08:00:00Z')
  const dates = { from: day, to: day, calendarFrom: day, calendarTo: day }
  const ticket = { kot_no: '10', kot_date: day }
  const bill = { bill_no: '8', bill_date: day, grand_total: 95, discount: 5, coupon_id: 3n }
  const db = {
    tableReservations: { findMany: async () => [{ id: 1n, reservation_time: day, reservation_status: 5,
      no_of_persons: 3, duration_minutes: 60, rel_table_id: { table_name: 'A' } }] },
    tableSessions: { findMany: async () => [{ reservation_id: 1n }] },
    kotBillMast: { findMany: async () => [bill] }, kotPrevBillMast: { findMany: async () => [bill] },
    audits: { findMany: async () => [{ created_at: day, description: 'KOT bill 8 saved with coupon #3, amount 5.00' }] },
    kotMast: { findMany: async () => [ticket] },
    kotTran: { findMany: async () => [{ qty: 2, rel_kot_id: { ...ticket, kot_no: '11' }, rel_product_id: { product_full_name: 'Tea' } }] },
  } as unknown as Parameters<typeof restaurantRows>[0]
  assert.equal((await restaurantRows(db, 7n, 'reservation', dates, 100))[0]?.status, 'Completed')
  const offers = await restaurantRows(db, 7n, 'discounts', dates, 100)
  assert.equal(offers.length, 1)
  assert.equal(offers[0]?.offer, 'Coupon')
  assert.equal(offers[0]?.discountAmount, 5)
  const rows = await restaurantRows(db, 7n, 'cancellation', dates, 100)
  assert.deepEqual(rows.map(r => r.type).sort(), ['Bill', 'Item', 'KOT'])
  assert.equal(rows.find(r => r.type === 'Item')?.detail, '2 x Tea')
})

test('payment collection selects KOT payments by authenticated business type only', async () => {
  const store = new Store()
  const service = new ReportService(store, new Auth())
  const input = { fromDate: '21-10-2026', toDate: '21-10-2026' }
  await service.paymentCollection(account, input)
  assert.equal(store.paymentFilters?.restaurant, false)
  await service.paymentCollection({ ...account, businessType: 'Food & Beverage' }, input)
  assert.equal(store.paymentFilters?.restaurant, true)
  await service.paymentCollection({ ...account, client: { ...account.client, businessTypeId: 2 } }, input)
  assert.equal(store.paymentFilters?.restaurant, true)
  await assert.rejects(service.paymentCollection(account, { ...input, restaurant: true }), /Invalid payment/)
})

test('restaurant collections read current and archived KOT bills and bind filters', async () => {
  const { PrismaReportStore } = await import('../../../models/reports/prisma-store.ts')
  const date = new Date('2026-10-21T08:00:00Z')
  const store = new PrismaReportStore({
    $queryRaw: async (parts: TemplateStringsArray, ...params: unknown[]) => {
      const sql = parts.join('?')
      assert.match(sql, /FROM kot_bill_payments/)
      assert.match(sql, /FROM kot_bill_mast/)
      assert.match(sql, /FROM kot_prev_bill_mast/)
      assert.equal(sql.split('b.bill_mode <> 5').length, 3)
      assert.equal(params[0], 7n)
      assert.deepEqual((params[3] as { values: unknown[] }).values, [3n])
      assert.deepEqual((params[4] as { values: unknown[] }).values, [9n])
      return [{ id: 5n, bill_no: '12', bill_date: date, user_id: 3n, payment_mode_id: 9n,
        payment_mode: 'UPI', amount: '155.75', tendered_change: 0 }]
    },
  } as unknown as ConstructorParameters<typeof PrismaReportStore>[0])
  const result = await store.paymentSource(7n, { from: date, to: date, restaurant: true,
    page: 1, perPage: 25, crossTab: false, userId: 3n, paymentModeId: 9n }, 100)
  assert.equal(result.rows[0]?.paymentMode, 'UPI')
  assert.equal(result.rows[0]?.amount, 155.75)
})

test('only restaurant sales views can access the KOT sales source', async () => {
  const input = { fromDate: '21-10-2026', toDate: '21-10-2026', salesView: 'order' }
  let calls = 0
  const store = Object.assign(new Store(), {
    async restaurantSales(client: bigint, _filters: SalesReportFilters, view: string) {
      calls++
      assert.equal(client, 7n)
      assert.equal(view, 'order')
      return { rows: [{ id: 1, orderType: 'Delivery' }], totals: { netIncl: 120 } }
    },
  })
  const service = new ReportService(store, new Auth())
  const restaurant = { ...account, businessType: 'Restaurant', client: { ...account.client, businessTypeId: 2 } }
  await assert.rejects(service.sales(account, input), /Invalid sales/)
  await assert.rejects(service.sales(restaurant, { ...input, salesView: 'bogus' }), /Invalid sales/)
  await service.sales(account, { fromDate: input.fromDate, toDate: input.toDate })
  assert.ok(store.salesFilters)
  assert.equal(calls, 0)
  const report = await service.sales(restaurant, input)
  assert.equal(report.totals.netIncl, 120)
  assert.equal(calls, 1)
})

test('restaurant sales reconcile six views across archive overlap, tax modes, filters and cancellations', async () => {
  const { restaurantSales } = await import('../../../models/reports/restaurant-sales.ts')
  const bill_date = new Date('2026-10-21T08:00:00Z')
  const bill = { bill_date, waiter_id: 8n, bill_no: '1', bill_type: 0, bill_mode: 1, discount: 10, grand_total: 150, tax: 5, additional_charges: 0, round_off_value: 0 }
  const item = { bill_date, bill_no: '1', product_id: 1n, variant_id: 11n, qty: 1, price: 110, discount_amount: 10, gst_percentage: 5, gst_amount: 5 }
  const second = { ...item, product_id: 2n, variant_id: 22n, price: 50, discount_amount: 0, gst_percentage: 0, gst_amount: 0 }
  const table = (rows: unknown[]) => ({ findMany: async ({ where }: { where: { client_id: bigint } }) => {
    assert.equal(where.client_id, 7n)
    return rows
  } })
  const db = {
    clientUsers: table([{ id: 8n, name: 'Ravi' }]),
    kotBillMast: table([bill, { ...bill, bill_no: '3', bill_mode: 5 }]),
    kotPrevBillMast: table([bill, { ...bill, bill_no: '2', bill_type: 3, grand_total: 105 }]),
    kotBillTran: table([item, second, { ...second, bill_no: '3' }]),
    kotPrevBillTran: table([item, second, { ...item, bill_no: '2' }]),
    products: table([{ id: 1n, category_id: 1n, product_full_name: 'Tea' }, { id: 2n, category_id: 2n, product_full_name: 'Cake' }]),
    categories: table([{ id: 1n, category_name: 'Drinks' }, { id: 2n, category_name: 'Desserts' }]),
  } as unknown as Parameters<typeof restaurantSales>[0]
  const filters: SalesReportFilters = { from: bill_date, to: bill_date, page: 1, perPage: 10, groupByTax: false, reportType: 'summary' }
  const scope = { productIds: [], variantIds: [] }
  const previous = new Date('2026-10-20T08:00:00Z')
  const dailyDb = {
    ...db,
    kotBillMast: table([bill]), kotBillTran: table([item, second]),
    kotPrevBillMast: table([{ ...bill, bill_date: previous }]),
    kotPrevBillTran: table([item, second].map(line => ({ ...line, bill_date: previous }))),
  } as unknown as typeof db
  for (const view of ['summary', 'item', 'category', 'order', 'tax', 'hour'] as const) {
    const daily = await restaurantSales(dailyDb, 7n, { ...filters, from: previous }, view, 100, scope)
    assert.deepEqual([...new Set(daily.rows.map(row => row.date))], ['21-10-2026', '20-10-2026'])
    for (const date of ['21-10-2026', '20-10-2026']) {
      assert.equal(daily.rows.filter(row => row.date === date).reduce((n, row) => n + Number(row.netIncl), 0), 150)
    }
    const result = await restaurantSales(db, 7n, filters, view, 100, scope)
    assert.deepEqual(result.totals, { billCount: 2, qtySold: 3, totalSales: 275, discountAmount: 20, taxAmount: 10, netIncl: 255, netExcl: 245, avgBill: 127.5 })
    assert.equal(result.rows.reduce((sum, row) => sum + Number(row.netIncl), 0), 255)
    if (view === 'order') assert.deepEqual(result.rows.map(r => r.orderType), ['Dine-in', 'Delivery'])
    if (view === 'hour') assert.equal(result.rows[0]?.hour, '13:00 - 13:59')
    if (view === 'category') assert.equal(result.rows[0]?.salePercent, 80.39)
  }
  const store = Object.assign(new Store(), {
    restaurantSales: (id: bigint, f: SalesReportFilters, view: Parameters<typeof restaurantSales>[3], limit: number) =>
      restaurantSales(db, id, f, view, limit, scope),
  })
  const service = new ReportService(store, new Auth(), 1)
  const restaurant = { ...account, client: { ...account.client, businessTypeId: 2 } }
  const dates = { fromDate: '21-10-2026', toDate: '21-10-2026', page: 1 }
  const summary = await service.billWiseSales(restaurant, dates)
  assert.equal(summary.rows.length, 1)
  assert.equal(summary.rows[0]?.billNo, '1')
  assert.equal('netIncl' in summary.totals && summary.totals.netIncl, 150)
  const details = await service.billWiseSales(restaurant, { ...dates, reportType: 'detailed', exportAll: true })
  assert.deepEqual(details.rows.map(row => row.itemName), ['Tea', 'Cake'])
  assert.ok(summary.rows[0] && 'waiter' in summary.rows[0] && summary.rows[0].waiter === 'Ravi')
  assert.deepEqual(details.rows.map(row => 'waiter' in row && row.waiter), ['Ravi', 'Ravi'])
  assert.deepEqual(details.totals, summary.totals)
  await assert.rejects(service.billWiseSales(account, { ...dates, reportType: 'summary' }), /Invalid billwise/)
  const filtered = await restaurantSales(db, 7n, { ...filters, gstPercentage: 0 }, 'item', 100, scope)
  assert.equal(filtered.totals.netIncl, 50)
  assert.equal(filtered.rows[0]?.itemName, 'Cake')
  await assert.rejects(restaurantSales(db, 7n, filters, 'summary', 1, scope), /Narrow/)
})

test('restaurant payment views group before paging and share net totals across pages and exports', async () => {
  const store = new Store()
  const service = new ReportService(store, new Auth(), 1)
  const restaurant = { ...account, businessType: 'Restaurant' }
  const input = { fromDate: '20-10-2026', toDate: '21-10-2026', paymentView: 'date' }
  const sale = store.paymentRows[0]!
  const upi = { ...sale, id: 3n, paymentModeId: 2n, paymentMode: 'UPI', amount: 120 }
  store.paymentRows.push(upi, { ...upi, id: 4n, billDate: new Date('2026-10-20T09:12:00Z'), amount: 100 })
  await assert.rejects(service.paymentCollection(account, input), /Invalid payment/)
  await assert.rejects(service.paymentCollection(restaurant, { ...input, paymentView: 'unknown' }), /Invalid payment/)
  const daily = await service.paymentCollection(restaurant, input)
  assert.ok('totals' in daily)
  assert.equal(daily.pagination.totalRecords, 2)
  assert.equal(daily.rows.length, 1)
  assert.equal(daily.rows[0]?.rowTotal, 300)
  assert.deepEqual(daily.totals, { paymentMode_1: 180, paymentMode_2: 220, rowTotal: 400 })
  const modes = await service.paymentCollection(restaurant, { ...input, paymentView: 'mode', exportAll: true })
  assert.ok('totals' in modes)
  assert.deepEqual(modes.totals, { totalCollection: 400, transactionCount: 3, collectionShare: 100 })
  assert.equal(modes.rows[0]?.collectionShare, 45)
  const bills = await service.paymentCollection(restaurant, { ...input, paymentView: 'bill', page: 2 })
  assert.ok('totals' in bills)
  assert.deepEqual(bills.rows[0], { id: 2, date: '20-10-2026', time: '14:42', billNo: '10', cashier: 'Cashier', paymentMode_2: 100, rowTotal: 100 })
  assert.deepEqual(bills.totals, daily.totals)
})

test('restaurant KOT uses calendar days, waiter filters and full-range status counts before pagination', async () => {
  const { restaurantKot } = await import('../../../models/reports/restaurant-kot.ts')
  const day = new Date('2026-10-21T00:00:00Z')
  const ticket = { kot_date: day, created_at: new Date('2026-10-21T09:30:00Z'), waiter_id: 8n, table_id: 2n, table_session_id: 4n }
  const tickets = [1,2,3,4,5].map(status => ({ ...ticket, kot_status: status, id: BigInt(status), kot_no: String(status) }))
  const table = (rows: unknown[]) => ({ findMany: async () => rows })
  const db = {
    kotMast: {
      groupBy: async () => [{ waiter_id: 8n }],
      findMany: async ({ where }: { where: Record<string, unknown> }) => {
        assert.equal(where.client_id, 7n)
        assert.equal(where.waiter_id, 8n)
        assert.equal(where.table_id, 2n)
        assert.deepEqual(where.kot_date, { gte: day, lte: new Date('2026-10-21T23:59:59.999Z') })
        if (where.kot_status) {
          assert.equal(where.kot_status, 1)
          assert.deepEqual(where.kot_no, { contains: '1' })
          return tickets.slice(0, 1)
        }
        return tickets
      },
    },
    clientUsers: table([{ id: 8n, name: 'Waiter A' }]), tables: table([{ id: 2n, table_name: 'T2' }]),
    products: table([{ id: 9n, product_full_name: 'Rice' }]),
    kotTran: table([{ kot_id: 1n, product_id: 9n, qty: 2, item_status: 1 },
      { kot_id: 1n, product_id: 9n, qty: 1, item_status: 5 }, { kot_id: 5n, product_id: 9n, qty: 3, item_status: 1 }]),
  } as unknown as Parameters<typeof restaurantKot>[0]
  const store = Object.assign(new Store(), {
    restaurantKot: (client: bigint, filters: Parameters<typeof restaurantKot>[2], limit: number) => restaurantKot(db, client, filters, limit),
  })
  const service = new ReportService(store, new Auth(), 1)
  const restaurant = { ...account, businessType: 'Restaurant' }
  const input = { fromDate: '21-10-2026', toDate: '21-10-2026', tableId: 2, userId: 8 }
  await assert.rejects(service.kot(account, input), /Invalid KOT/)
  await assert.rejects(service.kot(restaurant, { ...input, status: 6 }), /Invalid KOT/)
  const summary = await service.kot(restaurant, input)
  assert.ok('totals' in summary)
  assert.deepEqual(summary.totals, { kotCount: 5, kotPending: 1, kotPreparing: 1, kotReady: 1, kotServed: 1, kotCancelled: 1 })
  assert.deepEqual(summary.rows, [{ id: 1, date: '21-10-2026', waiter: 'Waiter A', ...summary.totals }])
  const detailed = { ...input, reportType: 'detailed' }
  const page = await service.kot(restaurant, detailed)
  assert.ok('totals' in page)
  assert.deepEqual(page.totals, { kotQty: 2, cancelledQty: 4 })
  assert.equal(page.rows.length, 1)
  assert.equal(page.pagination.totalRecords, 5)
  const all = await service.kot(restaurant, { ...detailed, exportAll: true })
  assert.equal(all.rows.length, 5)
  const filtered = await service.kot(restaurant, { ...detailed, status: 1, kotNo: '1' })
  assert.deepEqual(filtered.rows[0], { id: 1, date: '21-10-2026', time: '15:00', kotNo: '1', orderType: 'Dine-in',
    table: 'T2', waiter: 'Waiter A', kotStatus: 'Pending', itemSummary: 'Rice x 2; Rice x 1 (Cancelled)', kotQty: 2, cancelledQty: 1 })
})

test('restaurant stock keeps units separate, distinct products, full totals, thresholds and detail filters', async () => {
  const base = (await new Store().stockSource()).rows[0]!
  const stock = [
    { ...base, availableQty: 1.234, minStock: 2, costPrice: 50, uom: 'kg', lastInwardDate: new Date('2026-10-19') },
    { ...base, variantId: 4n, availableQty: 2, minStock: 2, costPrice: 40, uom: 'kg' },
    { ...base, productId: 9n, variantId: 5n, availableQty: 0, uom: 'pcs' },
    { ...base, productId: 8n, variantId: 6n, availableQty: -1, costPrice: 10, uom: 'pcs' },
  ]
  const store = Object.assign(new Store(), { stockSource: async (client: bigint, filters: { restaurant?: boolean }) => {
    assert.equal(client, 7n)
    assert.equal(filters.restaurant, true)
    return { rows: stock, truncated: false }
  } })
  const restaurant = { ...account, businessType: 'Restaurant' }
  const service = new ReportService(store, new Auth(), 1)
  const input = { asOnDate: '21-10-2026', reportType: 'summary' }
  const summary = await service.stockStatus(restaurant, input)
  assert.equal(summary.pagination.totalRecords, 2)
  assert.deepEqual(summary.rows[0], { id: 1, category: 'Food', subCategory: 'Rice', uom: 'kg', productCount: 1, availableQty: 3.234, amountCp: 141.7 })
  assert.deepEqual(summary.totals, { productCount: 3, amountCp: 131.7, availableQty: '3.234 kg, -1 pcs', uom: '' })
  const detailed = { ...input, reportType: 'detailed', exportAll: true }
  const all = await service.stockStatus(restaurant, detailed)
  assert.deepEqual(all.rows.map(r => r.stockStatus), ['Low Stock', 'In Stock', 'Out of Stock', 'Negative Stock'])
  assert.equal(all.rows[0]?.stockDays, 2)
  assert.equal(all.rows[1]?.stockDays, null)
  const low = await service.stockStatus(restaurant, { ...detailed, stockStatus: 'Low Stock', quantityOperator: '<', quantity: 2 })
  assert.equal(low.totals.availableQty, 1.234)
  assert.equal(low.totals.amountCp, 61.7)
  await assert.rejects(service.stockStatus(account, { ...input, stockStatus: 'Low Stock' }), /Invalid stock/)
})

test('restaurant as-of inventory reverses KOT sales, components and later cancellations without retail lines', async () => {
  const { PrismaReportStore } = await import('../../../models/reports/prisma-store.ts')
  const empty = { findMany: async () => [] }
  const db = {
    products: { findMany: async () => [{ id: 1n, product_full_name: 'Rice' }] },
    productVariants: { findMany: async () => [{ id: 5n, product_id: 1n, variant_qty: 10 }] },
    categories: empty, subCategories: empty, brands: empty, taxes: empty, unitTypes: empty,
    productPurchaseSettings: { findMany: async () => [{ variant_id: 5n, min_stock: 15 }] },
    $queryRaw: async (query: { sql: string; values: unknown[] }) => {
      assert.doesNotMatch(query.sql, /FROM bill_tran /)
      if (query.sql.includes('inward_date')) return []
      if (!query.sql.includes('kot_bill_tran')) {
        // Without retail bills, transfer-in defines the UNION column names.
        assert.match(query.sql, /SUM\(t\.qty\+t\.free_qty\) AS qty FROM transfer_in_tran/i)
        return [{ variant_id: 5n, qty: 2 }]
      }
      assert.match(query.sql, /kot_prev_bill_tran/)
      assert.match(query.sql, /NOT EXISTS/)
      assert.match(query.sql, /m.updated_at>=/)
      assert.ok(query.values.includes(7n))
      return [
        { product_id: 1n, variant_id: 5n, qty: 3 },
        { product_id: 1n, variant_id: 5n, qty: 1, bill_mode: 5 },
        { product_id: 3n, variant_id: 9n, qty: 2, combo_snapshot: JSON.stringify({ parts: [{ productId: 1, variantId: 5, quantity: 0.5 }] }) },
        { product_id: 7n, variant_id: 8n, qty: 1, missing_combo: 1 },
      ]
    },
  }
  const store = new PrismaReportStore({ $transaction: async (work: (db: unknown) => unknown) => work(db) } as unknown as ConstructorParameters<typeof PrismaReportStore>[0])
  const result = await store.stockSource(7n, { restaurant: true, from: new Date('2026-10-21'), to: new Date('2026-10-21T23:59:59.999Z'),
    asOnDate: new Date('2026-10-21T18:29:59.999Z'), page: 1, perPage: 25, reportType: 'detailed', groupByTax: false }, 100)
  assert.equal(result.rows[0]?.availableQty, 11)
  assert.equal(result.rows[0]?.minStock, 15)
  assert.equal(result.missingCombo, true)
})

test('restaurant GST, customer sales and profit reconcile to KOT totals with discounts, walk-ins and combo costs', async () => {
  const { restaurantSales } = await import('../../../models/reports/restaurant-sales.ts')
  const bill_date = new Date('2026-10-21T08:00:00Z')
  const bill = { bill_date, bill_no: '001', customer_id: 4n, bill_type: 0, bill_mode: 1, discount: 10, grand_total: 157, tax: 5, additional_charges: 2, round_off_value: 0 }
  const item = { bill_date, bill_no: '001', product_id: 1n, variant_id: 11n, qty: 1, price: 110, discount_amount: 10, gst_percentage: 5, gst_amount: 5,
    combo_snapshot: { parts: [{ productId: 3, variantId: 33, quantity: 2 }] } }
  const second = { ...item, product_id: 2n, variant_id: 22n, price: 50, discount_amount: 0, gst_percentage: 0, gst_amount: 0, combo_snapshot: null }
  const table = (rows: unknown[]) => ({ findMany: async ({ where }: { where: { client_id: bigint } }) => {
    assert.equal(where.client_id, 7n)
    return rows
  } })
  const db = {
    kotBillMast: table([bill, { ...bill, bill_no: '003', bill_mode: 5 }]),
    kotPrevBillMast: table([bill, { ...bill, customer_id: null, bill_no: '002', bill_type: 3, grand_total: 100, additional_charges: 0 }]),
    kotBillTran: table([item, second, { ...item, bill_no: '003' }]),
    kotPrevBillTran: table([item, second, { ...item, combo_snapshot: undefined, bill_no: '002' }]),
    products: table([{ id: 1n, category_id: 1n, product_code: 'P1', product_full_name: 'Tea' }, { id: 2n, category_id: 2n, product_code: 'P2', product_full_name: 'Cake' }]),
    categories: table([{ id: 1n, category_name: 'Drinks' }, { id: 2n, category_name: 'Desserts' }]),
    customers: table([{ id: 4n, customer_name: 'Arun' }]),
    productVariants: table([{ id: 11n, cost_price: 20 }, { id: 22n, cost_price: 10 }, { id: 33n, cost_price: 15 }]),
  } as unknown as Parameters<typeof restaurantSales>[0]
  const store = Object.assign(new Store(), {
    restaurantSales: (client: bigint, filters: SalesReportFilters, view: Parameters<typeof restaurantSales>[3], limit: number) =>
      restaurantSales(db, client, filters, view, limit, { productIds: [], variantIds: [] }),
  })
  const service = new ReportService(store, new Auth(), 1)
  const restaurant = { ...account, businessType: 'Restaurant' }
  const dates = { fromDate: '21-10-2026', toDate: '21-10-2026' }
  const input = { ...dates, reportType: 'summary' }
  const sales = await service.sales(restaurant, { ...input, salesView: 'summary' })
  for (const reportType of ['summary', 'detailed']) {
    const request = { ...dates, reportType, exportAll: true }
    const tax = await service.taxBreakup(restaurant, request)
    const profit = await service.profitMargin(restaurant, request)
    const customer = await service.customerSales(restaurant, request)
    for (const result of [tax, profit, customer]) {
      assert.ok('restaurantReport' in result && result.restaurantReport)
      assert.equal(result.totals.netIncl, sales.totals.netIncl)
      assert.equal(result.totals.netExcl, 247)
      assert.equal(result.totals.taxAmount, 10)
      assert.equal(result.totals.discountAmount, 20)
    }
    assert.equal(tax.rows.length, reportType === 'summary' ? 1 : 2)
    assert.deepEqual(tax.taxRates, [0, 5])
    assert.equal(tax.totals.gst5Sales, 195)
    assert.equal(tax.totals.gst0Sales, 50)
    assert.equal(tax.totals.otherCharges, 2)
    assert.equal(tax.totals.totalAmount, 257)
    assert.equal(profit.totals.costValue, 60)
    assert.equal(profit.totals.netProfit, 187)
    assert.equal(profit.totals.profitPercent, 75.71)
    assert.ok(customer.rows.some(r => r.customerName === 'Walk-in'))
    if (reportType === 'detailed') assert.ok(customer.rows.some(r => r.unitPrice === 110))
  }
  const filtered = await service.customerSales(restaurant, { ...input, customerId: 4 })
  assert.equal(filtered.rows[0]?.customerName, 'Arun')
  assert.ok('netIncl' in filtered.totals && filtered.totals.netIncl === 157)
  const next = await service.customerSales(restaurant, { ...input, page: 2 })
  assert.equal(next.rows[0]?.customerName, 'Walk-in')
  const zero = await service.taxBreakup(restaurant, { ...input, gstPercentage: 0 })
  assert.deepEqual(zero.taxRates, [0])
  assert.equal(zero.totals.basicValue, 50)
})

test('restaurant movements use the Stock Status snapshot, including idle variants, purchases and cancelled KOT components', async () => {
  const { PrismaReportStore } = await import('../../../models/reports/prisma-store.ts')
  const table = (values: unknown[]) => ({ findMany: async () => values })
  const empty = table([])
  const db = {
    products: table([{ id: 1n, product_full_name: 'Rice', product_code: 'R', unit_type_id: 1n }]),
    productVariants: table([{ id: 5n, product_id: 1n, variant_qty: 10, variant_code: 'A' }, { id: 6n, product_id: 1n, variant_qty: 3, variant_code: 'B' }]),
    categories: empty, subCategories: empty, brands: empty, taxes: empty, unitTypes: table([{ id: 1n, unit_type_code: 'kg' }]), productPurchaseSettings: empty,
    $queryRaw: async (query: { sql: string; values: unknown[] }) => {
      assert.ok(query.values.includes(7n))
      assert.doesNotMatch(query.sql, /FROM bill_tran /)
      if (query.sql.includes('inward_date')) return []
      if (query.sql.includes('kot_bill_tran')) {
        if (!query.sql.includes('BETWEEN')) return [{ variant_id: 5n, product_id: 1n, bill_mode: 1, qty: 2 }]
        const line = { bill_date: new Date('2026-10-20T10:00Z'), updated_at: new Date('2026-10-21T12:00Z'), price: 10,
          bill_mode: 5, variant_id: 9n, product_id: 3n, qty: 3, combo_snapshot: JSON.stringify({ parts: [{ productId: 1, variantId: 5, quantity: 2 }] }) }
        return [line, { ...line, bill_mode: 1, qty: 1 }, { ...line, qty: 1, combo_snapshot: '{bad json' }]
      }
      if (query.sql.includes('BETWEEN')) return [{ day: new Date('2026-10-20'), kind: 'purchase', variant_id: 5n, qty: 4, free: 2, returned: 1 }]
      return [{ variant_id: 5n, qty: 1 }]
    },
  }
  const store = new PrismaReportStore({ $transaction: async (work: (db: unknown) => unknown) => work(db),
    ...db } as unknown as ConstructorParameters<typeof PrismaReportStore>[0])
  const service = new ReportService(store, new Auth())
  const restaurant = { ...account, businessType: 'Restaurant' }
  const input = { fromDate: '20-10-2026', toDate: '21-10-2026' }
  const status = await service.stockStatus(restaurant, { asOnDate: input.toDate, reportType: 'summary' })
  for (const reportType of ['summary', 'detailed']) {
    const report = await service.stockMovement(restaurant, { ...input, reportType })
    assert.equal(report.totals.closingBalance, status.totals.availableQty)
    assert.equal(report.totals.closingBalance, 14)
    assert.equal(report.totals.openingBalance, 11)
    assert.equal(report.totals.sales, 8)
    assert.equal(report.totals.refund, 6)
    assert.equal(report.rows.length, reportType === 'summary' ? 1 : 3)
    assert.ok(report.valuationNote)
  }
})

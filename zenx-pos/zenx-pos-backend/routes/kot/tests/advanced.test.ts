import { Prisma } from '@prisma/client'
import assert from'node:assert/strict';import{test}from'node:test';import type{Account,AuthStore,PermissionRow}from'../../../models/auth/contracts.ts';import{advancedKotOperations,type AdvancedKotOperation,type KotAdvancedStore}from'../../../models/kot/advanced-contracts.ts';import{ApiError}from'../../auth/service.ts';import{KotAdvancedService}from'../advanced-service.ts';
import type{PrismaClient}from'@prisma/client';import{PrismaKotAdvancedStore}from'../../../models/kot/advanced-store.ts';
import { hash } from 'bcryptjs';
const account:Account={user:{id:3n,clientId:7n,name:'Waiter',mobile:'9876543210',email:'a@x',passwordHash:null,roleId:4,updatedAt:null},client:{id:7n,businessTypeId:2,businessName:'Cafe',logo:null,address:'',city:'',startDate:new Date('2025-01-01'),endDate:new Date('2030-01-01')},businessType:'Restaurant',roleTitle:'Waiter'};
class Auth implements AuthStore{permissions:PermissionRow[]=[{featureId:1n,feature:'KOT',featurePriority:1,subFeatureId:null,subFeature:null,subFeaturePriority:null,view:1,add:1,edit:1}];async findAccountByLogin(){return null}async findAccountByIdentity(){return null}async listPermissions(){return this.permissions}async getProfile(){return null}async recordAudit(){}async changePassword(){return new Date()}}
// Fakes default to a business day that is still open.
const noProductOffers = { findMany: async () => [] };
const noGroupDiscounts = { findMany: async () => [] };
const noPurchaseSchemes = { findMany: async () => [] };
const noActivity = { aggregate: async()=>({_min:{bill_date:null,kot_date:null,checkin_time:null}}) };
const openDay=<T extends object>(db:T)=>({
  clientUsers:{findFirst:async()=>({max_discount_percentage:20,is_admin:0})},
  productControls:{findMany:async()=>[]},
  dayCloseDetails:{findFirst:async()=>null},itemWiseDiscounts:noProductOffers,groupWiseDiscounts:noGroupDiscounts,
  purchaseWiseDiscounts:noPurchaseSchemes,...db,
  ...Object.fromEntries(['kotMast','kotBillMast','tableSessions'].map(name=>[name,{...noActivity,...(db as Record<string,object>)[name]}])),
});
class Store implements KotAdvancedStore{calls:AdvancedKotOperation[]=[];async execute(operation:AdvancedKotOperation){this.calls.push(operation);return{operation}}}

test('VIP pricing overrides both POS modes, uses fallback for missing VIP price, and applies discounts to VIP amounts', async () => {
  const line = { id: 1n, product_id: 10n, variant_id: 20n, table_session_id: null as bigint | null,
    customer_id: null as bigint | null, qty: 1, amount: 100, price: 100, gst_percentage: 5,
    gst_amount: 5, discount_amount: 0 };
  const fallback = { ...line, id: 2n, product_id: 11n, variant_id: 21n, amount: 60, price: 60, gst_amount: 3 };
  let saved: Array<{ price: unknown; discount_amount: unknown; gst_amount: unknown }> = [];
  const db = openDay({
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
    kotTempTran: { findMany: async () => [line, fallback], deleteMany: async () => ({ count: 2 }) },
    customers: { findFirst: async ({ where }: { where: { client_id: bigint; id: bigint; status: number; trash: number } }) => {
      assert.deepEqual([where.client_id, where.status, where.trash], [7n, 1, 0]);
      return where.id === 30n ? { customer_type: 2, discount: 15 }
        : where.id === 31n ? { customer_type: 1, discount: 0 } : null;
    } },
    billingSettings: { findFirst: async () => ({ exclusive_gst_billing: 1, happy_hours: 0 }) },
    products: { findMany: async () => [], updateMany: async () => ({ count: 1 }) },
    productVariants: { findMany: async () => [{ id: 20n, product_id: 10n, vip_price: 80 }, { id: 21n, product_id: 11n, vip_price: null }],
      updateMany: async () => ({ count: 1 }), aggregate: async () => ({ _sum: { variant_qty: 8 } }) },
    itemWiseDiscounts: { findMany: async () => [{
      product_id: 10n, variant_id: 20n, purchase_qty: 1, discount_percentage: 10, discount_value: 0,
    }] },
    productControls: { findMany: async () => [{ product_id: 10n }] },
    paymentModes: { findMany: async () => [{ id: 1n }] },
    kotBillMast: { findFirst: async () => null, create: async () => ({ id: 1n }) },
    kotBillTran: { createMany: async ({ data }: { data: typeof saved }) => { saved = data; } },
    kotBillPayments: { createMany: async () => ({}) },
    audits: { create: async () => ({}) },
  });
  const service = new KotAdvancedService(new PrismaKotAdvancedStore(db as unknown as PrismaClient), new Auth());
  const get = (customerId?: string) => service.execute('getKotTempBillItems', account, { customerId }) as
    Promise<Array<{ price: unknown; discount_amount: unknown; gst_amount: unknown; vipPriceApplied?: boolean }>>;
  assert.deepEqual((await get('31')).map(row => Number(row.price)), [100, 60]);
  const vip = await get('30');
  assert.deepEqual(vip.map(row => [Number(row.price), Number(row.discount_amount), Number(row.gst_amount)]), [[80, 8, 3.6], [60, 0, 3]]);
  assert.equal(vip[0]?.vipPriceApplied, true);
  assert.equal(vip[1]?.vipPriceApplied, undefined);
  assert.deepEqual((await get()).map(row => Number(row.price)), [100, 60]);
  await assert.rejects(get('99'), /Invalid customer/);
  assert.equal((vip[0] as {maxDiscountPercentage?: number}).maxDiscountPercentage, 20);
  // A saved draft can exceed the current cashier's permission.
  line.discount_amount = 25;
  await assert.rejects(service.execute('saveTakeawayBill', account, {
    billType: 2, totalAmount: 141.75, payment: [{ paymentModeId: 1, amount: 141.75 }],
  }), /maximum allowed user discount of 20%/);
  assert.equal(saved.length, 0);
  line.discount_amount = 0;
  await service.execute('saveTakeawayBill', account, {
    billType: 2, customerId: 30, applyCustomerDiscount: true, totalAmount: 134.4,
    payment: [{ paymentModeId: 1, amount: 134.4 }],
  });
  assert.deepEqual(saved.map(row => [Number(row.price), Number(row.discount_amount), Number(row.gst_amount)]), [[80, 12, 3.4], [60, 0, 3]]);
  line.table_session_id = 1n;
  line.customer_id = 30n;
  line.price = 120;
  line.amount = 120;
  fallback.table_session_id = 1n;
  fallback.customer_id = 30n;
  assert.equal(Number((await get())[0]?.price), 80);
  assert.equal(line.price, 120);
  Object.assign(line, { discount_amount: 24, discount_components: { itemAmount: 24, itemPercentage: 20, bill: null } });
  const [manuallyDiscounted] = await get();
  assert.equal(Number(manuallyDiscounted?.discount_amount), 16);
  assert.equal(Number(manuallyDiscounted?.gst_amount), 3.2);
});

test('POS checkout saves the applied purchase tier rate and rejects a stale tier price', async () => {
  const lines = [{
    id: 1n, product_id: 10n, variant_id: 20n, table_session_id: null, qty: 2, price: 290,
    amount: 580, gst_percentage: 5, gst_amount: 29, discount_amount: 0,
  }];
  let active = true;
  let savedLines: Array<{ price: unknown; qty: unknown; gst_amount: unknown }> = [];
  const db = openDay({
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
    kotTempTran: { findMany: async () => lines, deleteMany: async () => ({ count: 1 }) },
    billingSettings: { findFirst: async () => ({ exclusive_gst_billing: 1, happy_hours: 0 }) },
    purchaseWiseDiscounts: { findMany: async () => active ? [{ id: 1n, product_id: 10n, variant_id: 20n }] : [] },
    childPurchaseWiseDiscounts: { findMany: async () => [{ purchase_wise_discount_id: 1n, purchase_qty: 2, sale_price: 250 }] },
    products: { findMany: async () => [], updateMany: async () => ({ count: 1 }) },
    customers: { findFirst: async () => ({ customer_type: 2, discount: 10 }) },
    productControls: { findMany: async () => [{ id: 1n, product_id: 10n }] },
    productVariants: { findMany: async () => [{ id: 20n, product_id: 10n, vip_price: 220 }], updateMany: async () => ({ count: 1 }), aggregate: async () => ({ _sum: { variant_qty: 8 } }) },
    paymentModes: { findMany: async () => [{ id: 1n }] },
    kotBillMast: { findFirst: async () => null, create: async ({ data }: { data: Record<string, unknown> }) => {
      assert.equal(data.table_id, null);
      assert.equal(data.table_session_id, null);
      return { id: 1n };
    } },
    kotBillTran: { createMany: async ({ data }: { data: typeof savedLines }) => { savedLines = data; } },
    kotBillPayments: { createMany: async () => ({}) },
    audits: { create: async () => ({}) },
  });
  const service = new KotAdvancedService(new PrismaKotAdvancedStore(db as unknown as PrismaClient), new Auth());
  const cart = await service.execute('getKotTempBillItems', account) as Array<{ price: unknown; purchaseScheme?: { savings: number } }>;
  assert.equal(Number(cart[0]?.price), 250);
  assert.equal(cart[0]?.purchaseScheme?.savings, 80);
  const save = () => service.execute('saveTakeawayBill', account, {
    billType: 2, totalAmount: 525, payment: [{ paymentModeId: 1, amount: 525 }],
  });
  await save();
  assert.deepEqual(savedLines.map(row => [Number(row.price), Number(row.qty), Number(row.gst_amount)]), [[250, 2, 25]]);
  assert.equal(lines[0]?.price, 290);
  // Even a lower VIP rate must not replace the configured sale-price scheme.
  const vipCart = () => service.execute('getKotTempBillItems', account, { customerId: '30' }) as
    Promise<Array<{ price: unknown; purchaseScheme?: { savings: number }; vipPriceApplied?: boolean }>>;
  const [tier] = await vipCart();
  assert.equal(Number(tier?.price), 250);
  assert.equal(tier?.purchaseScheme?.savings, 80);
  assert.equal(tier?.vipPriceApplied, undefined);
  const quote = await service.execute('getKotCustomerDiscount', account, { customerId: 30 }) as { amount: number };
  assert.equal(quote.amount, 50);
  await service.execute('saveTakeawayBill', account, {
    billType: 2, customerId: 30, applyCustomerDiscount: true, totalAmount: 472.5,
    payment: [{ paymentModeId: 1, amount: 472.5 }],
  });
  assert.equal(Number(savedLines[0]?.price), 250);
  assert.equal(Number(savedLines[0]?.gst_amount), 22.5);
  Object.assign(lines[0]!, { qty: 1, amount: 290, gst_amount: 14.5 });
  assert.equal(Number((await vipCart())[0]?.price), 220);
  Object.assign(lines[0]!, { qty: 2, amount: 580, gst_amount: 29 });
  active = false;
  assert.equal(Number((await vipCart())[0]?.price), 220);
  await assert.rejects(save(), /Bill totals changed/);
});

test('buy one get one of the same variant previews, saves at zero price and deducts both units', async () => {
  const paid = {
    id: 1n, product_id: 10n, variant_id: 20n, table_session_id: null, qty: 1,
    amount: 100, price: 100, gst_percentage: 0, gst_amount: 0, discount_amount: 0,
  };
  const gift = { productId: 10, variantId: 20, freeQty: 1 };
  let purchaseQty = 1;
  let active = true;
  let happyHours = 0;
  let billed: Array<{ price: number; qty: number; variant_id: bigint }> = [];
  let decrements: number[] = [];
  const db = openDay({
    $transaction: async (run: (db: unknown) => Promise<unknown>) => run(db),
    kotTempTran: { findMany: async () => [paid], deleteMany: async () => ({ count: 1 }) },
    billingSettings: { findFirst: async () => ({ exclusive_gst_billing: 0, happy_hours: happyHours }) },
    happyHours: { findMany: async () => [{ id: 1n, discount_percentage: 15 }] },
    groupWiseHappyHours: { findMany: async () => [] },
    childHappyHours: { findMany: async () => [] },
    itemWiseDiscounts: { findMany: async () => active ? [{
      product_id: 10n, variant_id: 20n, purchase_qty: purchaseQty, discount_percentage: 0, discount_value: 0,
      free_product_id: 10n, free_variant_id: 20n, free_qty: 1,
    }] : [] },
    products: {
      findMany: async () => [{ id: 10n, product_full_name: 'Coffee' }],
      updateMany: async () => ({ count: 1 }),
    },
    productVariants: {
      findMany: async () => [{ id: 20n, product_id: 10n, pack_size: 'Regular' }],
      updateMany: async ({ data }: { data: { variant_qty: { decrement: number } } }) => {
        decrements.push(data.variant_qty.decrement);
        return { count: 1 };
      },
      aggregate: async () => ({ _sum: { variant_qty: 8 } }),
    },
    paymentModes: { findMany: async () => [{ id: 1n }] },
    kotBillMast: { findFirst: async () => null, create: async () => ({ id: 1n }) },
    kotBillTran: { createMany: async ({ data }: { data: typeof billed }) => { billed = data; } },
    kotBillPayments: { createMany: async () => ({}) },
    audits: { create: async () => ({}) },
  });
  const service = new KotAdvancedService(new PrismaKotAdvancedStore(db as unknown as PrismaClient), new Auth());
  const get = () => service.execute('getKotTempBillItems', account) as
    Promise<Array<{ productOfferGift?: unknown; happyHourSavings?: number }>>;
  assert.deepEqual((await get())[0]?.productOfferGift, { ...gift, name: 'Coffee', portion: 'Regular' });
  paid.qty = 3;
  assert.deepEqual((await get())[0]?.productOfferGift, { ...gift, freeQty: 3, name: 'Coffee', portion: 'Regular' });
  paid.qty = 1;
  const save = (productOfferGifts: typeof gift[]) => service.execute('saveTakeawayBill', account, {
    billType: 2, productOfferGifts, totalAmount: 100, payment: [{ paymentModeId: 1, amount: 100 }],
  });
  await assert.rejects(save([]), /free product offer changed/);
  await save([gift]);
  assert.deepEqual(billed.map(row => [row.variant_id, row.qty, row.price]), [[20n, 1, 100], [20n, 1, 0]]);
  assert.deepEqual(decrements, [1, 1]);
  purchaseQty = 2;
  assert.equal((await get())[0]?.productOfferGift, undefined);
  Object.assign(paid, { qty: 2, amount: 200 });
  assert.deepEqual((await get())[0]?.productOfferGift, { ...gift, name: 'Coffee', portion: 'Regular' });
  decrements = [];
  await service.execute('saveTakeawayBill', account, {
    billType: 2, totalAmount: 200, payment: [{ paymentModeId: 1, amount: 200 }],
  });
  assert.deepEqual(billed.map(row => [row.qty, row.price]), [[2, 100], [1, 0]]);
  assert.deepEqual(decrements, [2, 1]);
  Object.assign(paid, { qty: 1, amount: 100 });
  purchaseQty = 1;
  happyHours = 1;
  assert.equal((await get())[0]?.happyHourSavings, 15);
  assert.deepEqual((await get())[0]?.productOfferGift, { ...gift, name: 'Coffee', portion: 'Regular' });
  active = false;
  decrements = [];
  assert.equal((await get())[0]?.productOfferGift, undefined);
  await assert.rejects(save([gift]), /free product offer changed/);
  assert.deepEqual(decrements, []);
});

test('POS customer discount quotes and saves eligible lines at the stored rate', async () => {
  const line = {
    table_session_id: null, amount: 100, price: 100, qty: 1,
    gst_percentage: 5, gst_amount: 5, discount_amount: 0, discount_percentage: 0,
  };
  const rows = [
    { ...line, id: 1n, product_id: 10n, variant_id: 20n },
    { ...line, id: 2n, product_id: 11n, variant_id: 21n },
  ];
  let rate = 5;
  let happyHours = 0;
  let happyHourActive = true;
  let productOffer = 0;
  let groupDiscount = 0;
  let flatOffer = 0;
  let savedDiscount = 0;
  let billed: Array<{ discount_amount: unknown; gst_amount: unknown }> = [];
  const database = openDay({
    $transaction: async (run: (db: unknown) => Promise<unknown>) => run(database),
    kotTempTran: {
      findMany: async () => rows,
      deleteMany: async () => ({ count: 2 }),
      update: async ({ where, data }: { where: { id: bigint }; data: Record<string, unknown> }) =>
        Object.assign(rows.find(row => row.id === where.id)!, data),
    },
    customers: { findFirst: async ({ where }: { where: unknown }) => {
      assert.deepEqual(where, { id: 30n, client_id: 7n, status: 1, trash: 0 });
      return { discount: rate };
    } },
    productControls: { findMany: async () => [{ product_id: 10n }] },
    clientUsers: { findFirst: async () => ({ max_discount_percentage: 20, is_admin: 0 }) },
    billingSettings: { findFirst: async () => ({ exclusive_gst_billing: 1, happy_hours: happyHours }) },
    happyHours: { findMany: async () => happyHourActive ? [{ id: 1n, discount_percentage: 8 }] : [] },
    groupWiseDiscounts: { findMany: async () => groupDiscount > 0 ? [{ group_type: 1, group_id: 9n, discount: groupDiscount }] : [] },
    itemWiseDiscounts: { findMany: async () => productOffer > 0 || flatOffer > 0 ? [{
      product_id: 10n, variant_id: 20n, purchase_qty: 1, discount_percentage: productOffer, discount_value: flatOffer,
    }] : [] },
    groupWiseHappyHours: { findMany: async () => [] },
    childHappyHours: { findMany: async () => [{ happy_hour_id: 1n, product_id: 11n, variant_id: 21n }] },
    paymentModes: { findMany: async () => [{ id: 1n }] },
    kotBillMast: { findFirst: async () => null, create: async ({ data }: { data: { discount: number } }) => {
      savedDiscount = data.discount;
      return { id: 1n };
    } },
    kotBillTran: { createMany: async ({ data }: { data: typeof billed }) => { billed = data; } },
    kotBillPayments: { createMany: async () => ({}) },
    productVariants: { findMany: async () => [{ id: 20n, product_id: 10n }], updateMany: async () => ({ count: 1 }), aggregate: async () => ({ _sum: { variant_qty: 9 } }) },
    products: { findMany: async () => [{ id: 10n, category_id: 9n }], updateMany: async () => ({ count: 1 }) },
    audits: { create: async () => ({}) },
  });
  const service = new KotAdvancedService(new PrismaKotAdvancedStore(database as unknown as PrismaClient), new Auth());
  const quote = () => service.execute('getKotCustomerDiscount', account, { customerId: 30 });
  assert.deepEqual(await quote(), {
    percentage: 5, amount: 5, customerAmount: 5, lines: [{ id: '1', discount: 5, tax: 4.75 }, { id: '2', discount: 0, tax: 5 }],
  });
  const save = (totalAmount: number, applyCustomerDiscount?: true) => service.execute('saveTakeawayBill', account, {
    billType: 2, customerId: 30, applyCustomerDiscount, totalAmount, payment: [{ paymentModeId: 1, amount: totalAmount }],
  });
  await save(204.75, true);
  assert.equal(savedDiscount, 5);
  assert.deepEqual(billed.map(row => [Number(row.discount_amount), Number(row.gst_amount)]), [[5, 4.75], [0, 5]]);
  assert.equal(rows[0]!.discount_amount, 0);

  const itemDiscount = (discountPercentage: number) => service.execute('applyKotItemDiscount', account, {
    lineId: 1, tableSessionId: null, discountPercentage,
  });
  await itemDiscount(4);
  assert.deepEqual(await quote(), {
    percentage: 5, amount: 1, customerAmount: 1, lines: [{ id: '1', discount: 5, tax: 4.75 }, { id: '2', discount: 0, tax: 5 }],
  });
  await save(204.75, true);
  assert.equal(savedDiscount, 5);
  await itemDiscount(6);
  assert.deepEqual(await quote(), {
    percentage: 5, amount: 0, customerAmount: 0, lines: [{ id: '1', discount: 6, tax: 4.7 }, { id: '2', discount: 0, tax: 5 }],
  });
  await save(203.7, true);
  assert.equal(savedDiscount, 6);
  await itemDiscount(0);

  rate = 10;
  await assert.rejects(save(204.75, true), /Bill totals changed/);
  await save(210);
  assert.equal(savedDiscount, 0);

  Object.assign(rows[0]!, { discount_amount: 12, gst_amount: 4.4, discount_components: { itemAmount: 12 } });
  assert.deepEqual(await quote(), {
    percentage: 10, amount: 0, customerAmount: 0, lines: [{ id: '1', discount: 12, tax: 4.4 }, { id: '2', discount: 0, tax: 5 }],
  });
  Object.assign(rows[0]!, { discount_amount: 2, gst_amount: 4.9, discount_components: { itemAmount: 0, bill: { amount: 2 } } });
  assert.deepEqual(await quote(), {
    percentage: 10, amount: 8, customerAmount: 10, lines: [{ id: '1', discount: 10, tax: 4.5 }, { id: '2', discount: 0, tax: 5 }],
  });
  await save(199.5, true);
  assert.equal(savedDiscount, 10);
  productOffer = 9;
  assert.deepEqual(await quote(), {
    percentage: 10, amount: 1, customerAmount: 1, productOfferAmount: 9,
    lines: [{ id: '1', discount: 10, tax: 4.5 }, { id: '2', discount: 0, tax: 5 }],
  });
  await save(200.55);
  assert.equal(savedDiscount, 9);
  await save(199.5, true);
  assert.equal(savedDiscount, 10);
  productOffer = 0;
  groupDiscount = 12;
  assert.deepEqual(await quote(), {
    percentage: 10, amount: 0, customerAmount: 0, groupDiscountAmount: 12,
    lines: [{ id: '1', discount: 12, tax: 4.4 }, { id: '2', discount: 0, tax: 5 }],
  });
  await save(197.4, true);
  assert.equal(savedDiscount, 12);
  rate = 15;
  assert.deepEqual(await quote(), {
    percentage: 15, amount: 3, customerAmount: 3, groupDiscountAmount: 12,
    lines: [{ id: '1', discount: 15, tax: 4.25 }, { id: '2', discount: 0, tax: 5 }],
  });
  await save(194.25, true);
  assert.equal(savedDiscount, 15);
  groupDiscount = 0;
  rate = 10;
  Object.assign(rows[0]!, { discount_amount: 15, gst_amount: 4.25, discount_components: { itemAmount: 0, bill: { percentage: 15 } } });
  assert.deepEqual(await quote(), {
    percentage: 10, amount: 0, customerAmount: 0, lines: [{ id: '1', discount: 15, tax: 4.25 }, { id: '2', discount: 0, tax: 5 }],
  });
  await save(194.25, true);
  assert.equal(savedDiscount, 15);

  happyHours = 1;
  Object.assign(rows[0]!, { discount_amount: 0, gst_amount: 5, discount_components: null });
  const cart = await service.execute('getKotTempBillItems', account) as
    { discount_amount: unknown; happyHourSavings?: number }[];
  assert.deepEqual(cart.map(row => [Number(row.discount_amount), row.happyHourSavings]), [[8, 8], [0, undefined]]);
  assert.deepEqual(await quote(), {
    percentage: 10, amount: 2, customerAmount: 2, happyHourAmount: 8,
    lines: [{ id: '1', discount: 10, tax: 4.5 }, { id: '2', discount: 0, tax: 5 }],
  });
  await save(201.6);
  assert.equal(savedDiscount, 8);
  await save(199.5, true);
  assert.equal(savedDiscount, 10);
  happyHourActive = false;
  await assert.rejects(save(201.6), /Bill totals changed/);
  await save(210);
  assert.equal(savedDiscount, 0);
  flatOffer = 25;
  await save(183.75);
  assert.equal(savedDiscount, 25);
  assert.deepEqual(billed.map(row => [Number(row.discount_amount), Number(row.gst_amount)]), [[25, 3.75], [0, 5]]);
});

test('complimentary eligibility follows the current cart, and only free items require a PIN', async () => {
  const base = { status: 1, max_bill_value: null, reason: 'celebration' };
  const rules = [
    { ...base, id: 1n, name: 'Birthday', rule_type: 'bill' },
    { ...base, id: 2n, name: 'Service recovery', rule_type: 'item', product_id: 10n, max_quantity: 1 },
    { ...base, id: 3n, name: 'Other product', rule_type: 'item', product_id: 11n, max_quantity: 1 },
    { ...base, id: 4n, name: 'Maximum 100', rule_type: 'bill', max_bill_value: 100 },
  ];
  const pinHash = await hash('0042', 4);
  const database = {
    kotTempTran: { findMany: async () => [
      { product_id: 10n, variant_id: 20n, amount: 180, qty: 2, discount_amount: 0, gst_amount: 9 },
    ] },
    billingSettings: { findFirst: async () => ({ exclusive_gst_billing: 1 }) },
    complimentaryRules: { findMany: async ({ where }: { where: { client_id: bigint; status: number; order_type: { in: string[] } } }) => {
      assert.equal(where.client_id, 7n);
      assert.equal(where.status, 1);
      assert.deepEqual(where.order_type.in, ['all', 'takeaway']);
      return rules;
    } },
    products: { findMany: async () => [{ id: 10n, category_id: 5n }] },
    productControls: { findMany: async () => [] },
    platformSettings: { findUnique: async () => ({ setting_value: pinHash }) },
  };
const service = new KotAdvancedService(
  new PrismaKotAdvancedStore(openDay(database) as unknown as PrismaClient),
  new Auth()
);
  const get = (complimentary?: unknown) => service.execute('getKotComplimentary', account, { billType: 2, complimentary });
  const offers = await get() as { id: number; requiresPin: boolean }[];
  assert.deepEqual(offers.map(({ id, requiresPin }) => [id, requiresPin]), [[1, false], [2, true]]);
  assert.equal((await get({ ruleId: 1 }) as { amount: number }).amount, 189);
  await assert.rejects(get({ ruleId: 2, variantId: 20, quantity: 1, pin: '0024' }), /Invalid complimentary PIN/);
  await assert.rejects(get({ ruleId: 2, variantId: 20, quantity: 2, pin: '0042' }), /Invalid complimentary item or quantity/);
  assert.equal((await get({ ruleId: 2, variantId: 20, quantity: 1, pin: '0042' }) as { amount: number }).amount, 94.5);
});

test('POS Bill Buster revalidates the qualifying subtotal and saves discounts or a free item', async () => {
  let billed: Array<Record<string, unknown>> = [];
  const rows = [{
    id: 1n, product_id: 10n, variant_id: 20n, table_session_id: null,
    amount: 200, price: 200, qty: 1, discount_amount: 0, gst_amount: 10, gst_percentage: 5,
  }];
  const schemes = [
    { id: 1n, scheme_name: '10% off', bill_amount: 100, discount_percentage: 10 },
    { id: 2n, scheme_name: 'Free soda', bill_amount: 200, discount_percentage: 0 },
    { id: 3n, scheme_name: 'Item discount', bill_amount: 200, discount_percentage: 0 },
  ];
  const pinHash = await hash('0042', 4);
  const database = {
    dayCloseDetails: { findFirst: async () => null },
    coupons: { findFirst: async () => ({ id: 7n, coupon_code: 'SAVE', min_amount: 100, discount_value: 20 }) },
    complimentaryRules: { findMany: async () => [
      { id: 1n, name: 'Birthday', rule_type: 'bill', max_bill_value: 190 },
      { id: 2n, name: 'Burger', rule_type: 'item', product_id: 10n, max_quantity: 1 },
      { id: 3n, name: 'Soda', rule_type: 'item', product_id: 11n, max_quantity: 1 },
    ] },
    platformSettings: { findUnique: async () => ({ setting_value: pinHash }) },
    $transaction: async (run: (db: unknown) => Promise<unknown>) => run(database),
    itemWiseDiscounts: noProductOffers,
    groupWiseDiscounts: noGroupDiscounts,
    purchaseWiseDiscounts: noPurchaseSchemes,
    kotTempTran: { findMany: async () => rows, deleteMany: async () => ({ count: 1 }) },
    billingSettings: { findFirst: async () => ({ exclusive_gst_billing: 1 }) },
    customers: { findFirst: async () => ({ discount: 5 }) },
    paymentModes: { findMany: async ({ where }: { where: { id: { in: bigint[] } } }) => where.id.in.map(id => ({ id })) },
    billBusters: { findMany: async ({ where }: { where: { client_id: bigint; status: number; bill_amount: { lte: number } } }) => {
      assert.equal(where.client_id, 7n);
      assert.equal(where.status, 1);
      return schemes.filter(scheme => scheme.bill_amount <= where.bill_amount.lte);
    } },
    childBillBusters: { findMany: async () => [
      { id: 4n, bill_buster_id: 2n, product_id: 11n, variant_id: 21n, free_qty: 1, discount_percentage: 0 },
      { id: 5n, bill_buster_id: 3n, product_id: 10n, variant_id: 20n, free_qty: 0, discount_percentage: 25 },
    ] },
    products: {
      findMany: async () => [{ id: 10n, product_full_name: 'Burger' }, { id: 11n, product_full_name: 'Soda' }],
      updateMany: async () => ({ count: 1 }),
    },
    productControls: { findMany: async ({ where }: { where: { is_combo?: number } }) => where.is_combo ? [] : [{ product_id: 10n }] },
    productVariants: {
      findMany: async () => [{ id: 20n, product_id: 10n, pack_size: 'Regular' }, { id: 21n, product_id: 11n, pack_size: '250 ml' }],
      updateMany: async () => ({ count: 1 }),
      aggregate: async () => ({ _sum: { variant_qty: 9 } }),
    },
    kotBillMast: { findFirst: async () => null, create: async () => ({ id: 1n }) },
    kotBillTran: { createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => { billed = data; } },
    kotBillPayments: { createMany: async () => ({}) },
    audits: { create: async () => ({}) },
  };
const service = new KotAdvancedService(
  new PrismaKotAdvancedStore(openDay(database) as unknown as PrismaClient),
  new Auth()
);
  const get = (schemeId: number, rewardIds: number[]) => service.execute('getKotBillBusters', account, { billBuster: { schemeId, rewardIds } }) as Promise<{ amount: number }>;
  assert.equal((await get(3, [5])).amount, 52.5);
  const save = (schemeId: number, rewardIds: number[], totalAmount: number) => service.execute('saveTakeawayBill', account, {
    billType: 2, totalAmount, payment: [{ paymentModeId: 1, amount: totalAmount }], billBuster: { schemeId, rewardIds },
    customerId: 30, applyCustomerDiscount: true,
  });
  await save(1, [], 189);
  assert.equal(billed[0]?.discount_amount, 20);
  assert.equal(billed[0]?.gst_amount, 9);
  await save(2, [4], 210);
  assert.equal(billed[1]?.variant_id, 21n);
  assert.equal(billed[1]?.price, 0);
  const coupon = { couponCode: 'SAVE' };
  const buster = { billBuster: { schemeId: 1, rewardIds: [] } };
  const preview = (options: object) => service.execute('getKotComplimentary', account, {
    billType: 2, ...options,
  }) as Promise<{ amount: number }>;
  for (const offer of [coupon, buster]) {
    const full = { ...offer, complimentary: { ruleId: 1 } };
    assert.equal((await preview(full)).amount, 189);
    const item = { ...offer, complimentary: { ruleId: 2, variantId: 20, quantity: 1, pin: '0042' } };
    assert.equal((await preview(item)).amount, 189);
    await assert.rejects(preview({ ...item, complimentary: { ...item.complimentary, pin: '9999' } }), /Invalid complimentary PIN/);
    for (const selection of [full, item]) {
      const saved = await service.execute('saveTakeawayBill', account, {
        billType: 2, ...selection, totalAmount: 0, payment: [],
      }) as { total: number };
      assert.equal(saved.total, 0);
      assert.equal(billed[0]?.discount_amount, 20);
      assert.equal(billed[0]?.gst_amount, 9);
    }
  }
  await assert.rejects(preview({ ...coupon, ...buster }), /cannot be combined/);
  rows[0]!.qty = 2;
  rows[0]!.price = 100;
  for (const offer of [coupon, buster]) {
    const selection = { ...offer, complimentary: { ruleId: 2, variantId: 20, quantity: 1, pin: '0042' } };
    assert.equal((await preview(selection)).amount, 94.5);
    const paid = await service.execute('saveTakeawayBill', account, {
      billType: 2, ...selection, totalAmount: 94.5, payment: [{ paymentModeId: 1, amount: 94.5 }],
    }) as { total: number };
    assert.equal(paid.total, 94.5);
  }
  rows[0]!.qty = 1;
  rows[0]!.price = 200;
  await service.execute('saveTakeawayBill', account, {
    billType: 2, totalAmount: 210, payment: [{ paymentModeId: 1, amount: 210 }],
    billBuster: { schemeId: 2, rewardIds: [4] },
    complimentary: { ruleId: 3, variantId: 21, quantity: 1, pin: '0042' },
  });
  assert.deepEqual(billed.map(line => line.price), [200, 0, 0]);
  rows[0]!.amount = 199;
  await assert.rejects(save(2, [4], 210), /no longer applicable/);
});

test('a PIN-approved complimentary product can be billed from an empty cart at zero', async () => {
  let billed: Array<Record<string, unknown>> = [];
  let stockUpdates = 0;
  const pinHash = await hash('0042', 4);
  const database = {
    dayCloseDetails: { findFirst: async () => null },
    $transaction: async (run: (db: unknown) => Promise<unknown>) => run(database),
    kotTempTran: { findMany: async () => [], deleteMany: async () => ({ count: 0 }) },
    billingSettings: { findFirst: async () => ({ exclusive_gst_billing: 0 }) },
    paymentModes: { findMany: async () => [] },
    complimentaryRules: { findMany: async () => [{
      id: 1n, name: 'Birthday', reason: 'celebration', rule_type: 'item', product_id: 10n, max_quantity: 1,
    }] },
    products: {
      findMany: async () => [{ id: 10n, category_id: 5n, product_full_name: 'Coco cola' }],
      updateMany: async () => ({ count: 1 }),
    },
    productControls: { findMany: async () => [] },
    productVariants: {
      findMany: async () => [{ id: 20n, product_id: 10n, pack_size: '250 ml' }],
      updateMany: async () => { stockUpdates++; return { count: 1 }; },
      aggregate: async () => ({ _sum: { variant_qty: 9 } }),
    },
    platformSettings: { findUnique: async () => ({ setting_value: pinHash }) },
    kotBillMast: { findFirst: async () => null, create: async () => ({ id: 1n }) },
    kotBillTran: { createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => { billed = data; } },
    audits: { create: async () => ({}) },
  };
  const service = new KotAdvancedService(new PrismaKotAdvancedStore(openDay(database) as unknown as PrismaClient), new Auth());
  const preview = await service.execute('getKotComplimentary', account, { billType: 2 }) as Array<{ items: Array<{ variantId: number }> }>;
  assert.equal(preview[0]?.items[0]?.variantId, 20);
  const complimentary = { ruleId: 1, variantId: 20, quantity: 1 };
  await assert.rejects(service.execute('getKotComplimentary', account, { billType: 2, complimentary }), /Invalid complimentary PIN/);
  const approved = await service.execute('getKotComplimentary', account, { billType: 2, complimentary: { ...complimentary, pin: '0042' } }) as { addedItem: { name: string }; amount: number };
  assert.equal(approved.addedItem.name, 'Coco cola');
  assert.equal(approved.amount, 0);
  await service.execute('saveTakeawayBill', account, { billType: 2, totalAmount: 0, payment: [], complimentary: { ...complimentary, pin: '0042' } });
  assert.equal(billed[0]?.product_id, 10n);
  assert.equal(billed[0]?.price, 0);
  assert.equal(stockUpdates, 1);
});

test('table checkout rejects a different session and catches a KOT added after loading the draft', async () => {
  const draft = { table_session_id: 1n, product_id: 10n, variant_id: 20n, qty: 1, price: 100 };
  const database = {
    $queryRaw: async () => [{ id: account.client.id }],
    $transaction: async (run: (db: unknown) => Promise<unknown>) => run(database),
    kotTempTran: { findMany: async () => [draft] },
    tableSessions: { findFirst: async ({ where }: { where: { id: bigint } }) => ({ id: where.id }) },
    kotMast: { findMany: async () => [{ id: 1n }, { id: 2n }] },
    kotTran: { findMany: async () => [draft, { ...draft, variant_id: 21n }] },
  };
  const service = new KotAdvancedService(new PrismaKotAdvancedStore(openDay(database) as unknown as PrismaClient), new Auth());
  const payment = [{ paymentModeId: 1, amount: 100 }];
  await assert.rejects(service.execute('saveTableBill', account, { tableSessionId: 2, totalAmount: 100, payment }), /different table session/);
  await assert.rejects(service.execute('saveTableBill', account, { tableSessionId: 1, totalAmount: 100, payment }), /Bill items changed/);
  await assert.rejects(service.execute('saveTakeawayBill', account, { billType: 2, totalAmount: 100, payment }), /belong to a table session/);
});

test('takeaway quantity removal only deletes the signed-in user’s direct item', async () => {
  let removed: Record<string, unknown> | undefined;
  const database = { kotTempTran: { deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
    removed = where;
    return { count: 1 };
  } } };
  const service = new KotAdvancedService(new PrismaKotAdvancedStore(openDay(database) as unknown as PrismaClient), new Auth());
  const input = { productId: 1, variantId: 2, billType: 2, qty: 0 };
  await assert.rejects(service.execute('addDirectBillItem', account, input), /Invalid KOT request/);
  assert.deepEqual(await service.execute('addDirectBillItem', account, { ...input, replaceQuantity: true }), { deleted: 1 });
  assert.deepEqual(removed, { combo_snapshot: { equals: Prisma.DbNull }, client_id: 7n, user_id: 3n, table_session_id: null, product_id: 1n, variant_id: 2n });
});

test('table checkout closes only fully paid single or multiple KOTs, including split tender', async () => {
  const lines = [100, 75].map((price, index) => ({
    table_session_id: 1n, product_id: BigInt(10 + index), variant_id: BigInt(20 + index),
    qty: 1, price, amount: price, discount_amount: 0, gst_amount: price * 0.05, gst_percentage: 5,
  }));
  let sessionOpen = true;
  let failPayment = false;
  let billSaves = 0;
  let happyHours = 0;
  let header: Record<string, unknown> | undefined;
  let savedLines: Record<string, unknown>[] = [];
  let savedPayments: Record<string, unknown>[] = [];
  const closures: Record<string, unknown>[] = [];
  const database = {
    dayCloseDetails: { findFirst: async () => null },
    $queryRaw: async () => [{ id: account.client.id }],
    $transaction: async (run: (db: unknown) => Promise<unknown>) => run(database),
    itemWiseDiscounts: noProductOffers,
    groupWiseDiscounts: noGroupDiscounts,
    purchaseWiseDiscounts: noPurchaseSchemes,
    kotTempTran: { findMany: async () => lines, deleteMany: async () => ({ count: 2 }) },
    tableSessions: {
      findFirst: async () => sessionOpen ? { id: 1n, table_id: 5n, customer_id: 12n, waiter_id: 10n } : null,
      update: async ({ data }: { data: Record<string, unknown> }) => { closures.push(data); },
    },
    customers: { findFirst: async ({ where }: { where: Record<string, unknown> }) => {
      assert.deepEqual(where, { id: 12n, client_id: account.client.id, status: 1, trash: 0 });
      return { id: 12n, customer_name: 'Asha' };
    } },
    tables: { update: async () => { assert.fail('Checkout should not change the table master.'); } },
    kotMast: {
      findMany: async () => lines.map((_, i) => ({ id: BigInt(i + 1) })),
      updateMany: async ({ where }: { where: Record<string, unknown> }) => {
        assert.deepEqual(where, { client_id: account.client.id, table_session_id: 1n, kot_status: { not: 5 } });
        return { count: lines.length };
      },
    },
    kotTran: { findMany: async () => lines },
    paymentModes: { findMany: async ({ where }: { where: { id: { in: bigint[] } } }) => where.id.in.map(id => ({ id })) },
    billingSettings: { findFirst: async () => ({ exclusive_gst_billing: 1, happy_hours: happyHours }) },
    happyHours: { findMany: async () => [{ id: 1n, discount_percentage: 10 }] },
    groupWiseHappyHours: { findMany: async () => [] },
    childHappyHours: { findMany: async () => [{ happy_hour_id: 1n, product_id: 11n, variant_id: 21n }] },
    kotBillMast: {
      findFirst: async () => ({ bill_no: '8' }),
      create: async ({ data }: { data: Record<string, unknown> }) => { billSaves++; header = data; return { id: 9n }; },
    },
    kotBillTran: { createMany: async ({ data }: { data: Record<string, unknown>[] }) => { savedLines = data; } },
    kotBillPayments: { createMany: async ({ data }: { data: Record<string, unknown>[] }) => {
      if (failPayment) throw new Error('Payment write failed');
      savedPayments = data;
    } },
    productVariants: { updateMany: async () => ({ count: 1 }), aggregate: async () => ({ _sum: { variant_qty: 9 } }) },
    products: {
      updateMany: async () => ({ count: 1 }),
      findMany: async () => lines.map(row => ({ id: row.product_id, category_id: 5n })),
    },
    complimentaryRules: { findMany: async () => [{
      id: 1n, name: 'Birthday', reason: 'celebration', rule_type: 'bill', max_bill_value: null,
    }] },
    audits: { create: async () => ({}) },
  };
  const service = new KotAdvancedService(new PrismaKotAdvancedStore(openDay(database) as unknown as PrismaClient), new Auth());
  await assert.rejects(service.execute('saveTableBill', account, {
    tableSessionId: 1, totalAmount: 183.75, payment: [{ paymentModeId: 1, amount: 183.74 }],
  }), /Payment total/);
  for (const payment of [[], [{ paymentModeId: 1, amount: 90 }]]) {
    await assert.rejects(service.execute('saveTableBill', account, {
      tableSessionId: 1, totalAmount: 183.75, payment,
    }), /Payment/);
  }
  assert.equal(billSaves, 0);
  failPayment = true;
  await assert.rejects(service.execute('saveTableBill', account, {
    tableSessionId: 1, totalAmount: 183.75, payment: [{ paymentModeId: 1, amount: 183.75 }],
  }), /Payment write failed/);
  assert.equal(closures.length, 0);
  failPayment = false;
  const result = await service.execute('saveTableBill', account, {
    tableSessionId: 1, totalAmount: 183.75, payment: [{ paymentModeId: 1, amount: 100 }, { paymentModeId: 2, amount: 83.75 }],
  });
  assert.equal(Object.hasOwn(result as object, 'printEvent'), false);
  assert.equal((result as { billNumber: string }).billNumber, '9');
  assert.deepEqual((result as { taxBreakup: unknown }).taxBreakup, [
    { taxPercentage: 5, taxableAmount: 175, gstAmount: 8.75 },
  ]);
  assert.equal(header?.table_session_id, 1n);
  assert.equal(header?.customer_id, 12n);
  assert.equal(header?.waiter_id, 10n);
  assert.deepEqual(savedLines.map(line => line.bill_no), ['9', '9']);
  assert.deepEqual(savedPayments.map(payment => payment.amount), [100, 83.75]);
  const [closedSession] = closures;
  assert.equal(closedSession?.session_status, 2);
  assert.ok(closedSession?.checkout_time instanceof Date);
  assert.equal(closedSession?.bill_no, '9');
  assert.ok(closedSession?.dining_policy);
  assert.equal(closedSession?.departed_at, undefined);
  assert.equal(closedSession?.cleaned_at, undefined);
  savedPayments = [];
  await assert.rejects(service.execute('saveTableBill', account, {
    tableSessionId: 1, totalAmount: 0, payment: [], complimentary: { ruleId: 9 },
  }), /no longer applicable/);
  const comped = await service.execute('saveTableBill', account, {
    tableSessionId: 1, totalAmount: 0, payment: [], complimentary: { ruleId: 1 },
  });
  assert.equal((comped as { total: number }).total, 0);
  assert.equal(header?.grand_total, 0);
  assert.equal(savedPayments.length, 0);
  happyHours = 1;
  await service.execute('saveTableBill', account, {
    tableSessionId: 1, totalAmount: 173.25, payment: [{ paymentModeId: 1, amount: 173.25 }],
  });
  assert.equal(header?.discount, 10);
  assert.deepEqual(savedLines.map(line => Number(line.discount_amount)), [10, 0]);
  sessionOpen = false;
  await assert.rejects(service.execute("saveTableBill", account, {
    tableSessionId: 1, totalAmount: 183.75, payment: [{ paymentModeId: 1, amount: 183.75 }],
  }), /Table session not found/);
  assert.equal(billSaves, 4); // Includes the attempt that failed during payment persistence.

  sessionOpen = true;
  happyHours = 0;
  lines.pop();
  await service.execute('saveTableBill', account, {
    tableSessionId: 1, totalAmount: 105, payment: [{ paymentModeId: 1, amount: 105 }],
  });
  assert.equal(savedLines.length, 1);
  assert.deepEqual(savedPayments.map(payment => payment.amount), [105]);
  assert.equal(closures.length, 4);
  assert.equal(closures.at(-1)?.session_status, 2);
});

test('bill discount allocates exact cents and recalculates GST on the discounted amount', async () => {
  const changes: Array<{ id: bigint; discount_amount: number; gst_amount: number }> = [];
  const rows = [1n, 2n, 3n].map(id => ({ id, product_id: id, amount: 10, gst_percentage: 5 }));
  rows.push({ id: 4n, product_id: 4n, amount: 10, gst_percentage: 5 });
  const persisted = new Map<bigint, Record<string, unknown>>();
  const database = {
    $transaction: async (run: (db: unknown) => Promise<unknown>) => run(database),
    kotTempTran: {
      findMany: async ({ where }: { where: { table_session_id?: bigint } }) => {
        if (where.table_session_id !== undefined) assert.equal(where.table_session_id, 9n);
        return rows.map(row => ({ ...row, ...persisted.get(row.id) }));
      },
      update: async ({ where, data }: { where: { id: bigint }; data: Omit<typeof changes[number], 'id'> }) => {
        changes.push({ id: where.id, ...data });
        persisted.set(where.id, data);
      },
    },
    productControls: { findMany: async () => [1n, 2n, 3n].map(product_id => ({ product_id })) },
    clientUsers: { findFirst: async () => ({ max_discount_percentage: 20, is_admin: 0 }) },
    billingSettings: { findFirst: async () => ({ exclusive_gst_billing: 1 }) },
  };
  const store = new PrismaKotAdvancedStore(openDay(database) as unknown as PrismaClient);
  for (const input of [{ discountAmount: 6.01 }, { discountPercentage: 20.01 }]) {
    await assert.rejects(store.execute('applyBillDiscount', account, input), /maximum allowed user discount of 20%/);
  }
  assert.equal(changes.length, 0);
  assert.deepEqual(await store.execute('applyBillDiscount', account, { discountAmount: 1 }), { discount: 1 });
  assert.deepEqual(changes.map(row => row.discount_amount), [0.33, 0.34, 0.33]);
  assert.equal(changes[1]?.gst_amount, 0.48);
  changes.length = 0;
  persisted.clear();
  const service = new KotAdvancedService(store, new Auth());
  await assert.rejects(service.execute('applyKotItemDiscount', account, { tableSessionId: 9, discountPercentage: 10 }), /Invalid KOT request/);
  assert.equal(changes.length, 0);
  for (const operation of ['applyBillDiscount', 'applyKotItemDiscount'] as const) {
    assert.deepEqual(await service.execute(operation, account, { lineId: 2, tableSessionId: 9, discountPercentage: 10 }), { discount: 1 });
    assert.deepEqual(changes.map(row => [row.id, row.discount_amount, row.gst_amount]), [[2n, 1, 0.45]]);
    changes.length = 0;
  }
  await assert.rejects(store.execute('applyBillDiscount', account, { lineId: 4, tableSessionId: 9, discountAmount: 1 }), /not applicable for this item/);
  await assert.rejects(store.execute('applyBillDiscount', account, { lineId: 2, tableSessionId: 9, discountAmount: 3 }), /maximum allowed user discount/);
  await service.execute('applyBillDiscount', account, { tableSessionId: 9, discountPercentage: 10 });
  assert.deepEqual(changes.map(row => [row.id, row.discount_amount, row.gst_amount]), [[1n, 1, 0.45], [2n, 1.9, 0.41], [3n, 1, 0.45]]);
  changes.length = 0;
  assert.deepEqual(await store.execute('applyBillDiscount', account, { lineId: 2, tableSessionId: 9, discountPercentage: 0 }), { discount: 0 });
  assert.equal(persisted.get(2n)?.discount_amount, 1);
  await service.execute('applyKotItemDiscount', account, { lineId: 2, tableSessionId: 9, discountPercentage: 10 });
  assert.equal(persisted.get(2n)?.discount_amount, 1.9);
  await service.execute('applyBillDiscount', account, { tableSessionId: 9, discountPercentage: 0 });
  assert.deepEqual([...persisted.values()].map(row => row.discount_amount), [1, 0, 0, 0]);
});

test('KDS item updates persist ticket status for table history', async () => {
  const items = [{ id: 2n, item_status: 1 }, { id: 3n, item_status: 1 }];
  let ticketStatus = 1;
  const database = {
    $queryRaw: async () => [{ id: account.client.id }],
    $transaction: async (run: (db: unknown) => Promise<unknown>) => run(database),
    products: {findMany: async () => []},
    productVariants: {findMany: async () => []},
    kotMast: {
      findFirst: async () => ({ id: 1n, client_id:7n, printing:JSON.stringify({
        kitchen:true,customerOrder:true,waiter:true,direct:'bill',copies:1,token:false,
      }) }),
      update: async ({ data }: { data: { kot_status: number } }) => { ticketStatus = data.kot_status; },
    },
    kotTran: {
      findFirst: async ({ where }: { where: { id: bigint } }) => items.find(item => item.id === where.id),
      findMany: async ({where}:any) => items.filter(item=>!where.id || where.id.in.includes(item.id))
        .map(item=>({...item,kot_id:1n,qty:1,product_id:5n,variant_id:8n,price:10})),
      update: async ({ where, data }: { where: { id: bigint }; data: { item_status: number } }) => {
        items.find(item => item.id === where.id)!.item_status = data.item_status;
      },
    },
  };
  const store = new PrismaKotAdvancedStore(openDay(database) as unknown as PrismaClient);
  const update = (operation: AdvancedKotOperation, kotTranId: number) => store.execute(operation, account, { kotId: 1, kotTranId });
  await update('updateKotItemPreparing', 2);
  await update('updateKotItemReady', 2);
  assert.equal(ticketStatus, 2);
  const cancellation = await update('cancelKotItem', 3) as any;
  assert.equal(cancellation.printEvent.kind,'cancel');
  assert.deepEqual(cancellation.printEvent.kot.items.map((item:any)=>item.kotTranId),[3]);
  assert.deepEqual(await update('cancelKotItem', 3), {status:5});
  assert.equal(ticketStatus, 3);
  await update('updateKotItemServed', 2);
  assert.equal(ticketStatus, 4);
  await update('updateKotItemServed', 2);
  await assert.rejects(update('updateKotItemReady', 2), /status changed/);
});

test('reprint defaults to the latest saved bill and looks up a previous bill by tenant, date and number', async () => {
  const archived = { client_id: 7n, user_id: 31n, waiter_id: 32n, bill_date: new Date('2026-12-02T11:00:00Z'), bill_no: '8', bill_mode: 1 };
  const current = { ...archived, bill_date: new Date('2026-12-03T11:00:00Z'), bill_no: '9' };
  const find = (bill: typeof current) => async ({ where }: { where: { client_id: bigint; bill_no?: string; bill_date?: { gte: Date; lt: Date } } }) => {
    assert.equal(where.client_id, 7n);
    assert.ok(where.bill_date);
    if (!where.bill_no) assert.equal((where as { bill_mode?: number }).bill_mode, 1);
    return (!where.bill_no || where.bill_no === bill.bill_no) && where.bill_date.gte <= bill.bill_date && where.bill_date.lt > bill.bill_date ? bill : null;
  };
  const empty = { findMany: async () => [] };
  const db = {
    clientUsers: { findFirst: async ({ where }: { where: { client_id: bigint; id: bigint } }) => {
      assert.equal(where.client_id, 7n);
      return { name: where.id === 31n ? 'Ravi' : 'Mira' };
    } },
    kotBillMast: { findFirst: find(current) }, kotPrevBillMast: { findFirst: find(archived) },
    kotPrevBillTran: { findMany: async () => [{ product_id: 4n, qty: 2, price: 30 }] },
    kotBillTran: { findMany: async () => [{ product_id: 4n, qty: 1, price: 30 }] },
    kotBillPayments: empty, paymentModes: empty, billingSettingsDescriptions: empty,
    billingSettings: { findFirst: async () => null },
    products: { findMany: async () => [{ id: 4n, product_full_name: 'Tea' }] },
  };
  const service = new KotAdvancedService(new PrismaKotAdvancedStore(db as unknown as PrismaClient), new Auth());
  const lookup = (billNumber: string, billDate: string) => service.execute('getKotPrint', account, { billNumber, billDate, reprint: true });
  const latest = (date: string) => service.execute('getKotDayCloseReport', account, { date, latestBillOnly: true });
  assert.deepEqual(await latest('03-12-2026'), { latestBill: { billNumber: '9', billDate: '03-12-2026' } });
  assert.deepEqual(await latest('04-12-2026'), { latestBill: null });
  assert.deepEqual(await latest('02-12-2026'), { latestBill: { billNumber: '8', billDate: '02-12-2026' } });
  const previous = await lookup('8', '02-12-2026') as { billedBy: string; waiterName: string; lines: { qty: number }[]; products: unknown[] };
  assert.equal(previous.lines[0]?.qty, 2);
  assert.equal(previous.products.length, 1);
  assert.equal(previous.billedBy, 'Ravi');
  assert.equal(previous.waiterName, 'Mira');
  assert.equal((await lookup('9', '03-12-2026') as { lines: { qty: number }[] }).lines[0]?.qty, 1);
  await assert.rejects(() => lookup('9', '02-12-2026'), /not found/);
  current.bill_mode = 5;
  await assert.rejects(() => lookup('9', '03-12-2026'), /cancelled/);
});

test('a second KOT keeps the session, current waiter, canonical price, and kitchen note', async () => {
  let disabled = false;
  let lookupDate: Date | undefined;
  let savedItem: Record<string, unknown> | undefined;
  let sessionWaiterWrite: bigint | undefined;
  const clientId = account.client.id;
  const database = {
    productControls: { findMany: async () => disabled ? [{ product_id: 1n }] : [] },
    $queryRaw: async () => [{ id: account.client.id }],
    $transaction: async (run: (db: unknown) => Promise<unknown>) => run(database),
    tableSessions: {
      findFirst: async () => ({ id: 1n, table_id: 5n, waiter_id: 3n }),
      updateMany: async ({ where, data }: { where: { id: bigint; client_id: bigint }; data: { waiter_id: bigint } }) => {
        assert.deepEqual(where, { id: 1n, client_id: clientId });
        sessionWaiterWrite = data.waiter_id;
        return { count: 1 };
      },
    },
    clientUsers: { findFirst: async ({ where }: { where: Record<string, unknown> }) => {
      assert.deepEqual(where, { id: 10n, client_id: clientId, status: 1, trash: 0 });
      return { id: 10n, name: 'Mira', role_id: 2 };
    } },
    clientRoles: { findFirst: async ({ where }: { where: Record<string, unknown> }) => {
      assert.deepEqual(where, { id: 2n, client_id: clientId, status: 1, trash: 0 });
      return { role_title: 'Waiter' };
    } },
    products: { findMany: async () => [{ id: 1n }] },
    productVariants: { findMany: async () => [{ id: 2n, product_id: 1n, dine_in_price: 100 }] },
    kotMast: {
      findFirst: async ({ where }: { where: { kot_date: Date } }) => {
        if ("table_session_id" in where) return {printing:null};
        assert.ok(where.kot_date instanceof Date);
        lookupDate = where.kot_date;
        return { kot_no: '1' };
      },
      create: async ({ data }: { data: { kot_date: Date; kot_no: string; table_session_id: bigint; waiter_id: bigint } }) => {
        assert.equal(data.kot_date.toISOString(), lookupDate?.toISOString());
        assert.equal(data.kot_date.getUTCHours(), 0);
        assert.equal(data.table_session_id, 1n);
        assert.equal(data.waiter_id, 10n);
        return { id: 9n, kot_no: data.kot_no };
      },
    },
    kotTran: { createMany: async ({ data }: { data: Record<string, unknown>[] }) => { savedItem = data[0]; } },
  };
  const store = new PrismaKotAdvancedStore(openDay(database) as unknown as PrismaClient);
  const service = new KotAdvancedService(store, new Auth());
  const result = await service.execute('addMoreItems', account, {
    tableSessionId: 1, waiterId: 10,
    items: [{ productId: 1, variantId: 2, qty: 2, price: 95, remarks: 'No sugar' }],
  });
  assert.deepEqual(result, { id: 9n, kotNumber: '2' });
  assert.equal(sessionWaiterWrite, 10n);
  assert.equal(savedItem?.kot_id, 9n);
  assert.equal(savedItem?.price, 100);
  assert.equal(savedItem?.amount, 200);
  assert.equal(savedItem?.remarks, 'No sugar');
  disabled = true;
  await assert.rejects(() => service.execute('addMoreItems', account, {
    tableSessionId: 1, items: [{ productId: 1, variantId: 2, qty: 1, price: 100 }],
  }), /KOT is disabled/);
});
const ids={kotId:1,kotTranId:2},pay=[{paymentModeId:1,amount:100}],valid:Record<AdvancedKotOperation,unknown>={addMoreItems:{tableSessionId:1,items:[{productId:1,variantId:2,qty:1,price:100,remarks:null}],remarks:null},updateKotItemPreparing:ids,updateKotItemReady:ids,updateKotItemServed:ids,cancelKotItem:ids,addToTemp:{tableId:1},getKotTempBillItems:{},getKotCustomerDiscount:{customerId:30},applyCoupon:{customerId:1,totalAmount:100,couponCode:'SAVE'},getKotComplimentary:{billType:2},getKotBillBusters:{},applyBillDiscount:{discountPercentage:10,couponId:null},applyKotItemDiscount:{lineId:2,tableSessionId:null,discountPercentage:10},saveTableBill:{tableSessionId:1,totalAmount:100,payment:pay},addDirectBillItem:{productId:1,variantId:2,qty:1,billType:2},saveTakeawayBill:{billType:2,totalAmount:100,payment:pay},KotClearTempBill:{},KotSuspendBill:{customerName:'Nila',customerMobile:null},getKotSuspendedBills:{},KotResumeSuspendedBill:{suspendedNumber:'K1'},getKotDayCloseReport:{date:'08-10-2026'},kotDayClose:{},kotOveringBill:{reason:'Duplicate',billDate:'08-10-2026',billNo:'1'},getKotPrint:{billDate:'08-10-2026',billNumber:'1'}};
test('advanced KOT operations validate and enforce server permissions',async()=>{const store=new Store(),service=new KotAdvancedService(store,new Auth());for(const operation of advancedKotOperations)assert.deepEqual(await service.execute(operation,account,valid[operation]),{operation});assert.deepEqual(store.calls,advancedKotOperations)});
test('advanced KOT rejects invalid inputs and missing grants',async()=>{const auth=new Auth(),service=new KotAdvancedService(new Store(),auth);await assert.rejects(()=>service.execute('addMoreItems',account,{tableSessionId:1,items:[]}),(e:ApiError)=>e.status===422);auth.permissions[0]!.edit=0;await assert.rejects(()=>service.execute('cancelKotItem',account,ids),(e:ApiError)=>e.status===403)});
test('direct takeaway uses canonical takeaway price and tenant tax settings',async()=>{let created:Record<string,unknown>|undefined;const fake={products:{findFirst:async(_x:unknown)=>({id:1n,tax_id:9n})},productVariants:{findFirst:async()=>({id:2n,product_id:1n,variant_qty:10,dine_in_price:500,take_away_price:420})},taxes:{findFirst:async()=>({tax_percent:5})},billingSettings:{findFirst:async()=>({exclusive_gst_billing:1})},kotTempTran:{findFirst:async()=>null,create:async({data}:{data:Record<string,unknown>})=>(created=data)}};const store=new PrismaKotAdvancedStore(openDay(fake) as unknown as PrismaClient);await store.execute('addDirectBillItem',account,{productId:1,variantId:2,qty:2,billType:2});assert.equal(created?.price,420);assert.equal(created?.amount,840);assert.equal(created?.gst_amount,42)});
test('direct KOT billing permits unavailable stock when negative inventory is enabled',async()=>{let created:Record<string,unknown>|undefined;const fake={products:{findFirst:async()=>({id:1n,tax_id:9n})},productVariants:{findFirst:async()=>({id:2n,product_id:1n,variant_qty:-3,dine_in_price:500,take_away_price:420})},taxes:{findFirst:async()=>({tax_percent:5})},billingSettings:{findFirst:async()=>({exclusive_gst_billing:0,allow_negative_inventory:1})},kotTempTran:{findFirst:async()=>null,create:async({data}:{data:Record<string,unknown>})=>(created=data)}};const store=new PrismaKotAdvancedStore(openDay(fake) as unknown as PrismaClient);await store.execute('addDirectBillItem',account,{productId:1,variantId:2,qty:2,billType:2});assert.equal(created?.qty,2)});
test('direct KOT billing rejects unavailable stock when negative inventory is disabled',async()=>{const fake={products:{findFirst:async()=>({id:1n,tax_id:9n})},productVariants:{findFirst:async()=>({id:2n,product_id:1n,variant_qty:0,dine_in_price:500,take_away_price:420})},taxes:{findFirst:async()=>({tax_percent:5})},billingSettings:{findFirst:async()=>({exclusive_gst_billing:0,allow_negative_inventory:0})},kotTempTran:{findFirst:async()=>null}};const store=new PrismaKotAdvancedStore(openDay(fake) as unknown as PrismaClient);await assert.rejects(()=>store.execute('addDirectBillItem',account,{productId:1,variantId:2,qty:2,billType:2}),/Insufficient stock/)});
test('direct KOT billing allows unavailable stock when billing settings are absent',async()=>{let created:Record<string,unknown>|undefined;const fake={products:{findFirst:async()=>({id:1n,tax_id:9n})},productVariants:{findFirst:async()=>({id:2n,product_id:1n,variant_qty:0,dine_in_price:500,take_away_price:420})},taxes:{findFirst:async()=>({tax_percent:5})},billingSettings:{findFirst:async()=>null},kotTempTran:{findFirst:async()=>null,create:async({data}:{data:Record<string,unknown>})=>(created=data)}};const store=new PrismaKotAdvancedStore(openDay(fake) as unknown as PrismaClient);await store.execute('addDirectBillItem',account,{productId:1,variantId:2,qty:2,billType:2});assert.equal(created?.qty,2)});

test('cancelling a KOT bill returns its stock and resyncs product quantities',async()=>{
  const increments:Array<[bigint,number]>=[],qoh:Array<[bigint,number]>=[];let mode=1,isolation:unknown
  const fake={
    $transaction:async(run:(t:unknown)=>Promise<unknown>,options:{isolationLevel?:string})=>(isolation=options?.isolationLevel,run(fake)),
    $queryRaw:async()=>[],
    audits:{create:async({data}:{data:{description:string,user_id:bigint}})=>{
      assert.equal(JSON.parse(data.description).reason,'Duplicate')
      assert.equal(data.user_id,account.user.id)
    }},
    kotMast:{findFirst:async()=>null},
    kotBillMast:{findFirst:async({where}:{where:{bill_mode:{not:number}}})=>mode===where.bill_mode.not?null:{id:5n,bill_no:'K7',bill_date:new Date('2026-10-30T06:00:00Z')},update:async({data}:{data:{bill_mode:number}})=>(mode=data.bill_mode,{})},
    kotBillTran:{findMany:async({where}:{where:{bill_no:string}})=>where.bill_no==='K7'?[{product_id:1n,variant_id:2n,qty:3},{product_id:1n,variant_id:4n,qty:1}]:[]},
    productVariants:{updateMany:async({where,data}:{where:{id:bigint},data:{variant_qty:{increment:number}}})=>(increments.push([where.id,data.variant_qty.increment]),{count:1}),aggregate:async()=>({_sum:{variant_qty:12}})},
    products:{updateMany:async({where,data}:{where:{id:bigint},data:{qoh:number}})=>(qoh.push([where.id,data.qoh]),{count:1})},
  }
  const store=new PrismaKotAdvancedStore(openDay(fake) as unknown as PrismaClient)
  assert.deepEqual(await store.execute('kotOveringBill',account,{reason:'Duplicate',billDate:'30-10-2026',billNo:'K7'}),{cancelled:true})
  assert.deepEqual(increments,[[2n,3],[4n,1]]);assert.deepEqual(qoh,[[1n,12]]);assert.equal(mode,5);assert.equal(isolation,'Serializable')
  // A second cancel finds no open bill, so stock is not returned twice.
  await assert.rejects(()=>store.execute('kotOveringBill',account,{reason:'Duplicate',billDate:'30-10-2026',billNo:'K7'}),/KOT bill not found/)
  assert.equal(increments.length,2)
})

test('POS Recall lists all suspended bills after the Retail-style empty search is normalized', async () => {
  const { normalizeLegacyInput } = await import('../../../middlewares/http/legacy-input.ts');
  const searches: unknown[] = [];
  const service = new KotAdvancedService({
    async execute(_operation, _account, payload) {
      searches.push(payload.search);
      return [{ suspendedNumber: 'K1' }];
    },
  }, new Auth());
  for (const body of [{ searchStr: '' }, { search: '' }, { searchStr: 'K1' }, { searchStr: 9876543210 }]) {
    assert.deepEqual(await service.execute('getKotSuspendedBills', account, normalizeLegacyInput(body)), [{ suspendedNumber: 'K1' }]);
  }
  assert.deepEqual(searches, [null, null, 'K1', '9876543210']);
});

test('POS checkout previews and saves the coupon with the bill, line discount and GST', async () => {
  let eligibility: { mode: 'selected'; customerIds: number[] } | { mode: 'segments'; customerTypes: number[] } | null = null;
  let customerType = 1;
  const rows = [{
    id: 1n, product_id: 10n, variant_id: 20n, table_session_id: null,
    amount: 200, price: 200, qty: 1, discount_amount: 0, gst_amount: 10, gst_percentage: 5,
  }];
  let active = true;
  let happyHours = 0;
  const masters: Array<Record<string, unknown>> = [];
  let lines: Array<Record<string, unknown>> = [];
  const database = {
    dayCloseDetails: { findFirst: async () => null },
    $transaction: async (run: (db: unknown) => Promise<unknown>) => run(database),
    itemWiseDiscounts: noProductOffers,
    groupWiseDiscounts: noGroupDiscounts,
    purchaseWiseDiscounts: noPurchaseSchemes,
    kotTempTran: { findMany: async () => rows, deleteMany: async () => ({ count: 1 }) },
    billingSettings: { findFirst: async () => ({ exclusive_gst_billing: 1, happy_hours: happyHours }) },
    happyHours: { findMany: async () => [{ id: 1n, discount_percentage: 10 }] },
    groupWiseHappyHours: { findMany: async () => [] },
    childHappyHours: { findMany: async () => [] },
    customers: { findFirst: async ({ where }: { where: { id: bigint; client_id: bigint; status: number; trash: number } }) => {
      assert.equal(where.client_id, 7n);
      assert.equal(where.status, 1);
      assert.equal(where.trash, 0);
      return { customer_type: where.id === 30n ? customerType : 1, discount: 0 };
    } },
    coupons: { findFirst: async ({ where }: { where: Record<string, unknown> }) => {
      assert.equal(where.client_id, 7n);
      assert.equal(where.status, 1);
      assert.equal(where.coupon_code, 'SAVE10');
      return active ? { id: 5n, coupon_code: 'SAVE10', min_amount: 100, discount_percentage: 10, customer_eligibility: eligibility } : null;
    } },
    paymentModes: { findMany: async () => [{ id: 1n }] },
    kotBillMast: { findFirst: async () => null, create: async ({ data }: { data: Record<string, unknown> }) => {
      masters.push(data);
      return { id: 1n };
    } },
    kotBillTran: { createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => { lines = data; } },
    kotBillPayments: { createMany: async () => ({}) },
    productVariants: { updateMany: async () => ({ count: 1 }), aggregate: async () => ({ _sum: { variant_qty: 8 } }) },
    products: { updateMany: async () => ({ count: 1 }) },
    audits: { create: async () => ({}) },
  };
  const service = new KotAdvancedService(new PrismaKotAdvancedStore(openDay(database) as unknown as PrismaClient), new Auth());
  const couponCode = 'SAVE10';
  const eligible = [
    { id: 5n, coupon_code: couponCode, coupon_name: 'Save 10%', min_amount: 100, discount_percentage: 10, discount_value: 0 },
    { id: 6n, coupon_code: 'MIN500', coupon_name: 'Minimum 500', min_amount: 500, discount_percentage: 10, discount_value: 0 },
  ];
  Object.assign(database.coupons, {
    count: async () => 1,
    findMany: async ({ where }: { where: { client_id: bigint; status: number; min_amount: { lte: number }; from_date: { lte: Date }; to_date: { gte: Date } } }) => {
      assert.equal(where.client_id, 7n);
      assert.equal(where.status, 1);
      assert.equal(where.min_amount.lte, 200);
      assert.deepEqual(where.from_date.lte, where.to_date.gte);
      return eligible.filter(row => row.min_amount <= where.min_amount.lte);
    },
  });
  assert.deepEqual(await service.execute('applyCoupon', account, { checkout: true, list: true, searchStr: null }), {
    coupons: [{ id: 5, couponCode, couponName: 'Save 10%', minAmount: 100, discountPercentage: 10, discountValue: 0 }],
    pagination: { lastPage: 1 },
  });
  assert.deepEqual(await service.execute('applyCoupon', account, { checkout: true, couponCode }), {
    id: 5n, code: couponCode, discountAmount: 20, lines: [{ id: '1', discount: 20, tax: 9 }],
  });
  const preview = (customerId?: number) => service.execute('applyCoupon', account, {
    checkout: true, couponCode, ...(customerId ? { customerId } : {}),
  });
  const save = (customerId?: number) => service.execute('saveTakeawayBill', account, {
    billType: 2, couponCode, totalAmount: 189, payment: [{ paymentModeId: 1, amount: 189 }],
    ...(customerId ? { customerId } : {}),
  });
  eligibility = { mode: 'selected', customerIds: [30, 32] };
  await preview(30);
  await preview(32);
  await assert.rejects(preview(31), /Coupon is not available for this customer/);
  await assert.rejects(preview(), /Coupon is not available for this customer/);
  await assert.rejects(save(31), /Coupon is not available for this customer/);
  await assert.rejects(save(), /Coupon is not available for this customer/);
  eligibility = { mode: 'segments', customerTypes: [1, 2] };
  await preview(30);
  eligibility = { mode: 'segments', customerTypes: [2] };
  await assert.rejects(preview(30), /Coupon is not available for this customer/);
  customerType = 2;
  Object.assign(database.productVariants, { findMany: async () => [] });
  await preview(30);
  customerType = 1;
  await assert.rejects(save(30), /Coupon is not available for this customer/);
  eligibility = null;
  active = false;
  await assert.rejects(save(), /Coupon is not applicable/);
  assert.equal(masters.length, 0);
  active = true;
  await save();
  assert.equal(masters[0]?.coupon_id, 5n);
  assert.equal(masters[0]?.discount, 20);
  assert.equal(masters[0]?.tax, 9);
  assert.equal(masters[0]?.grand_total, 189);
  assert.equal(lines[0]?.discount_amount, 20);
  assert.equal(lines[0]?.gst_amount, 9);
  happyHours = 1;
  assert.deepEqual(await service.execute('applyCoupon', account, { checkout: true, couponCode }), {
    id: 5n, code: couponCode, discountAmount: 18, lines: [{ id: '1', discount: 38, tax: 8.1 }],
  });
  await service.execute('saveTakeawayBill', account, {
    billType: 2, couponCode, totalAmount: 170.1, payment: [{ paymentModeId: 1, amount: 170.1 }],
  });
  assert.equal(masters[1]?.discount, 38);
});
test('orders and bills stop once the business day is closed', async () => {
  const closed = { dayCloseDetails: { findFirst: async () => ({ id: 1n, day_close_date:new Date() }) } };
  const service = new KotAdvancedService(new PrismaKotAdvancedStore(closed as unknown as PrismaClient), new Auth());
  const payment = [{ paymentModeId: 1, amount: 100 }];
  await assert.rejects(service.execute('saveTableBill', account, { tableSessionId: 1, totalAmount: 100, payment }), (e: ApiError) => e.status === 409 && /Day is already closed/.test(e.message));
  await assert.rejects(service.execute('addDirectBillItem', account, { productId: 1, variantId: 2, billType: 2, qty: 1 }), (e: ApiError) => e.status === 409);
});

test('direct POS save keeps bill, paper-only and automatic KOT paths separate across modes', async () => {
  for (const mode of [{billType:1},{billType:2},{billType:2,delivery:true}]) {
    for (const direct of ['bill','kitchen','kot','kds']) {
      const printing = {direct:direct==='kds'?'kot':direct,kitchen:direct==='kot',customerOrder:false,waiter:false,token:true,copies:2};
      const lines = [{id:1n, product_id:10n,variant_id:20n,table_session_id:null,qty:2,price:100,amount:200,gst_percentage:0,gst_amount:0,discount_amount:0}];
      const kots: any[] = [], items: any[] = [];
      const waiterId = mode.billType === 1 ? 10 : undefined;
      let bills = 0;
      const db = openDay({
        $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
        $queryRaw: async () => [],
        productControls:{findMany:async()=>[]},
        kotSettings:{findFirst:async()=>({printing:JSON.stringify(printing),enable_kot:printing.direct==='kot'?1:0})},
        kotTempTran:{findMany:async()=>lines, deleteMany:async()=>lines.splice(0)},
        billingSettings:{findFirst:async()=>({exclusive_gst_billing:1,happy_hours:0})},
        products:{findMany:async()=>[{id:10n,category_id:44n,product_full_name:'Tea'}],updateMany:async()=>({count:1})},
        productVariants:{findMany:async()=>[],updateMany:async()=>({count:1}),aggregate:async()=>({_sum:{variant_qty:8}})},
        paymentModes:{findMany:async()=>[{id:1n}]},
        clientUsers:{findFirst:async({where}:any)=>where.id===10n?{id:10n,role_id:3,name:'Mira'}:null},
        clientRoles:{findFirst:async()=>({role_title:'Waiter'})},
        kotBillMast:{findFirst:async()=>null,create:async({data}:any)=>{assert.equal(data.waiter_id,waiterId?10n:null);return {id:BigInt(++bills)}}},
        kotBillTran:{createMany:async({data}:any)=>{assert.equal(data[0].waiter_id,waiterId?10n:null);return {}}},kotBillPayments:{createMany:async()=>({})},
        kotMast:{findFirst:async()=>null,create:async({data}:any)=>{kots.push(data);return {...data,id:3n}}},
        kotTran:{createMany:async({data}:any)=>items.push(...data),findMany:async()=>items},
        audits:{create:async()=>({})},
      });
      const service = new KotAdvancedService(new PrismaKotAdvancedStore(db as unknown as PrismaClient),new Auth());
      const save = (id = waiterId) => service.execute('saveTakeawayBill',account,{...mode,waiterId:id,totalAmount:200,payment:[{paymentModeId:1,amount:200}]});
      await assert.rejects(save(99), /Invalid waiter/);
      const result = await save() as any;
      if (result.printEvent) assert.equal(result.printEvent.waiterName ?? null,waiterId?'Mira':null);
      assert.deepEqual(result.printing,printing);
      assert.equal(result.printEvent?.kind, direct==='kot'?'order':direct==='kitchen'?'direct':undefined);
      if (result.printEvent) assert.equal(result.printEvent.kot.items[0].categoryId,44);
      await assert.rejects(save(), /No KOT bill items/);
      assert.equal(bills,1);
      assert.equal(kots.length,printing.direct==='kot'?1:0);
      if (kots.length) {
        assert.equal(kots[0].direct_bill_id,1n);
        assert.equal(kots[0].table_session_id,undefined);
        assert.equal(items[0].qty,2);
        assert.match(kots[0].remarks,mode.delivery ? /Delivery/ : mode.billType===1 ? /Dine In/ : /Take Away/);
      }
    }
  }
});

test('additions inherit the first KOT policy and print only new quantities despite settings changes', async () => {
  const printing = { kitchen:true, customerOrder:false, waiter:false, direct:'bill', copies:1, token:false };
  const previous = {id:5n,kot_id:2n,product_id:1n,variant_id:2n,qty:3};
  const items:any[] = [previous];
  const db = openDay({
    $queryRaw:async()=>[],
    $transaction:async(run:(tx:unknown)=>Promise<unknown>)=>run(db),
    kotSettings:{findFirst:async()=>({enable_kot:0,printing:JSON.stringify({...printing,kitchen:false})})},
    tableSessions:{findFirst:async()=>({id:1n,table_id:9n,waiter_id:3n})},
    productControls:{findMany:async()=>[]},
    tables:{findFirst:async()=>({table_name:'T9'})},
    clientUsers:{findFirst:async()=>({name:'Server'})},
    products:{findMany:async()=>[{id:1n,product_full_name:'Tea',category_id:4n}]},
    productVariants:{findMany:async()=>[{id:2n,product_id:1n,dine_in_price:25}]},
    kotMast:{
      findFirst:async({where}:any)=>where.table_session_id ? {printing:JSON.stringify(printing)} : {kot_no:'2'},
      create:async({data}:any)=>({...data,id:3n}),
    },
    kotTran:{
      createMany:async({data}:any)=>items.push(...data),
      findMany:async({where}:any)=>items.filter(row=>where.kot_id.in.includes(row.kot_id)),
    },
  });
  const service=new KotAdvancedService(new PrismaKotAdvancedStore(db as unknown as PrismaClient),new Auth());
  const result=await service.execute('addMoreItems',account,{
    tableSessionId:1,items:[{productId:1,variantId:2,qty:2,price:25}],
  }) as any;
  assert.deepEqual(result.printEvent.printing,printing);
  assert.deepEqual(result.printEvent.kot.items.map((item:any)=>item.qty),[2]);
  assert.equal(previous.qty,3);
});

test('direct combo bills use catalog extras, parent tax and the saved selection on quantity edits', async () => {
  const { stockRows } = await import('../../../models/kot/combos.ts')
  const parent = { id: 2n, product_id: 1n, variant_qty: 0, sale_price: 299, take_away_price: 500 }
  const cart: any[] = []
  const db = openDay({
    products: {
      findFirst: async () => ({ id: 1n, tax_id: 9n }),
      findMany: async () => [{ id: 1n, product_full_name: 'Meal' }, { id: 3n, product_full_name: 'Shake', category_id: 4n }],
    },
    productVariants: { findFirst: async () => parent, findMany: async () => [{ id: 6n, product_id: 3n }] },
    productControls: { findMany: async ({where}: any) => where.is_combo
      ? [{product_id: 1n, is_combo: 1}] : [{product_id: 3n}] },
    combos: { findMany: async () => [{id: 5n, parent_variant_id: 2n, combo_type: 'customizable'}] },
    comboFixedItems: { findMany: async () => [] },
    comboGroups: { findMany: async () => [{id: 8n, combo_id: 5n, name: 'Drink', min_selection: 1, max_selection: 1}] },
    comboGroupOptions: { findMany: async () => [{group_id: 8n, variant_id: 6n, extra_price: 50}] },
    taxes: { findFirst: async () => ({ tax_percent: 5 }) },
    billingSettings: { findFirst: async () => ({ exclusive_gst_billing: 1, allow_negative_inventory: 0 }) },
    kotTempTran: {
      findMany: async () => cart, findFirst: async () => cart[0],
      create: async ({data}: any) => cart.push({id: 10n, ...data}),
      update: async ({data}: any) => Object.assign(cart[0], data),
    },
  })
  const service = new KotAdvancedService(new PrismaKotAdvancedStore(db as unknown as PrismaClient), new Auth())
  const add = (body: object) => service.execute('addDirectBillItem', account, { productId: 1, variantId: 2, qty: 1, billType: 2, ...body })
  const pick = { groupId: 8, variantId: 6 }
  const combo = { id: 5, picks: [pick] }
  await assert.rejects(add({}), /Combo has changed/)
  await assert.rejects(add({ combo: { id: 5, picks: [] } }), /Check selections/)
  await assert.rejects(add({ combo: { id: 5, picks: [pick, pick] } }), /duplicate/)
  await add({combo, price: 1})
  await add({combo})
  assert.equal(cart.length, 1)
  assert.equal(cart[0].price, 349)
  assert.equal(cart[0].amount, 698)
  assert.equal(cart[0].gst_amount, 34.9)
  parent.sale_price = 399
  await add({ combo, lineId: 10, qty: 3, replaceQuantity: true })
  assert.equal(cart[0].amount, 1047)
  assert.deepEqual(stockRows(cart), [{product_id: 3n, variant_id: 6n, qty: 3, component: true}])
  await add({combo})
  assert.equal(cart[1].price, 449)
})

test('restaurant close uses tenant bills, excludes cancelled payments, validates and freezes a business date',async()=>{
  const date='10-01-2025',bill_date=new Date('2025-01-10T09:00:00Z')
  const empty={findMany:async()=>[]}
  const bill={bill_date,bill_no:'1',bill_type:2,bill_mode:1,grand_total:102.35,waiter_id:null,subtotal:100,tax:2.35}
  let compSuffix=', item qty 2'
  const pending={kot_status:2,waiter_id:null,kot_no:'K12',table_id:17n}
  let closed:unknown=null, snapshot:unknown=null
  const db={
    $transaction:async(fn:(tx:unknown)=>unknown)=>fn(db),$queryRaw:async()=>[],
    kotBillTran:{findMany:async()=>['1','2'].flatMap(bill_no=>[1,2].map(qty=>({
      bill_no,bill_date,qty,price:22.5,discount_amount:1,combo_snapshot:{name:'Lunch'}
    })))},
    audits:{findMany:async()=>['1','2'].map(n=>({created_at:bill_date,description:'KOT bill '+n+' saved with complimentary rule #5 (Staff meal), amount 10.35'+compSuffix})),findFirst:async()=>snapshot,create:async({data}:{data:{type:string}})=>{if(data.type.startsWith('restaurant_close_'))snapshot=data}},
    dayCloseDetails:{
      findFirst:async({where}:{where:{day_close_date:{gte?:Date,lt?:Date}}})=>where.day_close_date.gte&&where.day_close_date.lt?closed:null,
      create:async({data}:{data:unknown})=>{closed=data}
    },
    kotBillMast:{...noActivity,findMany:async({where}:{where:{client_id:bigint}})=>{
      assert.equal(where.client_id,7n)
      return [bill,...[2,0,1,3].map((bill_type,i)=>({...bill,bill_no:String(i+2),bill_type,bill_mode:5}))]
    }},
    kotBillPayments:{findMany:async()=>['1','2'].map(bill_no=>({bill_no,bill_date,amount:102.35,payment_mode_id:1n}))},
    paymentModes:{findMany:async()=>[{id:1n,payment_mode:'Cash'}]},
    kotMast:{...noActivity,findMany:async()=>[pending]},kotTran:{count:async()=>0},clientUsers:empty,tables:empty,
    tableSessions:{...noActivity,...empty},tableReservations:empty,expenseHeads:empty,
    expenses:{findMany:async()=>[{expense_type:1,expense_head_id:1n,amount:20},{expense_type:2,expense_head_id:2n,amount:10.15}]}
  }
  const service=new KotAdvancedService(new PrismaKotAdvancedStore(db as unknown as PrismaClient),new Auth())
  const report=()=>service.execute('getKotDayCloseReport',account,{date,summary:true}) as Promise<Record<string,unknown>>
  const close=()=>service.execute('kotDayClose',account,{date})
  await assert.rejects(service.execute('kotDayClose',{...account,businessType:'Retail',client:{...account.client,businessTypeId:1}},{date}),/Restaurant/)
  await assert.rejects(service.execute('kotDayClose',account,{date:'31-02-2025'}),/Invalid/)
  assert.deepEqual((await report()).pendingItems,{
    pending:[{label:'KOT #K12',table:'Table #17'}],unbilled:[],arrivals:[],incomplete:[]
  })
  await assert.rejects(close(),/still open/)
  assert.equal(closed,null)
  pending.kot_status=4
  const result=await report()
  assert.equal(result.collection,102.35)
  assert.equal(result.expected,112.2)
  assert.equal(result.sales,102.35)
  assert.deepEqual(result.combos,{bills:1,quantity:3,amount:65.5,rows:[{name:'Lunch',quantity:3,amount:65.5}]})
  assert.deepEqual(result.complimentary,{bills:1,quantity:2,wholeBills:0,amount:10.35,rows:[{name:'Staff meal',bills:1,amount:10.35}]})
  assert.equal(result.bills,1)
  assert.equal(result.cancelledBills,4)
  assert.deepEqual(result.cancelledByType,{dineIn:2,takeaway:1,delivery:1})
  compSuffix=''
  assert.deepEqual((await report()).complimentary,{bills:1,quantity:null,wholeBills:null,amount:10.35,rows:[{name:'Staff meal',bills:1,amount:10.35}]})
  compSuffix=', whole bill'
  assert.deepEqual((await report()).complimentary,{bills:1,quantity:0,wholeBills:1,amount:10.35,rows:[{name:'Staff meal',bills:1,amount:10.35}]})
  await close()
  assert.deepEqual((await report()).combos,result.combos)
  assert.deepEqual((await report()).cancelledByType,result.cancelledByType)
  bill.grand_total=500
  assert.equal((await report()).sales,102.35)
  await assert.rejects(close(),/already closed/)
})

test('restaurant gate checks oldest activity in store time, skips idle dates and ignores prior closes', async () => {
  const { restaurantDayStatus, requireOpenDay } = await import('../../../models/kot/dining/day-status.ts')
  const { withBusinessZone } = await import('../../../models/system/business-time.ts')
  const now=new Date('2026-12-16T18:31:00Z')
  let last: Date | null=null
  const dates={bill_date:new Date('2026-12-15T19:00:00Z'),kot_date:new Date('2026-12-14T00:00:00Z'),checkin_time:new Date('2026-12-15T12:00:00Z')}
  const source=(key:keyof typeof dates)=>({aggregate:async({where}:{where:Record<string,any>})=>{
    assert.equal(where.client_id,7n)
    const range=where[key]
    const date=dates[key]
    return {_min:{[key]:date<range.lt && (!range.gte || date>=range.gte)?date:null}}
  }})
  const db={dayCloseDetails:{findFirst:async()=>last?{day_close_date:last}:null},
    kotBillMast:source('bill_date'),kotMast:source('kot_date'),tableSessions:source('checkin_time')} as unknown as PrismaClient
  const check=()=>restaurantDayStatus(db,7n,now)
  const first=await check()
  assert.deepEqual(first,{today:'17-12-2026',pendingDate:'14-12-2026',todayClosed:false})
  assert.throws(()=>requireOpenDay(first), /Close 14-12-2026/)
  assert.throws(()=>requireOpenDay(first,now), /Close 14-12-2026/)
  requireOpenDay(first,dates.kot_date)
  last=dates.kot_date
  assert.equal((await check()).pendingDate,'15-12-2026')
  last=dates.checkin_time
  assert.equal((await check()).pendingDate,'16-12-2026')
  last=dates.bill_date
  assert.equal((await check()).pendingDate,null)
  last=now
  assert.equal((await check()).todayClosed,true)
  last=null
  assert.equal((await withBusinessZone('America/New_York',check)).today,'16-12-2026')
  assert.equal((await restaurantDayStatus(db,7n,new Date('2026-12-01'))).pendingDate,null)
})

test('pending days block new restaurant bills and KOTs, but allow only the pending table for settlement', async()=>{
  const prior=new Date('2025-01-10T09:00:00Z')
  const db={
    dayCloseDetails:{findFirst:async()=>null},kotBillMast:noActivity,kotMast:noActivity,
    tableSessions:{aggregate:async()=>({_min:{checkin_time:prior}}),findFirst:async()=>({checkin_time:prior})},
  }
  const service=new KotAdvancedService(new PrismaKotAdvancedStore(db as unknown as PrismaClient),new Auth())
  const gate=await service.execute('getKotDayCloseReport',account,{date:'12-01-2025',statusOnly:true,settlementSessionId:1}) as Record<string,unknown>
  assert.equal(gate.pendingDate,'10-01-2025')
  assert.equal(gate.canSettle,true)
  for(const op of ['addMoreItems','addDirectBillItem','saveTakeawayBill','KotResumeSuspendedBill'] as const)
    await assert.rejects(service.execute(op,account,valid[op]),/Close 10-01-2025/)
})

test('restaurant cancellation requires a reason and edit permission and rejects archived previews', async () => {
  const auth = new Auth()
  const service = new KotAdvancedService(new PrismaKotAdvancedStore({
    kotBillMast: { findFirst: async () => null },
  } as unknown as PrismaClient), auth)
  const billDate = '03-12-2026'
  await assert.rejects(service.execute('getKotPrint', account, {
    billDate, billNumber: '17', cancellationPreview: true,
  }), /Closed bills/)
  await assert.rejects(service.execute('kotOveringBill', account, {
    billDate, billNo: '17', reason: '  ',
  }), (e: ApiError) => e.status === 422)
  auth.permissions[0]!.edit = 0
  await assert.rejects(service.execute('kotOveringBill', account, {
    billDate, billNo: '17', reason: 'Duplicate',
  }), (e: ApiError) => e.status === 403)
})

test('restaurant payment totals match active bills by tenant, number and timestamp', async () => {
  const db = {
    kotBillMast: { aggregate: async () => ({ _sum: { grand_total: 85 } }), count: async () => 1 },
    $queryRaw: async (parts: TemplateStringsArray, client: bigint) => {
      assert.equal(client, account.client.id)
      const sql = parts.join('?')
      assert.match(sql, /b.client_id = p.client_id/)
      assert.match(sql, /b.bill_no = p.bill_no AND b.bill_date = p.bill_date AND b.bill_mode <> 5/)
      return [{ payment_mode_id: 1n, amount: 85 }]
    },
  }
  const store = new PrismaKotAdvancedStore(db as unknown as PrismaClient)
  const result = await store.execute('getKotDayCloseReport', account, { date: '03-12-2026' }) as {payments: unknown}
  assert.deepEqual(result.payments, [{ payment_mode_id: 1n, _sum: { amount: 85 } }])
})

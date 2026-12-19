import { restaurantDayStatus, requireOpenDay } from './dining/day-status.ts';
import { restaurantReport, validateDay, closeRestaurant } from './day-close.ts';
import { menuCombos, resolveLine, comboData, selectionKey, snapshot, stockRows, type Selection } from './combos.ts'
import { sessionPrinting, orderPrint, printLines } from './receipts/printing.ts';
import { readPrinting } from '../settings/printing.ts';
import { closeCancelledSession, lockDining } from "./dining/lock.ts";
import { disabledKotProducts } from "./menu/product-controls.ts";
import { latestReceipt, receiptLabels } from "./receipts/reprint.ts";
import { groupTaxBreakup } from "../billing/tax-summary.ts";
import { defaultDiningPolicy } from "./dining/policy.ts";
import { Prisma, type KotTempTran, type PrismaClient } from "@prisma/client";
import type { Account } from "../auth/contracts.ts";
import {
  applyComplimentary,
  cents,
  complimentaryOffers,
  type ComplimentarySelection,
} from "./complimentary.ts";
import {
  applyKotBillBuster,
  kotBillBusterOffers,
  type BillBusterSelection,
} from "./bill-buster.ts";
import { assertCouponEligibility, findKotCoupon, listKotCoupons, priceKotCoupon } from "./coupon.ts";
import { groupOfferLines, purchaseTiersForCart, type PurchaseTier } from "./offers/purchase-tiers.ts";
import { priceKotAutomaticOffers, type OfferLine } from "./offers/automatic-offers.ts";
import {
  decrementVariantStock,
  incrementVariantStock,
  syncProductQoh,
} from "../inventory/stock-policy.ts";
import type {
  AdvancedKotOperation,
  KotAdvancedStore,
} from "./advanced-contracts.ts";
import {
  businessDateText,
  businessCalendarDay,
  businessDayRange,
  zonedTime,
} from "../system/business-time.ts";

const num = (v: unknown, d = 0) => (typeof v === "number" ? v : d),
  big = (v: unknown) => BigInt(num(v)),
  str = (v: unknown) => (typeof v === "string" ? v : ""),
  opt = (v: unknown) => (typeof v === "number" ? BigInt(v) : null);
const asDate = (v: unknown) => {
  if (typeof v !== "string") return new Date();
  const [d, m, y] = v.split("-").map(Number);
  return zonedTime(y!, m!, d!);
};
const range = (d: Date) => businessDayRange(d);

type KotTaxLine = Record<
  "price" | "qty" | "discount_amount" | "gst_percentage" | "gst_amount",
  Prisma.Decimal | number | null
>;

function kotTaxBreakup(lines: KotTaxLine[], exclusive: boolean) {
  return groupTaxBreakup(lines.map(line => {
    const net = Number(line.price) * Number(line.qty) - Number(line.discount_amount ?? 0);
    const gst = Number(line.gst_amount ?? 0);
    return {
      tax_percentage: line.gst_percentage ?? 0,
      amount: gst,
      tax_amount: net - (exclusive ? 0 : gst),
    };
  }).filter(row => row.tax_amount || row.amount));
}
import { findActiveWaiter } from "./waiter.ts";

const dayCloseBlocked = new Set<AdvancedKotOperation>([
  "addMoreItems",
  "addToTemp",
  "applyCoupon",
  "applyBillDiscount",
  "applyKotItemDiscount",
  "saveTableBill",
  "addDirectBillItem",
  "saveTakeawayBill",
  "KotResumeSuspendedBill",
]);
const audit = (a: Account, type: string, description: string, n: Date) => ({
  client_id: a.client.id,
  user_id: a.user.id,
  type,
  description,
  created_at: n,
  updated_at: n,
});
type BillDiscount = { percentage: number } | { amount: number };
function discountComponents(value: Prisma.JsonValue | undefined) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const bill = value.bill;
  const configuredBill: BillDiscount | null =
    bill && typeof bill === "object" && !Array.isArray(bill)
      ? typeof bill.percentage === "number"
        ? { percentage: bill.percentage }
        : typeof bill.amount === "number"
          ? { amount: bill.amount }
          : null
      : null;
  return {
    itemAmount: num(value.itemAmount),
    itemPercentage:
      typeof value.itemPercentage === "number" ? value.itemPercentage : null,
    bill: configuredBill,
  };
}
async function manualDiscountLimit(db: Prisma.TransactionClient, account: Account) {
  const cashier = await db.clientUsers.findFirst({
    where: { client_id: account.client.id, id: account.user.id },
    select: { max_discount_percentage: true, is_admin: true },
  });
  const limit = Number(cashier?.max_discount_percentage ?? 0);
  return cashier?.is_admin === 1 && limit === 0 ? null : limit;
}

function discountLimitError(limit: number) {
  return new Error(`Discount percentage cannot exceed your maximum allowed user discount of ${limit}%.`);
}

export class PrismaKotAdvancedStore implements KotAdvancedStore {
  private readonly p: PrismaClient;
  constructor(p: PrismaClient) {
    this.p = p;
  }
  private async temp(a: Account) {
    return this.p.kotTempTran.findMany({
      where: { client_id: a.client.id, user_id: a.user.id },
      orderBy: { id: "asc" },
    });
  }
  private async product(c: bigint, pid: bigint, vid: bigint) {
    const [p, v, t] = await Promise.all([
      this.p.products.findFirst({
        where: { id: pid, client_id: c, status: 1, trash: 0 },
      }),
      this.p.productVariants.findFirst({
        where: { id: vid, product_id: pid, client_id: c, status: 1, trash: 0 },
      }),
      this.p.products
        .findFirst({
          where: { id: pid, client_id: c },
          select: { tax_id: true },
        })
        .then(async (x) =>
          x
            ? this.p.taxes.findFirst({
                where: { id: x.tax_id, client_id: c, status: 1, trash: 0 },
              })
            : null,
        ),
    ]);
    return p && v ? { p, v, t } : null;
  }
  private async customerDiscount(
    db: Prisma.TransactionClient,
    clientId: bigint,
    rows: OfferLine[],
    percentage: number,
    exclusiveTax: boolean,
  ) {
    const unchanged = { lines: rows, amount: 0, customerAmount: 0 };
    if (percentage <= 0 || !rows.length || rows.some((row) => row.coupon_id)) {
      return unchanged;
    }
    const eligible = new Set(
      (
        await db.productControls.findMany({
          where: {
            client_id: clientId,
            product_id: { in: rows.map((row) => row.product_id) },
            allow_discount: 1,
          },
          select: { product_id: true },
        })
      ).map((row) => row.product_id),
    );
    let eligibleGross = 0;
    let allocated = 0;
    let added = 0;
    let customerAmount = 0;
    const lines = rows.map((row) => {
      const gross = cents(Number(row.amount));
      if (eligible.has(row.product_id)) eligibleGross += gross;
      const share = Math.round((eligibleGross * percentage) / 100) - allocated;
      allocated += share;
      const existing = cents(Number(row.discount_amount));
      const components = discountComponents(row.discount_components);
      const originalItem = components
        ? cents(components.itemAmount)
        : existing -
          cents(row.happyHourSavings ?? 0) -
          cents(row.productOfferSavings ?? 0) -
          cents(row.groupDiscountSavings ?? 0);
      const happyHour = cents(row.happyHourDiscount ?? 0);
      const productOffer = cents(row.productOffer?.amount ?? 0);
      const groupDiscount = cents(row.groupDiscount?.amount ?? 0);
      const automatic = Math.max(happyHour, productOffer, groupDiscount);
      const item = Math.max(originalItem, automatic);
      const discount = Math.max(share, item);
      added += discount - existing;
      customerAmount += discount - item;
      const automaticSavings = (item - originalItem) / 100;
      const source =
        happyHour === automatic
          ? "happyHour"
          : groupDiscount === automatic
            ? "group"
            : "product";
      const happyHourSavings = source === "happyHour" ? automaticSavings : 0;
      const productOfferSavings = source === "product" ? automaticSavings : 0;
      const groupDiscountSavings = source === "group" ? automaticSavings : 0;
      if (
        discount === existing &&
        happyHourSavings === (row.happyHourSavings ?? 0) &&
        productOfferSavings === (row.productOfferSavings ?? 0) &&
        groupDiscountSavings === (row.groupDiscountSavings ?? 0)
      )
        return row;
      const taxRate = Number(row.gst_percentage);
      const divisor = exclusiveTax ? 100 : 100 + taxRate;
      return {
        ...row,
        happyHourSavings,
        productOfferSavings,
        groupDiscountSavings,
        discount_amount: new Prisma.Decimal(discount / 100),
        discount_percentage: new Prisma.Decimal(
          gross ? (discount * 100) / gross : 0,
        ),
        gst_amount: new Prisma.Decimal(
          Math.round(((gross - discount) * taxRate) / divisor) / 100,
        ),
      };
    });
    return added > 0
      ? { lines, amount: added / 100, customerAmount: customerAmount / 100 }
      : unchanged;
  }

  private async activeCustomer(
    db: Prisma.TransactionClient,
    clientId: bigint,
    customerId: bigint,
  ) {
    const customer = await db.customers.findFirst({
      where: { id: customerId, client_id: clientId, status: 1, trash: 0 },
      select: { discount: true, customer_type: true },
    });
    if (!customer) throw new Error("Invalid customer.");
    return {
      percentage: Math.min(100, Math.max(0, Number(customer.discount) || 0)),
      vip: customer.customer_type === 2,
      id: customerId,
      type: customer.customer_type,
    };
  }

  private async vipRows(
    db: Prisma.TransactionClient,
    clientId: bigint,
    rows: KotTempTran[],
    exclusiveTax: boolean,
    vip: boolean,
    saleTiers?: Map<bigint, PurchaseTier>,
  ): Promise<OfferLine[]> {
    if (!vip || !rows.length) return rows;
    const variants = await db.productVariants.findMany({
      where: {
        client_id: clientId,
        id: { in: [...new Set(rows.map((row) => row.variant_id))] },
        status: 1,
        trash: 0,
      },
      select: { id: true, product_id: true, vip_price: true },
    });
    const prices = new Map(
      variants
        .filter((row) => Number(row.vip_price) > 0)
        .map((row) => [`${row.product_id}:${row.id}`, Number(row.vip_price)]),
    );
    if (!prices.size) return rows;

    const tiers = saleTiers ?? await purchaseTiersForCart(db, clientId, groupOfferLines(rows), businessCalendarDay());
    const draft = rows.map((row) => {
      const saved = snapshot(row.combo_snapshot);
      const vipBase = (saved && !saved.addOns) || tiers.has(row.id) ? undefined : prices.get(`${row.product_id}:${row.variant_id}`);
      const vipPrice = vipBase == null ? undefined : vipBase + (saved ? cents(saved.price - saved.basePrice) / 100 : 0);
      const gross =
        vipPrice == null
          ? cents(Number(row.amount))
          : cents(Number(row.qty) * vipPrice);
      const components = discountComponents(row.discount_components);
      const item = Math.min(
        gross,
        components?.itemPercentage != null
          ? Math.round((gross * components.itemPercentage) / 100)
          : cents(components?.itemAmount ?? Number(row.discount_amount)),
      );
      return { row, vipPrice, gross, item, components };
    });
    const bill = draft.find((line) => line.components?.bill)?.components?.bill;
    const eligible = draft.reduce(
      (sum, line) => sum + (line.components?.bill ? line.gross - line.item : 0),
      0,
    );
    const billDiscount = !bill
      ? 0
      : "percentage" in bill
        ? Math.round((eligible * bill.percentage) / 100)
        : Math.min(eligible, cents(bill.amount));
    let running = 0;
    let allocated = 0;
    return draft.map(({ row, vipPrice, gross, item, components }) => {
      if (components?.bill) running += gross - item;
      const next = eligible
        ? Math.round((billDiscount * running) / eligible)
        : 0;
      const discount = item + next - allocated;
      allocated = next;
      const tax = Number(row.gst_percentage);
      return {
        ...row,
        ...(vipPrice == null
          ? {}
          : { price: new Prisma.Decimal(vipPrice), vipPriceApplied: true }),
        amount: new Prisma.Decimal(gross / 100),
        discount_amount: new Prisma.Decimal(discount / 100),
        discount_percentage: new Prisma.Decimal(
          gross ? (discount * 100) / gross : 0,
        ),
        gst_amount: new Prisma.Decimal(
          Math.round(
            ((gross - discount) * tax) / (exclusiveTax ? 100 : 100 + tax),
          ) / 100,
        ),
        discount_components: components
          ? { ...components, itemAmount: item / 100 }
          : row.discount_components,
      };
    });
  }

  private async priceCart(
    a: Account,
    rows: KotTempTran[],
    settings: Parameters<typeof priceKotAutomaticOffers>[3],
    directCustomer: bigint | null,
  ) {
    const tableRow = rows.find((row) => row.table_session_id != null);
    const customerId = tableRow ? tableRow.customer_id : directCustomer;
    const customer = customerId
      ? await this.activeCustomer(this.p, a.client.id, customerId)
      : null;
    return this.priceCustomerCart(this.p, a.client.id, rows, settings, customer?.vip ?? false);
  }

  private async priceCustomerCart(
    db: Prisma.TransactionClient,
    clientId: bigint,
    rows: KotTempTran[],
    settings: Parameters<typeof priceKotAutomaticOffers>[3],
    vip: boolean,
    checkoutUser?: Account,
  ) {
    const now = new Date();
    const combos = rows.filter(r => r.combo_snapshot);
    const allowed = new Set(combos.length ? (await db.productControls.findMany({
      where: { client_id: clientId, product_id: { in: combos.map(r => r.product_id) }, allow_discount: 1 },
      select: { product_id: true },
    })).map(p => p.product_id) : []);
    const regular = rows.filter(r => !r.combo_snapshot);
    const saleTiers = vip || combos.length
      ? await purchaseTiersForCart(db, clientId, groupOfferLines(regular), businessCalendarDay(now))
      : undefined;
    const priced = await this.vipRows(db, clientId, rows, settings?.exclusive_gst_billing === 1, vip, saleTiers);
    // A draft can outlive a role change. Check manual amounts before automatic offers.
    if (checkoutUser) {
      const manual = priced.filter(row => !row.coupon_id);
      if (manual.some(row => Number(row.discount_amount) > 0)) {
        const limit = await manualDiscountLimit(db, checkoutUser);
        if (limit !== null) {
          let gross = 0, discount = 0;
          for (const row of manual) {
            const amount = cents(Number(row.amount));
            const saved = cents(Number(row.discount_amount));
            const parts = discountComponents(row.discount_components);
            const bill = parts?.bill;
            if (limit === 0 || (parts?.itemPercentage ?? 0) > limit ||
                (bill && "percentage" in bill && bill.percentage > limit) ||
                saved - amount * limit / 100 > 1) throw discountLimitError(limit);
            gross += amount;
            discount += saved;
          }
          if (discount > Math.round(gross * limit / 100)) throw discountLimitError(limit);
        }
      }
    }
    const eligible = priced.filter(r => !r.combo_snapshot || allowed.has(r.product_id));
    const offered = await priceKotAutomaticOffers(db, clientId, eligible, settings, now, saleTiers);
    if (eligible.length === priced.length) return offered;
    const byId = new Map(offered.map(r => [r.id, r]));
    return priced.map((r): OfferLine => byId.get(r.id) ?? { ...r, comboDiscountBlocked: true });
  }

  // Preview and checkout must use the same discounted lines for complimentary eligibility.
  private async priceCheckoutOffers(
    db: Prisma.TransactionClient,
    clientId: bigint,
    rows: KotTempTran[],
    x: Record<string, unknown>,
    exclusive: boolean,
    customer: Parameters<typeof priceKotCoupon>[5],
  ) {
    if (x.couponCode && (x.billBuster || rows.some(row => row.coupon_id)))
      throw new Error("Coupon cannot be combined with another offer.");
    const coupon = x.couponCode
      ? await priceKotCoupon(db, clientId, str(x.couponCode), rows, exclusive, customer)
      : null;
    const billBuster = x.billBuster
      ? await applyKotBillBuster(db, clientId, rows, x.billBuster as BillBusterSelection, exclusive)
      : null;
    const lines = coupon?.lines ?? billBuster?.lines ?? rows;
    const subtotal = lines.reduce((sum, row) => sum + Number(row.amount), 0);
    const discount = lines.reduce((sum, row) => sum + Number(row.discount_amount), 0);
    const tax = lines.reduce((sum, row) => sum + Number(row.gst_amount), 0);
    const gross = Math.round((subtotal - discount + (exclusive ? tax : 0) +
      num(x.additionalCharges) + num(x.roundOffValue)) * 1000) / 1000;
    return { coupon, billBuster, lines, subtotal, discount, tax, gross };
  }

  private async save(a: Account, x: Record<string, unknown>, table: boolean) {
    return this.p.$transaction(
      async (t) => {
        const config = table ? null : await sessionPrinting(t, a.client.id);
        const direct = readPrinting(config?.raw);
        const directWaiter = !table && x.waiterId != null ? await findActiveWaiter(t, a.client.id, big(x.waiterId)) : null;
        if (!table && x.waiterId != null && !directWaiter) throw new Error("Invalid waiter.");
        const autoKot = direct?.direct === 'kot' && !config?.disabled;
        if (table || autoKot) await lockDining(t, a.client.id);
        let rows = await t.kotTempTran.findMany({
          where: { client_id: a.client.id, user_id: a.user.id },
          orderBy: { id: "asc" },
        });
        if (!rows.length && !x.complimentary)
          throw new Error("No KOT bill items found.");
        let session = null;
        let tablePrinting: string | null = null;
        if (table) {
          session = await t.tableSessions.findFirst({
            where: {
              id: big(x.tableSessionId),
              client_id: a.client.id,
              session_status: 1,
              checkout_time: null,
            },
          });
          if (!session) throw new Error("Table session not found.");
          if (rows.some((row) => row.table_session_id !== session!.id))
            throw new Error("Bill items belong to a different table session.");
          const tickets = await t.kotMast.findMany({
            where: {
              client_id: a.client.id,
              table_session_id: session.id,
              kot_status: { not: 5 },
            },
            select: { id: true, printing: true },
            orderBy: {id: "asc"},
          });
          tablePrinting = tickets[0]?.printing ?? null;
          const lines = await t.kotTran.findMany({
            where: {
              client_id: a.client.id,
              kot_id: { in: tickets.map((k) => k.id) },
              item_status: { not: 5 },
            },
          });
          const billLineKey = (line: {
            product_id: bigint;
            variant_id: bigint;
            qty: unknown;
            price: unknown;
            combo_snapshot?: unknown;
          }) =>
            [
              line.product_id,
              line.variant_id,
              Number(line.qty).toFixed(2),
              Number(line.price).toFixed(2),
              selectionKey(snapshot(line.combo_snapshot)?.selection),
            ].join(":");
          const savedKeys = rows.map(billLineKey).sort(),
            currentKeys = lines.map(billLineKey).sort();
          if (
            savedKeys.length !== currentKeys.length ||
            savedKeys.some((key, index) => key !== currentKeys[index])
          )
            throw new Error("Bill items changed; refresh the table and retry.");
        } else if (rows.some((row) => row.table_session_id != null)) {
          throw new Error("Bill items belong to a table session.");
        }
        const payments = x.payment as Array<{
            paymentModeId: number;
            amount: number;
          }>,
          modes = await t.paymentModes.findMany({
            where: {
              client_id: a.client.id,
              id: { in: payments.map((v) => BigInt(v.paymentModeId)) },
              status: 1,
              trash: 0,
            },
          });
        if (modes.length !== new Set(payments.map((v) => v.paymentModeId)).size)
          throw new Error("Invalid payment mode.");
        const customer = table ? session!.customer_id : opt(x.customerId);
        const customerPricing = customer
          ? await this.activeCustomer(t, a.client.id, customer)
          : null;
        const legacyCouponIds = [...new Set(rows.flatMap(row => row.coupon_id ? [row.coupon_id] : []))];
        if (legacyCouponIds.length) {
          const restrictedCoupons = await t.coupons.findMany({
            where: { client_id: a.client.id, id: { in: legacyCouponIds } },
            select: { customer_eligibility: true },
          });
          for (const coupon of restrictedCoupons) {
            assertCouponEligibility(coupon.customer_eligibility, customerPricing);
          }
        }
        const settings = await t.billingSettings.findFirst({
          where: { client_id: a.client.id },
        });
        const offerRows = await this.priceCustomerCart(
          t, a.client.id, rows, settings, customerPricing?.vip ?? false, a,
        );
        const productGifts = offerRows.flatMap((row) =>
          row.productOfferGift ? [row.productOfferGift] : [],
        );
        const expectedGifts = x.productOfferGifts as
          | typeof productGifts
          | undefined;
        if (expectedGifts) {
          const giftKeys = (gifts: typeof productGifts) =>
            gifts
              .map(
                ({ productId, variantId, freeQty }) =>
                  `${productId}:${variantId}:${freeQty}`,
              )
              .sort();
          if (
            JSON.stringify(giftKeys(expectedGifts)) !==
            JSON.stringify(giftKeys(productGifts))
          ) {
            throw new Error(
              "Bill totals changed; the free product offer changed. Refresh and retry.",
            );
          }
        }
        rows = offerRows;
        if (
          x.applyCustomerDiscount &&
          !x.couponCode &&
          !x.complimentary &&
          !x.billBuster
        ) {
          const priced = await this.customerDiscount(
            t,
            a.client.id,
            rows,
            customerPricing?.percentage ?? 0,
            settings?.exclusive_gst_billing === 1,
          );
          rows = priced.lines;
        }
        const charges = num(x.additionalCharges), roundOff = num(x.roundOffValue);
        const { coupon, billBuster, lines, subtotal, discount: savedDiscount, tax: savedTax, gross } =
          await this.priceCheckoutOffers(t, a.client.id, rows, x, settings?.exclusive_gst_billing === 1, customerPricing);
        if (x.complimentary && Math.abs(roundOff) > 0.005)
          throw new Error("Invalid round-off for complimentary checkout.");
        const complimentary = x.complimentary
          ? await applyComplimentary(
              t,
              a.client.id,
              await complimentaryOffers(
                t,
                a.client.id,
                lines,
                table ? 1 : num(x.billType),
                cents(gross),
                settings?.exclusive_gst_billing === 1,
              ),
              x.complimentary as ComplimentarySelection,
            )
          : null;
        const gift = complimentary?.addedItem;
        const gifts = [
          ...productGifts,
          ...(billBuster?.gifts ?? []),
          ...(gift ? [{ ...gift, freeQty: gift.quantity }] : []),
        ];
        const billWaiterId = session ? session.waiter_id ?? a.user.id : directWaiter?.id ?? null;
        const billedRows = [
          ...lines,
          ...gifts.map((item) => ({
            product_id: BigInt(item.productId),
            variant_id: BigInt(item.variantId),
            combo_snapshot: null,
            qty: item.freeQty,
            price: 0,
            waiter_id: billWaiterId,
            discount_percentage: 0,
            discount_amount: 0,
            gst_percentage: 0,
            gst_amount: 0,
          })),
        ];
        const total = complimentary || billBuster
          ? (cents(gross) - cents(complimentary?.amount ?? 0)) / 100
          : gross;
        if (total < 0) throw new Error("Complimentary exceeds the remaining bill amount.");
        if (!billedRows.length) throw new Error("No KOT bill items found.");
        if (!payments.length && (!(complimentary || billBuster || coupon) || Math.abs(total) > 0.005))
          throw new Error("Payment is required.");
        if (Math.abs(num(x.totalAmount) - total) > 0.011)
          throw new Error("Bill totals changed; refresh and retry.");
        const paid = payments.reduce((sum, payment) => sum + payment.amount, 0);
        if (table ? cents(paid) !== cents(total) : Math.abs(paid - total) > 0.011)
          throw new Error("Payment total must equal bill total.");
        const now = new Date();
        if (await t.dayCloseDetails.findFirst({where:{client_id:a.client.id,day_close_date:range(now)}}))
          throw new Error('Day is already closed.');
        const last = await t.kotBillMast.findFirst({
            where: {
              client_id: a.client.id,
              ...(settings?.reset_bill_no_after_day_close === 1
                ? { bill_date: range(now) }
                : {}),
            },
            orderBy: { id: "desc" },
          }),
          billNo = String(Number(last?.bill_no ?? 0) + 1);
        const master = await t.kotBillMast.create({
          data: {
            client_id: a.client.id,
            user_id: a.user.id,
            bill_no: billNo,
            bill_date: now,
            bill_type: table ? 0 : x.delivery ? 3 : num(x.billType),
            table_session_id: session?.id ?? null,
            table_id: session?.table_id ?? null,
            waiter_id: billWaiterId,
            customer_id: customer,
            subtotal,
            discount_percentage: subtotal
              ? (savedDiscount * 100) / subtotal
              : 0,
            discount: savedDiscount,
            tax: savedTax,
            additional_charges: charges,
            round_off_value: roundOff,
            grand_total: total,
            coupon_id:
              coupon?.id ?? rows.find((r) => r.coupon_id)?.coupon_id ?? 0n,
            bill_mode: num(x.billMode, 1),
            created_by: a.user.id,
            created_at: now,
            updated_at: now,
          },
        });
        await t.kotBillTran.createMany({
          data: billedRows.map((r) => ({
            client_id: a.client.id,
            user_id: a.user.id,
            bill_no: billNo,
            bill_date: now,
            product_id: r.product_id,
            variant_id: r.variant_id,
            ...comboData(r.combo_snapshot),
            qty: r.qty,
            price: r.price,
            waiter_id: billWaiterId,
            discount_percentage: r.discount_percentage,
            discount_amount: r.discount_amount,
            gst_percentage: r.gst_percentage,
            gst_amount: r.gst_amount,
            created_at: now,
            updated_at: now,
          })),
        });
        if (payments.length)
          await t.kotBillPayments.createMany({
            data: payments.map((v) => ({
              client_id: a.client.id,
              bill_no: billNo,
              bill_date: now,
              payment_mode_id: BigInt(v.paymentModeId),
              amount: v.amount,
              user_id: a.user.id,
              created_at: now,
              updated_at: now,
            })),
          });
        const inventory = stockRows(billedRows);
        for (const r of inventory) {
          if (
            !(await decrementVariantStock(t, {
              clientId: a.client.id,
              productId: r.product_id,
              variantId: r.variant_id,
              quantity: Number(r.qty),
              allowNegative: r.component || (settings?.allow_negative_inventory ?? 1) === 1,
              userId: a.user.id,
            }))
          )
            throw new Error("Insufficient stock.");
        }
        await syncProductQoh(
          t,
          a.client.id,
          inventory.map((r) => r.product_id),
        );
        await t.kotTempTran.deleteMany({
          where: { client_id: a.client.id, user_id: a.user.id },
        });
        if (session) {
          await t.tableSessions.update({
            where: { id: session.id },
            data: {
              session_status: 2,
              ...(session.dining_policy
                ? {}
                : { dining_policy: defaultDiningPolicy }),
              checkout_time: now,
              bill_no: billNo,
              bill_date: now,
              updated_by: a.user.id,
              updated_at: now,
            },
          });
          await t.kotMast.updateMany({
            where: {
              client_id: a.client.id,
              table_session_id: session.id,
              kot_status: { not: 5 },
            },
            data: { kot_status: 4, updated_by: a.user.id, updated_at: now },
          });
        }
        const benefits = [
          coupon && `coupon #${coupon.id}, amount ${coupon.discountAmount.toFixed(2)}`,
          billBuster && `Bill Buster #${(x.billBuster as BillBusterSelection).schemeId}, amount ${billBuster.amount.toFixed(2)}`,
          complimentary && `complimentary rule #${complimentary.id} (${complimentary.name}), amount ${complimentary.amount.toFixed(2)}, ${complimentary.type === "bill" ? "whole bill" : "item qty " + (x.complimentary as ComplimentarySelection).quantity}`,
        ].filter(Boolean);
        const message = `KOT bill ${billNo} saved` + (benefits.length ? " with " + benefits.join(" and ") : "");
        await t.audits.create({ data: audit(a, "add", message, now) });
        const printing = table
          ? readPrinting(tablePrinting)
          : direct;
        let output = {};
        const label = (x.delivery ? 'Delivery' : x.billType === 1 ? 'Dine In' : 'Take Away') + ' #' + billNo;
        // Keep non-kitchen products on the customer bill only.
        const excluded = autoKot || direct?.direct === 'kitchen'
          ? new Set(await disabledKotProducts(t, a.client.id, billedRows.map(row => row.product_id)))
          : null;
        const kitchenRows = excluded ? billedRows.filter(row => !excluded.has(row.product_id)) : [];
        if (autoKot && kitchenRows.length) {
          const day = businessCalendarDay(now);
          const last = await t.kotMast.findFirst({
            where:{client_id:a.client.id,kot_date:day},orderBy:{id:'desc'},
          });
          const kot = await t.kotMast.create({data:{
            client_id:a.client.id, direct_bill_id:master.id, printing:config!.raw, waiter_id:billWaiterId,
            kot_date:day, kot_no:String(Number(last?.kot_no ?? 0)+1),
            remarks:label, created_by:a.user.id, updated_by:a.user.id,
            created_at:now, updated_at:now,
          }});
          await t.kotTran.createMany({data:kitchenRows.map(row => ({
            client_id:a.client.id, kot_id:kot.id, product_id:row.product_id,
            variant_id:row.variant_id, ...comboData(row.combo_snapshot), qty:row.qty, price:row.price,
            amount:Number(row.qty)*Number(row.price), created_at:now, updated_at:now,
          }))});
          output = await orderPrint(t, kot);
        } else if (direct?.direct === 'kitchen' && kitchenRows.length) {
          output = {printEvent:{printing:direct,kind:'direct',tableName:label,waiterName:directWaiter?.name ?? null,
            kot:{kotNo:billNo,createdAt:now,items:await printLines(t,a.client.id,kitchenRows)}}};
        }
        return { ...output, ...(printing ? {printing} : {}), id: master.id, billNumber: billNo, billDate: now, total,
          taxBreakup: kotTaxBreakup(billedRows, settings?.exclusive_gst_billing === 1),
        };
      },
      { isolationLevel: "Serializable" },
    );
  }
  async execute(
    o: AdvancedKotOperation,
    a: Account,
    x: Record<string, unknown>,
  ): Promise<unknown> {
    const c = a.client.id,
      u = a.user.id;
    if (o === "getKotDayCloseReport" && x.statusOnly) {
      const status = await restaurantDayStatus(this.p, c);
      const session = status.pendingDate && x.settlementSessionId
        ? await this.p.tableSessions.findFirst({
            where: {client_id:c, id:big(x.settlementSessionId), session_status:1, checkout_time:null},
            select:{checkin_time:true},
          }) : null;
      return {...status, canSettle: !!session?.checkin_time && businessDateText(session.checkin_time) === status.pendingDate};
    }
    if (dayCloseBlocked.has(o)) {
      const status = await restaurantDayStatus(this.p,c);
      // Existing tables need a way to pay before their business day can close.
      if (status.pendingDate && (o === "addToTemp" || o === "saveTableBill")) {
        const session = await this.p.tableSessions.findFirst({
          where:{client_id:c, session_status:1,checkout_time:null,
            ...(x.tableSessionId ? {id:big(x.tableSessionId)} : {table_id:big(x.tableId)})},
          select:{checkin_time:true},
        });
        requireOpenDay(status, session?.checkin_time);
      } else requireOpenDay(status);
    }
    switch (o) {
      case "addMoreItems":
        return this.p.$transaction(
          async (t) => {
            await lockDining(t, c);
            const s = await t.tableSessions.findFirst({
              where: {
                id: big(x.tableSessionId),
                client_id: c,
                session_status: 1,
                checkout_time: null,
              },
            });
            if (!s) throw new Error("Table session not found.");
            // Omission preserves the table assignment. Clearing resets it to the signed-in user.
            const waiterId = x.waiterId === undefined ? s.waiter_id ?? u : x.waiterId === null ? u : big(x.waiterId);
            if (x.waiterId != null && waiterId !== u && !(await findActiveWaiter(t, c, waiterId)))
              throw new Error("Invalid waiter.");
            if (waiterId !== s.waiter_id) {
              await t.tableSessions.updateMany({
                where: { id: s.id, client_id: c },
                data: {
                  waiter_id: waiterId,
                  updated_by: u,
                  updated_at: new Date(),
                },
              });
            }
            const items = x.items as Array<{
                productId: number;
                variantId: number;
                qty: number;
                price: number;
                combo?: Selection;
                remarks?: string | null;
              }>,
              keys = items.map((i) => `${i.productId}:${i.variantId}:${selectionKey(i.combo)}`);
            if (new Set(keys).size !== keys.length)
              throw new Error("Duplicate products are not allowed.");
            if ((await disabledKotProducts(t, c, items.map(item => BigInt(item.productId)))).length)
              throw new Error("KOT is disabled for a selected product. Remove it or use POS Billing.");
            const products = await t.products.findMany({
                where: {
                  client_id: c,
                  id: { in: items.map((i) => BigInt(i.productId)) },
                  status: 1,
                  trash: 0,
                },
              }),
              variants = await t.productVariants.findMany({
                where: {
                  client_id: c,
                  id: { in: items.map((i) => BigInt(i.variantId)) },
                  status: 1,
                  trash: 0,
                },
              });
            if (
              products.length !== new Set(items.map((i) => i.productId)).size ||
              variants.length !== new Set(items.map((i) => i.variantId)).size ||
              items.some(
                (i) =>
                  variants.find((v) => v.id === BigInt(i.variantId))
                    ?.product_id !== BigInt(i.productId),
              )
            )
              throw new Error("Invalid product or variant.");
            const definitions = await menuCombos(t, c, variants);
            const config = await sessionPrinting(t, c, s.id);
            if (config.disabled) throw new Error("KOT orders are disabled.");
            const now = new Date(),
              kotDate = businessCalendarDay(now),
              last = await t.kotMast.findFirst({
                where: { client_id: c, kot_date: kotDate },
                orderBy: { id: "desc" },
              }),
              kot = await t.kotMast.create({
                data: {
                  client_id: c,
                  kot_no: String(Number(last?.kot_no ?? 0) + 1),
                  printing: config.raw,
                  kot_date: kotDate,
                  table_session_id: s.id,
                  table_id: s.table_id,
                  waiter_id: waiterId ?? null,
                  remarks: typeof x.remarks === "string" ? x.remarks : null,
                  created_by: u,
                  updated_by: u,
                  created_at: now,
                  updated_at: now,
                },
              });
            await t.kotTran.createMany({
              data: items.map((i) => {
                const v = variants.find((v) => v.id === BigInt(i.variantId))!;
                const combo = resolveLine(definitions.get(v.id), i.combo, i.qty, products.find(p => p.id === v.product_id), v.dine_in_price);
                const price = combo?.price ?? v.dine_in_price;
                return {
                  client_id: c,
                  kot_id: kot.id,
                  product_id: BigInt(i.productId),
                  variant_id: v.id,
                  qty: i.qty,
                  ...comboData(combo),
                  price,
                  amount: i.qty * price,
                  remarks: i.remarks ?? null,
                  created_at: now,
                  updated_at: now,
                };
              }),
            });
            return { id: kot.id, kotNumber: kot.kot_no, ...await orderPrint(t, kot) };
          },
          { isolationLevel: "Serializable" },
        );
      case "updateKotItemPreparing":
      case "updateKotItemReady":
      case "updateKotItemServed":
      case "cancelKotItem": {
        const status =
          o === "updateKotItemPreparing"
            ? 2
            : o === "updateKotItemReady"
              ? 3
              : o === "updateKotItemServed"
                ? 4
                : 5;
        const kotId = big(x.kotId);
        return this.p.$transaction(
          async (t) => {
            if (status === 5) await lockDining(t, c);
            const kotWhere = { id: kotId, client_id: c };
            const lineWhere = {
              id: big(x.kotTranId),
              kot_id: kotId,
              client_id: c,
            };
            const kot = await t.kotMast.findFirst({ where: kotWhere });
            const line = await t.kotTran.findFirst({ where: lineWhere });
            if (!kot || !line) throw new Error("KOT item not found.");
            if (line.item_status === status) return { status };
            const canChange =
              status === 5
                ? line.item_status < 4
                : line.item_status === status - 1;
            if (!canChange)
              throw new Error(
                "KOT item status changed. Refresh and try again.",
              );
            const now = new Date();
            await t.kotTran.update({
              where: { id: line.id },
              data: { item_status: status, updated_at: now },
            });
            const lines = await t.kotTran.findMany({
              where: { kot_id: kotId, client_id: c },
              select: { item_status: true },
            });
            const activeStatuses = lines
              .map((item) => item.item_status)
              .filter((value) => value !== 5);
            let kotStatus = 5;
            if (activeStatuses.length) {
              const earliest = Math.min(...activeStatuses);
              kotStatus =
                earliest === 1 && activeStatuses.some((value) => value > 1)
                  ? 2
                  : earliest;
            }
            await t.kotMast.update({
              where: { id: kotId },
              data: { kot_status: kotStatus, updated_by: u, updated_at: now },
            });
            if (status !== 5) return { status };
            const closedSession = kotStatus === 5 && kot.table_session_id != null && kot.direct_bill_id == null
              ? await closeCancelledSession(t, c, kot.table_session_id, u, now)
              : null;
            return {
              status,
              ...(closedSession ? { closedSession } : {}),
              ...await orderPrint(t, kot, [line.id]),
            };
          },
          { isolationLevel: "Serializable" },
        );
      }
      case "addToTemp":
        return this.p.$transaction(async (t) => {
          if (x.tableSessionId !== undefined) await lockDining(t, c);
          const table = await t.tables.findFirst({
            where: { id: big(x.tableId), client_id: c },
          });
          if (!table) throw new Error("Table not found.");
          const s = await t.tableSessions.findFirst({
            where: {
              table_id: table.id,
              ...(x.tableSessionId !== undefined
                ? { id: big(x.tableSessionId) }
                : {}),
              client_id: c,
              session_status: 1,
              checkout_time: null,
            },
          });
          if (!s) throw new Error("Table session not found.");
          const kots = await t.kotMast.findMany({
              where: {
                client_id: c,
                table_session_id: s.id,
                kot_status: { not: 5 },
              },
            }),
            lines = await t.kotTran.findMany({
              where: {
                client_id: c,
                kot_id: { in: kots.map((k) => k.id) },
                item_status: { not: 5 },
              },
            });
          await t.kotTempTran.deleteMany({
            where: { client_id: c, user_id: u },
          });
          const products = await t.products.findMany({
              where: {
                client_id: c,
                id: { in: lines.map((l) => l.product_id) },
              },
            }),
            taxes = await t.taxes.findMany({
              where: {
                client_id: c,
                id: { in: products.map((p) => p.tax_id) },
              },
            }),
            pm = new Map(products.map((p) => [p.id, p])),
            tm = new Map(taxes.map((v) => [v.id, v]));
          const settings = await t.billingSettings.findFirst({
              where: { client_id: c },
            }),
            now = new Date();
          await t.kotTempTran.createMany({
            data: lines.map((l) => {
              const tax = Number(
                  tm.get(pm.get(l.product_id)!.tax_id)?.tax_percent ?? 0,
                ),
                amount = Number(l.qty) * Number(l.price);
              return {
                client_id: c,
                user_id: u,
                waiter_id: s.waiter_id,
                table_session_id: s.id,
                customer_id: s.customer_id,
                product_id: l.product_id,
                variant_id: l.variant_id,
                ...comboData(l.combo_snapshot),
                qty: l.qty,
                price: l.price,
                amount,
                gst_percentage: tax,
                gst_amount:
                  settings?.exclusive_gst_billing === 1
                    ? (amount * tax) / 100
                    : (amount * tax) / (100 + tax),
                created_at: now,
                updated_at: now,
              };
            }),
          });
          return { items: lines.length, tableSessionId: s.id };
        });
      case "getKotTempBillItems": {
        const rows = await this.temp(a);
        if (!rows.length) return rows;
        const [maxDiscountPercentage, controls, products, variants, settings] = await Promise.all([
          manualDiscountLimit(this.p, a),
          this.p.productControls.findMany({
            where: { client_id: c, product_id: { in: rows.map(row => row.product_id) }, allow_discount: 1 },
            select: { product_id: true },
          }),
          this.p.products.findMany({
            where: {
              client_id: c,
              id: { in: rows.map((row) => row.product_id) },
            },
            select: { id: true, product_full_name: true, dietary_type: true, category_id: true },
          }),
          this.p.productVariants.findMany({
            where: {
              client_id: c,
              id: { in: rows.map((row) => row.variant_id) },
            },
            select: { id: true, pack_size: true },
          }),
          this.p.billingSettings.findFirst({ where: { client_id: c } }),
        ]);
        const discountable = new Set(controls.map(row => row.product_id));
        const productById = new Map(
          products.map((product) => [product.id, product]),
        );
        const variantById = new Map(
          variants.map((variant) => [variant.id, variant]),
        );
        return (await this.priceCart(a, rows, settings, opt(x.customerId))).map(
          (row) => ({
            ...row,
            maxDiscountPercentage,
            manualDiscountAllowed: discountable.has(row.product_id),
            productName:
              productById.get(row.product_id)?.product_full_name ?? null,
            categoryId: Number(productById.get(row.product_id)?.category_id ?? 0) || null,
            dietaryType:
              productById.get(row.product_id)?.dietary_type ?? "not_applicable",
            packSize: variantById.get(row.variant_id)?.pack_size ?? null,
          }),
        );
      }
      case "getKotCustomerDiscount": {
        const customerId = big(x.customerId);
        const sessionId = opt(x.tableSessionId);
        if (
          sessionId &&
          !(await this.p.tableSessions.findFirst({
            where: {
              id: sessionId,
              client_id: c,
              customer_id: customerId,
              session_status: 1,
              checkout_time: null,
            },
            select: { id: true },
          }))
        )
          throw new Error(
            "Table customer changed; reload the table and retry.",
          );
        const [{ percentage, vip }, settings, rows] = await Promise.all([
          this.activeCustomer(this.p, c, customerId),
          this.p.billingSettings.findFirst({ where: { client_id: c } }),
          this.temp(a),
        ]);
        const offerRows = await this.priceCustomerCart(
          this.p, c, rows.filter((row) => row.table_session_id === sessionId), settings, vip,
        );
        const priced = await this.customerDiscount(
          this.p,
          c,
          offerRows,
          percentage,
          settings?.exclusive_gst_billing === 1,
        );
        const happyHourAmount =
          priced.lines.reduce(
            (sum, row) => sum + cents(row.happyHourSavings ?? 0),
            0,
          ) / 100;
        const productOfferAmount =
          priced.lines.reduce(
            (sum, row) => sum + cents(row.productOfferSavings ?? 0),
            0,
          ) / 100;
        const groupDiscountAmount =
          priced.lines.reduce(
            (sum, row) => sum + cents(row.groupDiscountSavings ?? 0),
            0,
          ) / 100;
        return {
          percentage,
          amount: priced.amount,
          customerAmount: priced.customerAmount,
          ...(happyHourAmount > 0 ? { happyHourAmount } : {}),
          ...(productOfferAmount > 0 ? { productOfferAmount } : {}),
          ...(groupDiscountAmount > 0 ? { groupDiscountAmount } : {}),
          lines: priced.lines.map((row) => ({
            id: String(row.id),
            discount: Number(row.discount_amount),
            tax: Number(row.gst_amount),
          })),
        };
      }
      case "getKotBillBusters": {
        const session = opt(x.tableSessionId);
        const settings = await this.p.billingSettings.findFirst({
          where: { client_id: c },
        });
        const rows = await this.priceCart(
          a,
          (await this.temp(a)).filter(
            (row) => (row.table_session_id ?? null) === session,
          ),
          settings,
          opt(x.customerId),
        );
        if (!x.billBuster) return kotBillBusterOffers(this.p, c, rows);
        const result = await applyKotBillBuster(
          this.p,
          c,
          rows,
          x.billBuster as BillBusterSelection,
          settings?.exclusive_gst_billing === 1,
        );
        return {
          ...result,
          lines: result.lines.map((row) => ({
            id: String(row.id),
            discount: Number(row.discount_amount),
            tax: Number(row.gst_amount),
          })),
        };
      }
      case "getKotComplimentary":
      case "applyCoupon": {
        if (o === "getKotComplimentary" || x.checkout === true) {
          const session = opt(x.tableSessionId);
          const settings = await this.p.billingSettings.findFirst({
            where: { client_id: c },
          });
          const cart = (await this.temp(a)).filter(
            (row) => (row.table_session_id ?? null) === session,
          );
          const table = session && cart.length ? await this.p.tableSessions.findFirst({
            where: { id: session, client_id: c, session_status: 1, checkout_time: null },
            select: { customer_id: true },
          }) : null;
          if (session && cart.length && !table) throw new Error("Table session not found.");
          const customerId = session ? table?.customer_id : opt(x.customerId);
          const customer = customerId ? await this.activeCustomer(this.p, c, customerId) : null;
          const rows = await this.priceCustomerCart(this.p, c, cart, settings, customer?.vip ?? false);
          if (o === "getKotComplimentary") {
            const exclusiveTax = settings?.exclusive_gst_billing === 1;
            const { lines, gross } = await this.priceCheckoutOffers(this.p, c, rows, x, exclusiveTax, customer);
            const offers = await complimentaryOffers(
              this.p, c, lines,
              session ? 1 : num(x.billType), cents(gross), exclusiveTax,
            );
            return x.complimentary
              ? applyComplimentary(this.p, c, offers, x.complimentary as ComplimentarySelection)
              : offers;
          }
          if (x.list === true)
            return listKotCoupons(
              this.p,
              c,
              rows.some((row) => row.coupon_id) ? [] : rows,
              str(x.searchStr),
              num(x.page, 1),
              customer,
            );
          if (rows.some((row) => row.coupon_id))
            throw new Error("Coupon is already applied to this bill.");
          const coupon = await priceKotCoupon(
            this.p,
            c,
            str(x.couponCode),
            rows,
            settings?.exclusive_gst_billing === 1,
            customer,
          );
          return {
            id: coupon.id,
            code: coupon.code,
            discountAmount: coupon.discountAmount,
            lines: coupon.lines.map((row) => ({
              id: String(row.id),
              discount: row.discount_amount,
              tax: row.gst_amount,
            })),
          };
        }
        const coupon = await findKotCoupon(
          this.p,
          c,
          str(x.couponCode),
          num(x.totalAmount),
          async () => {
            const id = opt(x.customerId);
            return id ? this.activeCustomer(this.p, c, id) : null;
          },
        );
        return {
          id: coupon.id,
          discountAmount: coupon.discountAmount,
          discountPercentage: num(x.totalAmount)
            ? (coupon.discountAmount * 100) / num(x.totalAmount)
            : 0,
        };
      }
      case "applyKotItemDiscount":
      case "applyBillDiscount":
        return this.p.$transaction(
          async (t) => {
            const lineId = opt(x.lineId);
            if (o === "applyKotItemDiscount" && !lineId)
              throw new Error("Invalid selected bill item.");
            const rows = await t.kotTempTran.findMany({
              where: {
                client_id: c,
                user_id: u,
                ...(x.tableSessionId !== undefined
                  ? { table_session_id: opt(x.tableSessionId) }
                  : {}),
              },
              orderBy: { id: "asc" },
            });
            const selected = lineId
              ? rows.find((row) => row.id === lineId)
              : null;
            if (lineId && !selected)
              throw new Error(
                "No KOT bill item found. Refresh the cart and try again.",
              );
            if (!rows.length) throw new Error("No KOT bill items found.");
            const couponId = opt(x.couponId);
            const today = businessCalendarDay();
            if (couponId) {
              const coupon = await t.coupons.findFirst({
                where: {
                  id: couponId,
                  client_id: c,
                  status: 1,
                  from_date: { lte: today },
                  to_date: { gte: today },
                },
              });
              if (!coupon) throw new Error("Invalid coupon.");
              if (coupon.customer_eligibility != null) {
                const tableRow = rows.find(row => row.table_session_id != null);
                const customerId = tableRow ? tableRow.customer_id : opt(x.customerId);
                const customer = customerId ? await this.activeCustomer(t, c, customerId) : null;
                assertCouponEligibility(coupon.customer_eligibility, customer);
              }
            }
            if (!couponId && rows.some((row) => row.coupon_id))
              throw new Error(
                "Discount cannot be changed while a legacy coupon is applied.",
              );
            const removing =
              x.discountPercentage === 0 || x.discountAmount === 0;
            const priorBill =
              rows
                .map((row) => discountComponents(row.discount_components)?.bill)
                .find(Boolean) ?? null;
            const allowedProducts =
              ((!removing || (selected && priorBill)) && !couponId) || (couponId && rows.some(r => r.combo_snapshot))
                ? new Set(
                    (
                      await t.productControls.findMany({
                        where: {
                          client_id: c,
                          product_id: {
                            in: [...new Set(rows.map((row) => row.product_id))],
                          },
                          allow_discount: 1,
                        },
                        select: { product_id: true },
                      })
                    ).map((row) => row.product_id),
                  )
                : null;
            const draft = rows.map((row) => {
              const gross = cents(Number(row.amount));
              const previous = discountComponents(row.discount_components);
              const item = couponId
                ? 0
                : cents(
                    previous?.itemAmount ?? Number(row.discount_amount ?? 0),
                  );
              return {
                row,
                gross,
                item: Math.min(item, gross),
                itemPercentage: previous?.itemPercentage ?? null,
                allowed:
                  !allowedProducts || (!!couponId && !row.combo_snapshot) || allowedProducts.has(row.product_id),
              };
            });
            const scope = draft.filter(
              (line) =>
                line.allowed && (!selected || line.row.id === selected.id),
            );
            if (!removing && !scope.length)
              throw new Error(
                lineId
                  ? "Discount is not applicable for this item."
                  : "Discount is not applicable for the items in this bill.",
              );
            const subtotal = scope.reduce(
              (total, line) => total + line.gross - (selected ? 0 : line.item),
              0,
            );
            const discount = Math.round(
              x.discountPercentage === undefined
                ? num(x.discountAmount) * 100
                : (subtotal * num(x.discountPercentage)) / 100,
            );
            if (discount > subtotal)
              throw new Error(
                lineId
                  ? "Discount exceeds the item amount."
                  : "Discount exceeds the subtotal of discountable items.",
              );
            const target =
              selected && draft.find((line) => line.row.id === selected.id);
            if (target) {
              target.item = discount;
              target.itemPercentage =
                x.discountPercentage === undefined || removing
                  ? null
                  : num(x.discountPercentage);
            }
            const bill: BillDiscount | null = selected
              ? priorBill
              : removing
                ? null
                : x.discountPercentage === undefined
                  ? { amount: num(x.discountAmount) }
                  : { percentage: num(x.discountPercentage) };
            const remaining = draft.reduce(
              (sum, line) => sum + (line.allowed ? line.gross - line.item : 0),
              0,
            );
            const billDiscount = !bill
              ? 0
              : "percentage" in bill
                ? Math.round((remaining * bill.percentage) / 100)
                : Math.min(remaining, cents(bill.amount));
            const updates =
              selected && !bill
                ? draft.filter((line) => line.row.id === selected.id)
                : draft;
            let billed = 0;
            let allocated = 0;
            const priced = updates.map((line) => {
              billed += line.allowed ? line.gross - line.item : 0;
              const next = remaining
                ? Math.round((billDiscount * billed) / remaining)
                : 0;
              const combined = line.item + next - allocated;
              allocated = next;
              return { ...line, combined };
            });
            const componentsFor = (line: (typeof priced)[number]) => ({
              itemAmount: line.item / 100,
              ...(line.itemPercentage == null
                ? {}
                : { itemPercentage: line.itemPercentage }),
              bill: line.allowed ? bill : null,
            });
            const settings = await t.billingSettings.findFirst({
              where: { client_id: c },
            });
            if (discount > 0 && !couponId) {
              const limit = await manualDiscountLimit(t, a);
              if (limit !== null) {
                if (limit === 0 || num(x.discountPercentage) > limit) throw discountLimitError(limit);
                const tableRow = rows.find(
                  (row) => row.table_session_id != null,
                );
                const customerId = tableRow
                  ? tableRow.customer_id
                  : opt(x.customerId);
                const vip = customerId
                  ? (await this.activeCustomer(t, c, customerId)).vip
                  : false;
                const repriced = vip
                  ? await this.vipRows(
                      t,
                      c,
                      priced.map((line) => ({
                        ...line.row,
                        discount_amount: new Prisma.Decimal(
                          line.combined / 100,
                        ),
                        discount_components: componentsFor(line),
                      })),
                      settings?.exclusive_gst_billing === 1,
                      true,
                    )
                  : null;
                const exceeds = repriced
                  ? repriced.some(
                      (row) =>
                        cents(Number(row.discount_amount)) -
                          (cents(Number(row.amount)) * limit) / 100 >
                        1,
                    )
                  : discount > Math.round(subtotal * limit / 100) ||
                    priced.some(
                      (line) => line.combined - (line.gross * limit) / 100 > 1,
                    );
                if (exceeds) throw discountLimitError(limit);
              }
            }
            const now = new Date();
            for (const line of priced) {
              const { row, combined, allowed } = line;
              if (
                !selected &&
                !allowed &&
                !discountComponents(row.discount_components)?.bill
              )
                continue;
              const lineDiscount = combined / 100;
              const taxRate = Number(row.gst_percentage);
              const taxable = Number(row.amount) - lineDiscount;
              const divisor =
                settings?.exclusive_gst_billing === 1 ? 100 : 100 + taxRate;
              const gstAmount =
                Math.round((taxable * taxRate * 100) / divisor) / 100;
              await t.kotTempTran.update({
                where: { id: row.id },
                data: {
                  discount_percentage: Number(row.amount)
                    ? (lineDiscount * 100) / Number(row.amount)
                    : 0,
                  discount_amount: lineDiscount,
                  discount_components: couponId
                    ? Prisma.DbNull
                    : componentsFor(line),
                  gst_amount: gstAmount,
                  coupon_id: couponId,
                  updated_at: now,
                },
              });
            }
            return { discount: discount / 100 };
          },
          { isolationLevel: "Serializable" },
        );
      case "saveTableBill":
        return this.save(a, x, true);
      case "addDirectBillItem": {
        const productId = big(x.productId),
          variantId = big(x.variantId);
        const where = {
          client_id: c,
          user_id: u,
          table_session_id: null,
          product_id: productId,
          variant_id: variantId,
          ...(x.lineId ? { id: big(x.lineId) } : {}),
        };
        const selection = x.combo as Selection | undefined;
        if (selection && !x.lineId && num(x.qty) === 0) throw new Error("Invalid combo line.");
        if (x.replaceQuantity === true && num(x.qty) === 0) {
          return {
            deleted: (await this.p.kotTempTran.deleteMany({ where: x.lineId ? where : { ...where, combo_snapshot: { equals: Prisma.DbNull } } })).count,
          };
        }
        const found = await this.product(c, productId, variantId);
        if (!found) throw new Error("Invalid product or variant.");
        const current = x.lineId ? await this.p.kotTempTran.findFirst({ where }) : null;
        if (x.lineId && !current) throw new Error("Bill changed. Refresh the cart and retry.");
        const stored = snapshot(current?.combo_snapshot);
        if (stored && ((!stored.addOns && !Number.isInteger(num(x.qty))) || selectionKey(selection) !== selectionKey(stored.selection)))
          throw new Error("Invalid combo quantity or selection.");
        const combo = stored ?? resolveLine((await menuCombos(this.p, c, [found.v])).get(variantId), selection, num(x.qty), found.p, num(x.billType) === 1 ? found.v.dine_in_price : found.v.take_away_price);
        const price = combo?.price ?? (num(x.billType) === 1 ? found.v.dine_in_price : found.v.take_away_price);
        const existing = current ?? (combo
          ? (await this.p.kotTempTran.findMany({ where })).find(row => {
              const prior = snapshot(row.combo_snapshot);
              return prior && selectionKey(prior.selection) === selectionKey(combo.selection)
                && prior.price === price && JSON.stringify(prior.parts.map(p => [p.variantId, p.quantity, p.extraPrice])) ===
                  JSON.stringify(combo.parts.map(p => [p.variantId, p.quantity, p.extraPrice]));
            })
          : await this.p.kotTempTran.findFirst({ where: { ...where, combo_snapshot: { equals: Prisma.DbNull } } }));
        const quantity =
          num(x.qty) + (x.replaceQuantity ? 0 : Number(existing?.qty ?? 0));
        const settings = await this.p.billingSettings.findFirst({
          where: { client_id: c },
        });
        if ((!combo || combo.addOns) && (settings?.allow_negative_inventory ?? 1) !== 1) {
          if (quantity > found.v.variant_qty) throw new Error("Insufficient stock.");
          // Plain and customized lines consume the same parent variant.
          const siblings = await this.p.kotTempTran.findMany({
            where: { ...where, id: existing ? { not: existing.id } : undefined },
            select: { qty: true },
          });
          const required = siblings.reduce((total, row) => total + Number(row.qty), quantity);
          if (required > found.v.variant_qty) throw new Error("Insufficient stock.");
        }
        const tax = Number(found.t?.tax_percent ?? 0),
          amount = quantity * price,
          now = new Date();
        const data = {
          ...comboData(combo),
          qty: quantity,
          price,
          amount,
          gst_percentage: tax,
          gst_amount:
            settings?.exclusive_gst_billing === 1
              ? (amount * tax) / 100
              : (amount * tax) / (100 + tax),
          ...(x.replaceQuantity || (existing && combo)
            ? {
                discount_percentage: 0,
                discount_amount: 0,
                discount_components: Prisma.DbNull,
                coupon_id: null,
              }
            : {}),
          updated_at: now,
        };
        return existing
          ? this.p.kotTempTran.update({ where: { id: existing.id }, data })
          : this.p.kotTempTran.create({
              data: {
                client_id: c,
                user_id: u,
                product_id: productId,
                variant_id: variantId,
                created_at: now,
                ...data,
              },
            });
      }
      case "saveTakeawayBill":
        return this.save(a, x, false);
      case "KotClearTempBill":
        return {
          deleted: (
            await this.p.kotTempTran.deleteMany({
              where: { client_id: c, user_id: u },
            })
          ).count,
        };
      case "getKotSuspendedBills": {
        const search = str(x.search);
        const bills = await this.p.suspendedItems.groupBy({
          by: [
            "suspended_number",
            "suspended_date",
            "customer_name",
            "customer_mobile",
          ],
          where: {
            client_id: c,
            user_id: u,
            suspended_number: { startsWith: "K" },
            ...(search
              ? {
                  OR: [
                    { suspended_number: { contains: search } },
                    { customer_name: { contains: search } },
                    { customer_mobile: { contains: search } },
                  ],
                }
              : {}),
          },
          _count: { _all: true },
          orderBy: [{ suspended_date: "desc" }, { suspended_number: "desc" }],
          take: 100,
        });
        return bills.map((bill) => ({
          suspendedNumber: bill.suspended_number,
          suspendedDate: bill.suspended_date,
          customerName: bill.customer_name,
          customerMobile: bill.customer_mobile,
          totalItems: bill._count._all,
        }));
      }
      case "KotSuspendBill":
        return this.p.$transaction(async (t) => {
          const rows = await t.kotTempTran.findMany({
            where: { client_id: c, user_id: u },
          });
          if (!rows.length) throw new Error("No KOT bill items found.");
          if (rows.some((row) => row.table_session_id != null))
            throw new Error(
              "Table KOTs remain available on the table and cannot be suspended.",
            );
          const last = await t.suspendedItems.findFirst({
              where: { client_id: c },
              orderBy: { id: "desc" },
            }),
            no = `K${Number(last?.id ?? 0n) + 1}`,
            now = new Date();
          await t.suspendedItems.createMany({
            data: rows.map((r, i) => ({
              client_id: c,
              user_id: u,
              suspended_number: no,
              suspended_date: now,
              line_num: i + 1,
              ...comboData(r.combo_snapshot),
              product_id: r.product_id,
              variant_id: r.variant_id,
              qty: r.qty,
              customer_name:
                typeof x.customerName === "string" ? x.customerName : null,
              customer_mobile:
                typeof x.customerMobile === "string" ? x.customerMobile : null,
              created_at: now,
              updated_at: now,
            })),
          });
          await t.kotTempTran.deleteMany({
            where: { client_id: c, user_id: u },
          });
          return { suspendedNumber: no };
        });
      case "KotResumeSuspendedBill":
        return this.p.$transaction(async (t) => {
          const rows = await t.suspendedItems.findMany({
            where: {
              client_id: c,
              user_id: u,
              suspended_number: str(x.suspendedNumber),
            },
          });
          if (!rows.length) throw new Error("Suspended bill not found.");
          if (
            await t.kotTempTran.count({ where: { client_id: c, user_id: u } })
          )
            throw new Error("Clear the current KOT bill first.");
          const now = new Date();
          for (const r of rows) {
            const found = await this.product(c, r.product_id, r.variant_id!);
            if (!found) throw new Error("A suspended product is unavailable.");
            const price = snapshot(r.combo_snapshot)?.price ?? found.v.take_away_price,
              tax = Number(found.t?.tax_percent ?? 0),
              amount = Number(r.qty) * price,
              settings = await t.billingSettings.findFirst({
                where: { client_id: c },
              });
            await t.kotTempTran.create({
              data: {
                client_id: c,
                user_id: u,
                product_id: r.product_id,
                variant_id: r.variant_id!,
                ...comboData(r.combo_snapshot),
                qty: r.qty,
                price,
                amount,
                gst_percentage: tax,
                gst_amount:
                  settings?.exclusive_gst_billing === 1
                    ? (amount * tax) / 100
                    : (amount * tax) / (100 + tax),
                created_at: now,
                updated_at: now,
              },
            });
          }
          await t.suspendedItems.deleteMany({
            where: {
              client_id: c,
              user_id: u,
              suspended_number: str(x.suspendedNumber),
            },
          });
          const mobile = rows[0]?.customer_mobile,
            customer = mobile
              ? await t.customers.findFirst({
                  where: { client_id: c, mobile, status: 1, trash: 0 },
                })
              : null;
          return {
            resumed: rows.length,
            customer: customer
              ? {
                  id: customer.id,
                  customerName: customer.customer_name,
                  mobile: customer.mobile,
                  customerType: customer.customer_type,
                  discount: customer.discount,
                }
              : null,
          };
        });
      case "getKotDayCloseReport": {
        const d = asDate(x.date);
        if (x.summary) {
          validateDay(d,x.date)
          return restaurantReport(this.p,a,d)
        }
        if (x.latestBillOnly) return { latestBill: await latestReceipt(this.p, c, d) };
        const [sales, bills, payments] = await Promise.all([
            this.p.kotBillMast.aggregate({
              where: {
                client_id: c,
                bill_date: range(d),
                bill_mode: { not: 5 },
              },
              _sum: { grand_total: true },
            }),
            this.p.kotBillMast.count({
              where: {
                client_id: c,
                bill_date: range(d),
                bill_mode: { not: 5 },
              },
            }),
            this.p.$queryRaw<{payment_mode_id: bigint; amount: Prisma.Decimal}[]>`
              SELECT p.payment_mode_id, SUM(CASE WHEN p.tendered_change = 2 THEN -p.amount ELSE p.amount END) AS amount
              FROM kot_bill_payments p
              WHERE p.client_id = ${c} AND p.bill_date >= ${range(d).gte} AND p.bill_date < ${range(d).lt}
                AND EXISTS (SELECT 1 FROM kot_bill_mast b WHERE b.client_id = p.client_id
                  AND b.bill_no = p.bill_no AND b.bill_date = p.bill_date AND b.bill_mode <> 5)
              GROUP BY p.payment_mode_id
            `,
          ]);
        return {
          date: d,
          totalSales: Number(sales._sum.grand_total ?? 0),
          totalBills: bills,
          payments: payments.map(({payment_mode_id, amount}) => ({payment_mode_id, _sum: {amount}})),
        };
      }
      case "kotDayClose":
        return this.p.$transaction(
          async (t) => {
            await lockDining(t,c)
            const now = new Date()
            const date = x.date ? asDate(x.date) : now
            if (x.date) validateDay(date,x.date,now)
            const result = await closeRestaurant(t,a,date,now)
            await t.audits.create({data:audit(a,"day_close","KOT day closed",now)})
            return result
          },
          { isolationLevel: "Serializable" },
        );
      case "kotOveringBill":
        return this.p.$transaction(
          async (t) => {
            await lockDining(t, c);
            const d = asDate(x.billDate),
              bill = await t.kotBillMast.findFirst({
                where: {
                  client_id: c,
                  bill_no: String(x.billNo),
                  bill_date: range(d),
                  bill_mode: { not: 5 },
                },
              });
            if (!bill) throw new Error("KOT bill not found or already cancelled.");
            // Cancelling returns the stock the bill took when it was saved.
            const lines = await t.kotBillTran.findMany({
              where: {
                client_id: c,
                bill_no: bill.bill_no,
                bill_date: bill.bill_date,
              },
            });
            const restored = stockRows(lines);
            for (const r of restored)
              await incrementVariantStock(t, {
                clientId: c,
                productId: r.product_id,
                variantId: r.variant_id,
                quantity: Number(r.qty),
                userId: u,
              });
            await syncProductQoh(
              t,
              c,
              restored.map((r) => r.product_id),
            );
            const cancelledAt = new Date();
            await t.audits.create({data: audit(a, "kot_bill_cancel", JSON.stringify({
              billId: String(bill.id), billNo: bill.bill_no, billDate: bill.bill_date, amount: bill.grand_total,
              reason: x.reason, refundReference: x.refundReference || null,
            }), cancelledAt)});
            await t.kotBillMast.update({
              where: { id: bill.id, client_id: c, bill_mode: {not: 5} },
              data: { bill_mode: 5, updated_at: cancelledAt },
            });
            const linked = await t.kotMast.findFirst({
              where: {client_id:c, direct_bill_id:bill.id, kot_status:{lt:4}},
            });
            if (!linked) return { cancelled: true };
            const pending = await t.kotTran.findMany({
              where:{client_id:c,kot_id:linked.id,item_status:{lt:4}}, select:{id:true},
            });
            const ids = pending.map(row => row.id);
            const updated_at = new Date();
            await t.kotTran.updateMany({
              where:{client_id:c,kot_id:linked.id,id:{in:ids}},
              data:{item_status:5, updated_at},
            });
            await t.kotMast.update({
              where:{id:linked.id}, data:{kot_status:5,updated_at,updated_by:u},
            });
            return { cancelled: true, ...await orderPrint(t, linked, ids) };
          },
          { isolationLevel: "Serializable" },
        );
      case "getKotPrint": {
        if (x.latest) return latestReceipt(this.p, c);
        const where = { client_id: c, bill_no: String(x.billNumber), bill_date: range(asDate(x.billDate)) };
        const current = await this.p.kotBillMast.findFirst({ where });
        if (x.cancellationPreview && !current) throw new Error("Bill not found in open sales. Closed bills cannot be cancelled.");
        if (x.cancellationPreview && current?.bill_mode === 5) throw new Error("Bill already cancelled.");
        const master = current ?? await this.p.kotPrevBillMast.findFirst({ where });
        if (!master) throw new Error("KOT bill not found.");
        if (x.reprint && master.bill_mode === 5) throw new Error("Bill was cancelled and cannot be reprinted.");
        const [lines, payments, settings, descriptions] = await Promise.all(
            [
              current
                ? this.p.kotBillTran.findMany({ where, orderBy: { id: "asc" } })
                : this.p.kotPrevBillTran.findMany({ where, orderBy: { id: "asc" } }),
              this.p.kotBillPayments.findMany({ where }),
              this.p.billingSettings.findFirst({ where: { client_id: c } }),
              this.p.billingSettingsDescriptions.findMany({
                where: { client_id: c },
              }),
            ],
          );
        return { master, lines, payments, settings, descriptions,
          ...(x.reprint || x.cancellationPreview ? await receiptLabels(this.p, master, lines, payments) : {}),
          taxBreakup: kotTaxBreakup(lines, settings?.exclusive_gst_billing === 1),
        };
      }
    }
  }
}

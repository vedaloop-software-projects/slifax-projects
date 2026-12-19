import { salesRegister, type SaleLine, type Register } from "./restaurant-registers.ts";
import type { Prisma } from "@prisma/client";
import type { SalesReportFilters } from "./contracts.ts";
import { businessDateText, zonedParts } from "../system/business-time.ts";
import { ApiError } from "../../routes/auth/service.ts";

export type SalesView =
  | Register
  | "summary"
  | "item"
  | "category"
  | "order"
  | "tax"
  | "hour"
  | "bill"
  | "billItem";
type Row = Record<string, string | number>;
export type SalesResult = { valuationNote?: string; taxRates?: number[]; rows: Row[]; totals: Record<string, number> };
const cents = (value: unknown) => Math.round(Number(value) * 100);
const key = (row: { bill_date: Date; bill_no: string }) =>
  businessDateText(row.bill_date) + ":" + row.bill_no;
const bucket = () => ({
  bills: new Set<string>(),
  qty: 0,
  net: 0,
  discount: 0,
  tax: 0,
});
function metrics(group: ReturnType<typeof bucket>) {
  const { bills, qty, net, discount, tax } = group;
  return {
    billCount: bills.size,
    qtySold: Math.round(qty * 100) / 100,
    totalSales: (net + discount) / 100,
    discountAmount: discount / 100,
    taxAmount: tax / 100,
    netIncl: net / 100,
    netExcl: (net - tax) / 100,
    avgBill: bills.size ? Math.round(net / bills.size) / 100 : 0,
  };
}

export async function restaurantSales(
  db: Prisma.TransactionClient,
  client_id: bigint,
  f: SalesReportFilters,
  view: SalesView,
  limit: number,
  scope: { productIds: bigint[]; variantIds: bigint[] },
): Promise<SalesResult> {
  const register = view === "margin" || view === "customer" || view === "gst" ? view : null;
  const registerLines: SaleLine[] = [];
  const billwise = view === "bill" || view === "billItem";
  const billKey = billwise
    ? (row: { bill_date: Date; bill_no: string }) => row.bill_date.getTime() + ":" + row.bill_no
    : key;
  const where = { client_id, bill_date: { gte: f.from, lte: f.to }, ...(billwise && f.billNo ? { bill_no: f.billNo } : {}) };
  const take = limit + 1;
  const master = {
    where,
    take,
    select: {
      bill_date: true,
      bill_no: true,
      ...(billwise && { waiter_id: true, rel_table_id: { select: { table_name: true } } }),
      customer_id: true,
      bill_mode: true,
      bill_type: true,
      grand_total: true,
      discount: true,
      tax: true,
      additional_charges: true,
      round_off_value: true,
    },
  };
  const detail = {
    where,
    take,
    orderBy: { id: "asc" as const },
    select: {
      bill_date: true,
      bill_no: true,
      product_id: true,
      variant_id: true,
      qty: true,
      price: true,
      discount_amount: true,
      gst_percentage: true,
      gst_amount: true,
    },
  };
  const current = await db.kotBillMast.findMany(master);
  const archive = await db.kotPrevBillMast.findMany(master);
  const activeLines = await db.kotBillTran.findMany({ ...detail, select: { ...detail.select, ...(view === "margin" && { combo_snapshot: true }) } });
  const oldLines = await db.kotPrevBillTran.findMany(detail);
  const check = (count: number) => {
    if (count > limit)
      throw new ApiError(
        422,
        "Sales report is too large. Narrow the date range.",
      );
  };
  for (const page of [current, archive, activeLines, oldLines])
    check(page.length);
  const bills = new Map([...archive, ...current].map((b) => [billKey(b), b]));
  const waiterIds = billwise ? [...new Set([...bills.values()].flatMap(b => b.waiter_id ? [b.waiter_id] : []))] : [];
  const waiters = waiterIds.length ? await db.clientUsers.findMany({
    where: { client_id, id: { in: waiterIds } }, select: { id: true, name: true },
  }) : [];
  const waiterNames = new Map(waiters.map(u => [u.id, u.name || 'User ' + u.id]));
  const active = new Set(current.map(billKey));
  const lines = [
    ...activeLines,
    ...oldLines.filter((line) => !active.has(billKey(line))),
  ];
  check(lines.length);
  const byBill = new Map<string, typeof lines>();
  for (const line of lines) {
    const id = billKey(line);
    const list = byBill.get(id) ?? [];
    list.push(line);
    byBill.set(id, list);
  }
  const products = await db.products.findMany({
    where: {
      client_id,
      id: { in: [...new Set(lines.map((l) => l.product_id))] },
      category_id: f.categoryId,
      sub_category_id: f.subCategoryId,
      brand_id: f.brandId,
      ...(f.itemName && { product_full_name: { contains: f.itemName } }),
    },
    select: { id: true, product_full_name: true, category_id: true, product_code: true },
  });
  const names = new Map(products.map((p) => [p.id, p]));
  const categories = new Map(
    (
      await db.categories.findMany({
        where: { client_id },
        select: { id: true, category_name: true },
      })
    ).map((c) => [c.id, c.category_name]),
  );
  const totals = bucket();
  const groups = new Map<
    string,
    { labels: Row; values: ReturnType<typeof bucket> }
  >();
  for (const [id, bill] of [...bills].sort(
    (a, b) => b[1].bill_date.getTime() - a[1].bill_date.getTime(),
  )) {
    if (bill.bill_mode !== 1 || (billwise && ![0, 1, 2].includes(bill.bill_type))) continue;
    if (f.customerId && f.customerId !== bill.customer_id) continue;
    const items = byBill.get(id) ?? [];
    if (!items.length)
      throw new ApiError(422, "A completed bill is missing its items.");
    const date = businessDateText(bill.bill_date);
    const hour = Number(zonedParts(bill.bill_date).hour);
    const orderType =
      ["Dine-in", "Dine-in", "Takeaway", "Delivery"][bill.bill_type] ?? "Other";
    const net = cents(bill.grand_total),
      tax = cents(bill.tax),
      discount = cents(bill.discount);
    const bases = items.map((l) =>
      Math.max(
        0,
        cents(Number(l.price) * Number(l.qty)) - cents(l.discount_amount),
      ),
    );
    const base = bases.reduce((sum, n) => sum + n, 0);
    const exclusive =
      net -
        cents(bill.additional_charges) -
        cents(bill.round_off_value) -
        base >
      tax / 2;
    // Allocate only bill-level differences. Round cumulative shares before filtering so slices reconcile.
    const residual = net - base - (exclusive ? tax : 0);
    const taxDelta = tax - items.reduce((s, l) => s + cents(l.gst_amount), 0);
    const discountDelta =
      discount - items.reduce((s, l) => s + cents(l.discount_amount), 0);
    let used = 0;
    for (const [i, l] of items.entries()) {
      const weight = bases[i]!;
      const before = base ? used / base : i / items.length;
      used += weight;
      const after = base ? used / base : (i + 1) / items.length;
      const share = (n: number) =>
        Math.round(n * after) - Math.round(n * before);
      const product = names.get(l.product_id);
      const rate = Number(l.gst_percentage);
      if (
        !product ||
        (f.variantId && f.variantId !== l.variant_id) ||
        (f.itemCode &&
          !scope.productIds.includes(l.product_id) &&
          !scope.variantIds.includes(l.variant_id)) ||
        (f.gstPercentage !== undefined && rate !== f.gstPercentage)
      )
        continue;
      const price = Number(l.price);
      const lineTax = cents(l.gst_amount) + share(taxDelta);
      const lineNet = weight + (exclusive ? lineTax : 0) + share(residual);
      if (register) {
        registerLines.push({
          date, unitPrice: price, bill: id, billNo: bill.bill_no, customerId: bill.customer_id,
          product: l.product_id, variant: l.variant_id, code: product.product_code, name: product.product_full_name,
          category: categories.get(product.category_id) ?? "Uncategorised", qty: Number(l.qty),
          tax: lineTax, net: lineNet, discount: cents(l.discount_amount) + share(discountDelta), rate,
          charges: share(cents(bill.additional_charges) + cents(bill.round_off_value)),
          snapshot: "combo_snapshot" in l ? l.combo_snapshot : null,
        });
        continue;
      }
      let labels: Row = { date },
        groupKey = date;
      if (billwise) {
        const clock = zonedParts(bill.bill_date);
        groupKey = view === "bill" ? id : JSON.stringify([id, i]);
        labels = {
          billNo: bill.bill_no, date, time: clock.hour + ":" + clock.minute,
          orderType: bill.bill_type === 2 ? "Takeaway" : "Dine In",
          waiter: waiterNames.get(bill.waiter_id ?? 0n) ?? '-',
          table: bill.bill_type === 2 ? "-" : bill.rel_table_id?.table_name ?? "-",
          ...(view === "billItem" && {
            itemName: product.product_full_name, variantId: Number(l.variant_id),
            unitPrice: price, gst: rate,
          }),
        };
      } else if (view === "item") {
        groupKey = [l.product_id, l.variant_id, price].join(":");
        labels = {
          itemName: product.product_full_name,
          unitPrice: price,
          variantId: Number(l.variant_id),
        };
      } else if (view === "category") {
        groupKey = String(product.category_id);
        labels = {
          category: categories.get(product.category_id) ?? "Uncategorised",
        };
      } else if (view === "order") {
        groupKey = orderType;
        labels = { orderType };
      } else if (view === "tax") {
        groupKey = String(rate);
        labels = { taxPercent: rate };
      } else if (view === "hour") {
        groupKey = String(hour).padStart(2, "0");
        labels = { hour: groupKey + ":00 - " + groupKey + ":59" };
      }
      if (!billwise && view !== "summary") {
        groupKey = date + ":" + groupKey;
        labels.date = date;
      }
      const group = groups.get(groupKey) ?? { values: bucket(), labels };
      groups.set(groupKey, group);
      for (const b of [group.values, totals]) {
        b.bills.add(id);
        b.qty += Number(l.qty);
        b.tax += lineTax;
        b.discount += cents(l.discount_amount) + share(discountDelta);
        b.net += lineNet;
      }
    }
  }
  if (register) return salesRegister(db, client_id, register, f.reportType === "detailed", registerLines);
  const entries = [...groups.values()];
  if (view === "hour")
    entries.sort((a, b) =>
      String(a.labels.hour).localeCompare(String(b.labels.hour)),
    );
  if (view === "tax")
    entries.sort(
      (a, b) => Number(a.labels.taxPercent) - Number(b.labels.taxPercent),
    );
  if (["item", "category", "order"].includes(view))
    entries.sort((a, b) => b.values.net - a.values.net);
  // Preserve the within-day ordering above, newest business date first.
  if (!billwise) entries.sort((a, b) =>
    String(b.labels.date).split("-").reverse().join("").localeCompare(String(a.labels.date).split("-").reverse().join("")),
  );
  const rows = entries.map(({ values, labels }, i) => ({
    id: i + 1,
    ...labels,
    ...metrics(values),
    salePercent: totals.net
      ? Math.round((values.net * 10000) / totals.net) / 100
      : 0,
  }));
  return { rows, totals: metrics(totals) };
}

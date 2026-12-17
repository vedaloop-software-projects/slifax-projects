import type { PrismaClient } from "@prisma/client";
import { businessDateText, businessDayRange } from "../../system/business-time.ts";

export async function latestReceipt(db: PrismaClient, clientId: bigint, day = new Date()) {
  const query = {
    where: { client_id: clientId, bill_mode: 1, bill_date: businessDayRange(day) },
    orderBy: [{ bill_date: "desc" as const }, { id: "desc" as const }],
    select: { bill_date: true, bill_no: true },
  };
  const [current, archived] = await Promise.all([
    db.kotBillMast.findFirst(query),
    db.kotPrevBillMast.findFirst(query),
  ]);
  const bill = archived && (!current || archived.bill_date > current.bill_date) ? archived : current;
  return bill ? { billNumber: bill.bill_no, billDate: businessDateText(bill.bill_date) } : null;
}

export async function receiptLabels(
  db: PrismaClient,
  master: { client_id: bigint; user_id: bigint | null; customer_id: bigint | null; table_id: bigint | null; waiter_id: bigint | null },
  lines: { product_id: bigint }[],
  payments: { payment_mode_id: bigint }[],
) {
  // Include inactive products and payment modes that were valid at the time of sale.
  const client_id = master.client_id;
  const [products, modes, customer, table, biller, waiter] = await Promise.all([
    db.products.findMany({
      where: { client_id, id: { in: lines.map(line => line.product_id) } },
      select: { id: true, product_full_name: true, category_id: true },
    }),
    db.paymentModes.findMany({
      where: { client_id, id: { in: payments.map(row => row.payment_mode_id) } },
      select: { id: true, payment_mode: true },
    }),
    master.customer_id ? db.customers.findFirst({
      where: { client_id, id: master.customer_id }, select: { customer_name: true, mobile: true },
    }) : null,
    master.table_id ? db.tables.findFirst({
      where: { client_id, id: master.table_id }, select: { table_name: true },
    }) : null,
    master.user_id ? db.clientUsers.findFirst({
      where: { client_id, id: master.user_id }, select: { name: true },
    }) : null,
    master.waiter_id ? db.clientUsers.findFirst({
      where: { client_id, id: master.waiter_id }, select: { name: true },
    }) : null,
  ]);
  return { products, modes, customer, tableNumber: table?.table_name, waiterName: waiter?.name, billedBy: biller?.name ?? null };
}

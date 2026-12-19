import { restaurantDayStatus, requireOpenDay } from './dining/day-status.ts';
import { Prisma } from "@prisma/client";
import type { Account } from "../auth/contracts.ts";
import {
  businessCalendarDay,
  businessDateText,
  businessDayRange,
} from "../system/business-time.ts";

type Db = Prisma.TransactionClient;
const cents = (v: unknown) => Math.round(Number(v ?? 0) * 100);
const key = (date: Date) => "restaurant_close_" + businessDateText(date);

export function validateDay(date: Date, input: unknown, now = new Date()) {
  if (!Number.isFinite(+date) || businessDateText(date) !== input || date > now)
    throw new Error("Invalid business date.");
}

async function buildReport(db: Db, a: Account, date: Date) {
  const client_id = a.client.id;
  const range = businessDayRange(date);
  const calendar = businessCalendarDay(date);
  const [previous, closed] = await Promise.all([
    db.dayCloseDetails.findFirst({
      where: { client_id, day_close_date: { lt: range.gte } },
      orderBy: { day_close_date: "desc" },
    }),
    db.dayCloseDetails.findFirst({
      where: { client_id, day_close_date: range },
    }),
  ]);
  const prior =
    previous &&
    (await db.audits.findFirst({
      where: { client_id, type: key(previous.day_close_date) },
      orderBy: { id: "desc" },
    }));
  const opening = prior ? Number(JSON.parse(prior.description).expected) : 0;
  const [
    sales,
    payments,
    modes,
    tickets,
    voidItems,
    staff,
    tables,
    sessions,
    arrivals,
    expenses,
    heads,
    comboLines,
    complimentaryLogs,
  ] = await Promise.all([
    db.kotBillMast.findMany({
      where: { client_id, bill_date: range },
      select: {
        bill_no: true,
        bill_date: true,
        bill_type: true,
        bill_mode: true,
        waiter_id: true,
        subtotal: true,
        discount: true,
        tax: true,
        additional_charges: true,
        round_off_value: true,
        grand_total: true,
      },
    }),
    db.kotBillPayments.findMany({
      where: { client_id, bill_date: range },
      select: {
        bill_no: true,
        bill_date: true,
        payment_mode_id: true,
        amount: true,
      },
    }),
    db.paymentModes.findMany({
      where: { client_id },
      select: { id: true, payment_mode: true },
    }),
    db.kotMast.findMany({
      where: { client_id, kot_date: calendar },
      select: { kot_status: true, waiter_id: true, kot_no: true, table_id: true },
    }),
    db.kotTran.count({
      where: {
        client_id,
        item_status: 5,
        rel_kot_id: { client_id, kot_date: calendar },
      },
    }),
    db.clientUsers.findMany({
      where: { client_id },
      select: { id: true, name: true },
    }),
    db.tables.findMany({
      where: { client_id, status: 1, trash: 0 },
      select: { id: true, table_name: true, table_under_maintenance: true },
    }),
    db.tableSessions.findMany({
      where: {
        client_id,
        session_status: 1,
        checkout_time: null,
        checkin_time: { lt: range.lt },
      },
      select: { table_id: true },
    }),
    db.tableReservations.findMany({
      where: { client_id, reservation_status: 1, reservation_time: range },
      select: { table_id: true, id: true, reservation_time: true },
    }),
    db.expenses.findMany({
      where: { client_id, transaction_date: calendar, status: 1, trash: 0 },
      select: { expense_head_id: true, expense_type: true, amount: true },
    }),
    db.expenseHeads.findMany({
      where: { client_id },
      select: { id: true, expense_head: true },
    }),
    db.kotBillTran.findMany({
      where: {
        client_id,
        bill_date: range,
        combo_snapshot: { not: Prisma.DbNull },
      },
      select: {
        bill_no: true,
        bill_date: true,
        combo_snapshot: true,
        qty: true,
        price: true,
        discount_amount: true,
      },
    }),
    db.audits.findMany({
      where: {
        client_id,
        type: "add",
        created_at: range,
        description: {
          startsWith: "KOT bill ",
          contains: "complimentary rule #",
        },
      },
      select: { description: true, created_at: true },
    }),
  ]);
  const names = new Map(staff.map((x) => [x.id, x.name]));
  const headNames = new Map(heads.map((x) => [x.id, x.expense_head]));
  const modeNames = new Map(modes.map((x) => [x.id, x.payment_mode]));
  const active = sales.filter((b) => b.bill_mode !== 5);
  const cancelledByType = { dineIn: 0, takeaway: 0, delivery: 0 };
  for (const bill of sales) {
    if (bill.bill_mode !== 5) continue;
    // Both table bills (0) and direct dine-in bills (1) belong to dine-in.
    const type = bill.bill_type === 2 ? "takeaway" : bill.bill_type === 3 ? "delivery" : "dineIn";
    cancelledByType[type]++;
  }
  const billKey = (b: { bill_no: string; bill_date: Date }) =>
    b.bill_no + "@" + b.bill_date.getTime();
  const balances = new Map(
    active.map((b) => [billKey(b), cents(b.grand_total)])
  );

  // A combo is already part of sales. Report its line value separately without
  // allocating whole-bill complimentary adjustments to individual products.
  const comboBills = new Set<string>();
  const comboGroups = new Map<string, { qty: number; amount: number }>();
  let comboAmount = 0,
    comboQty = 0;
  for (const line of comboLines) {
    const id = billKey(line);
    if (!balances.has(id) || !line.combo_snapshot || (line.combo_snapshot as { addOns?: unknown }).addOns) continue;
    const name = String(
      (line.combo_snapshot as { name?: string }).name || "Combo"
    );
    const qty = Number(line.qty);
    const value = cents(Number(line.price) * qty) - cents(line.discount_amount);
    const row = comboGroups.get(name) ?? { qty: 0, amount: 0 };
    row.qty += qty;
    row.amount += value;
    comboGroups.set(name, row);
    comboBills.add(id);
    comboAmount += value;
    comboQty += qty;
  }
  // Older checkout messages recorded the rule and amount but no item count.
  const compBills = new Set<string>();
  const rules = new Map<string, { bills: number; amount: number }>();
  let compAmount = 0,
    compQty = 0,
    unknownQty = false,
    wholeBills = 0;
  for (const log of complimentaryLogs) {
    const match =
      /^KOT bill (\d+) saved with .*?complimentary rule #\d+ \(([\s\S]*)\), amount (\d+\.\d{2})(?:, (whole bill|item qty (\d+)))?$/.exec(
        log.description
      );
    if (!match || !log.created_at) continue;
    const id = billKey({ bill_no: match[1], bill_date: log.created_at });
    if (!balances.has(id) || compBills.has(id)) continue;
    compBills.add(id);
    const name = match[2] || "Complimentary";
    const row = rules.get(name) ?? { bills: 0, amount: 0 };
    row.bills++;
    row.amount += cents(match[3]);
    rules.set(name, row);
    compAmount += cents(match[3]);
    if (match[4] === "whole bill") wholeBills++;
    else if (match[5]) compQty += Number(match[5]);
    else unknownQty = true;
  }
  const sums = new Map<string, number>();
  for (const p of payments) {
    const id = billKey(p);
    if (!balances.has(id)) continue;
    const name =
      modeNames.get(p.payment_mode_id)?.trim() || "Mode " + p.payment_mode_id;
    sums.set(name, (sums.get(name) ?? 0) + cents(p.amount));
    balances.set(id, balances.get(id)! - cents(p.amount));
  }
  const counts = new Map<bigint | null, number[]>();
  function waiter(id: bigint | null) {
    if (!counts.has(id)) counts.set(id, [0, 0, 0, 0, 0, 0]);
    return counts.get(id)!;
  }
  for (const ticket of tickets) {
    const row = waiter(ticket.waiter_id);
    row[0]++;
    row[ticket.kot_status === 5 ? 3 : ticket.kot_status === 4 ? 1 : 2]++;
  }
  for (const b of active) {
    const row = waiter(b.waiter_id);
    row[4]++;
    row[5] += cents(b.grand_total);
  }
  const totals = [0, 0, 0, 0, 0, 0];
  const waiters = Array.from(counts, ([id, row]) => {
    row.forEach((n, i) => (totals[i] += n));
    return [
      id ? names.get(id) || "Staff " + id : "Unassigned",
      ...row.slice(0, 5),
      row[5] / 100,
    ];
  });
  totals[5] /= 100;
  const [kots, done, pending, cancelled, bills, total] = totals;
  const sum = (
    field:
      | "subtotal"
      | "discount"
      | "tax"
      | "additional_charges"
      | "round_off_value"
  ) => active.reduce((s, b) => s + cents(b[field]), 0) / 100;
  const occupied = new Set(sessions.map((x) => x.table_id));
  const tableNames = new Map(tables.map(t => [t.id, t.table_name]));
  const tableName = (id: bigint) => tableNames.get(id) || "Table #" + id;
  const pendingItems = {
    pending: tickets.filter(t => t.kot_status !== 4 && t.kot_status !== 5)
      .map(t => ({ label: "KOT #" + t.kot_no, table: t.table_id ? tableName(t.table_id) : null })),
    unbilled: Array.from(occupied, id => ({ label: tableName(id) })),
    incomplete: active.flatMap(b => {
      const difference = balances.get(billKey(b));
      return difference ? [{ label: "Bill #" + b.bill_no, difference: difference / 100 }] : [];
    }),
    arrivals: arrivals.map(r => ({
      label: "Reservation #" + r.id, table: tableName(r.table_id), at: r.reservation_time.toISOString(),
    })),
  };
  const reserved = new Set(arrivals.map((x) => x.table_id));
  const cash =
    Array.from(sums).reduce(
      (s, [mode, value]) => s + (/cash/i.test(mode) ? value : 0),
      0
    ) / 100;
  const movements = new Map<string, number>();
  for (const e of expenses) {
    const label =
      headNames.get(e.expense_head_id) || "Head " + e.expense_head_id;
    const id = e.expense_type + ":" + label;
    movements.set(id, (movements.get(id) ?? 0) + cents(e.amount));
  }
  const entries = Array.from(movements, ([id, n]) => ({
    type: Number(id[0]),
    head: id.slice(2),
    amount: n / 100,
  }));
  const net = entries.reduce(
    (s, e) => s + (e.type === 1 ? 1 : -1) * cents(e.amount),
    0
  );
  return {
    date: businessDateText(date),
    business: a.client.businessName,
    closed: !!closed,
    closedBy: closed
      ? names.get(closed.user_id) || "Staff " + closed.user_id
      : null,
    closedAt: closed?.updated_at?.toISOString() ?? null,
    sales: total,
    combos: {
      bills: comboBills.size,
      quantity: comboQty,
      amount: comboAmount / 100,
      rows: Array.from(comboGroups, ([name, row]) => ({
        name,
        quantity: row.qty,
        amount: row.amount / 100,
      })),
    },
    complimentary: {
      bills: compBills.size,
      quantity: unknownQty ? null : compQty,
      wholeBills: unknownQty ? null : wholeBills,
      amount: compAmount / 100,
      rows: Array.from(rules, ([name, row]) => ({
        name,
        bills: row.bills,
        amount: row.amount / 100,
      })),
    },
    bills,
    kots,
    done,
    pending,
    cancelled,
    waiters,
    totals,
    gross: sum("subtotal"),
    discount: sum("discount"),
    tax: sum("tax"),
    charges: sum("additional_charges"),
    roundOff: sum("round_off_value"),
    takeaway: active.filter((b) => b.bill_type === 2).length,
    delivery: active.filter((b) => b.bill_type === 3).length,
    cancelledBills: sales.length - bills,
    cancelledByType,
    voidItems,
    tableCount: tables.length,
    unbilled: occupied.size,
    available: tables.filter(
      (t) =>
        !t.table_under_maintenance && !occupied.has(t.id) && !reserved.has(t.id)
    ).length,
    arrivals: arrivals.length,
    incomplete: pendingItems.incomplete.length,
    pendingItems,
    collection: Array.from(sums.values()).reduce((s, n) => s + n, 0) / 100,
    payments: Array.from(sums, ([name, n]) => [name, n / 100]),
    entries,
    opening,
    cash,
    openingDate:
      prior && previous ? businessDateText(previous.day_close_date) : null,
    expected: (cents(opening) + cents(cash) + net) / 100,
  };
}

export async function restaurantReport(db: Db, a: Account, date: Date) {
  const client_id = a.client.id;
  const closed = await db.dayCloseDetails.findFirst({
    where: { client_id, day_close_date: businessDayRange(date) },
  });
  if (closed) {
    const snapshot = await db.audits.findFirst({
      where: { client_id, type: key(date) },
      orderBy: { id: "desc" },
    });
    if (
      snapshot &&
      snapshot.created_at?.getTime() === closed.updated_at?.getTime()
    )
      return JSON.parse(snapshot.description) as Awaited<
        ReturnType<typeof buildReport>
      >;
  }
  return buildReport(db, a, date);
}

export function assertCanClose(r: {
  closed: boolean;
  pending: number;
  unbilled: number;
  incomplete: number;
  arrivals: number;
}) {
  if (r.closed) throw new Error("Day is already closed.");
  if (r.pending || r.unbilled || r.incomplete || r.arrivals)
    throw new Error(
      "Day is still open. Resolve pending KOTs, unbilled tables, payment differences and active reservations first."
    );
}

export async function closeRestaurant(
  db: Db,
  a: Account,
  date: Date,
  now: Date
) {
  const client_id = a.client.id,
    user_id = a.user.id;
  const report = await restaurantReport(db, a, date);
  assertCanClose(report);
  if (
    await db.dayCloseDetails.findFirst({
      where: { client_id, day_close_date: { gte: businessDayRange(date).lt } },
    })
  )
    throw new Error("Day is earlier than the last close.");
  requireOpenDay(await restaurantDayStatus(db, client_id, date));
  const stamp = businessDateText(now) === report.date ? now : date;
  await db.dayCloseDetails.create({
    data: {
      client_id,
      user_id,
      day_close_date: stamp,
      created_at: now,
      updated_at: now,
    },
  });
  const description = JSON.stringify({
    ...report,
    closed: true,
    closedBy: a.user.name || "Staff " + user_id,
    closedAt: now.toISOString(),
  });
  await db.audits.create({
    data: {
      client_id,
      user_id,
      type: key(date),
      description,
      created_at: now,
      updated_at: now,
    },
  });
  return { closedAt: now };
}

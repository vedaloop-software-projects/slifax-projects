import assert from "node:assert/strict";
import { test } from "node:test";
import type { Account } from "../../../models/auth/contracts.ts";
import { defaultDiningPolicy } from "../../../models/kot/dining/policy.ts";
import { PrismaKotAdvancedStore } from "../../../models/kot/advanced-store.ts";
import { PrismaKotStore } from "../../../models/kot/prisma-store.ts";

const account = { client: { id: 7n }, user: { id: 3n } } as Account;
const instant = (time: string) => new Date(`2026-12-02T${time}:00Z`);

function restaurant() {
  type Row = Record<string, any>;
  const bookings: Row[] = [];
  const sessions: Row[] = [];
  const kots: Row[] = [];
  const items: Row[] = [];
  const drafts: Row[] = [];
  const bills: Row[] = [];
  const archivedBills: Row[] = [];
  const tables = [1n, 2n].map(id => ({ id, capacity: 6, table_under_maintenance: 0, floor_id: 1n, table_type_id: 1n }));
  let policy = { ...defaultDiningPolicy };
  let locks = 0;
  let queue = Promise.resolve();
  const matches = (row: Row, where: Row = {}): boolean => Object.entries(where).every(([key, condition]) => {
    if (key === "OR") return condition.some((item: Row) => matches(row, item));
    if (key === "NOT") return !Object.keys(condition).some(name => row[name] == null);
    if (condition && typeof condition === "object" && !(condition instanceof Date)) {
      if ("in" in condition) return condition.in.includes(row[key]);
      if ("not" in condition) return row[key] !== condition.not;
      if ("lt" in condition) return row[key] < condition.lt;
    }
    return row[key] === condition;
  });
  const collection = (rows: Row[]) => ({
    aggregate: async () => ({ _min: { bill_date: null, kot_date: null, checkin_time: null } }),
    findFirst: async ({ where }: Row) => rows.find(row => matches(row, where)) ?? null,
    findMany: async ({ where }: Row) => rows.filter(row => matches(row, where)).slice()
      .sort((a, b) => +a.reservation_time - +b.reservation_time),
    create: async ({ data }: Row) => {
      const row = { id: BigInt(rows.length + 1), checkout_time: null, departed_at: null, cleaned_at: null,
        arrived_at: null, hold_until: null, ...data };
      rows.push(row);
      return row;
    },
    update: async ({ where, data }: Row) => Object.assign(rows.find(row => matches(row, where))!, data),
    updateMany: async ({ where, data }: Row) => {
      const selected = rows.filter(row => matches(row, where));
      selected.forEach(row => Object.assign(row, data));
      return { count: selected.length };
    },
  });
  const database = {
    $queryRaw: async (sql: TemplateStringsArray, client: bigint) => {
      assert.match(sql.join("?"), /FOR UPDATE/);
      assert.equal(client, account.client.id);
      locks++;
      return [{ id: client }];
    },
    $transaction: <T>(run: (db: unknown) => Promise<T>) => {
      const result = queue.then(() => run(database));
      queue = result.then(() => undefined, () => undefined);
      return result;
    },
    reservationDiningSettings: { findUnique: async () => ({ policy }) },
    tableReservations: collection(bookings),
    tableSessions: collection(sessions),
    kotMast: { ...collection(kots), count: async ({ where }: Row) => kots.filter(row => matches(row, where)).length },
    kotTran: collection(items),
    kotBillMast: collection(bills),
    kotPrevBillMast: collection(archivedBills),
    kotTempTran: { deleteMany: async ({ where }: Row) => {
      for (let i = drafts.length - 1; i >= 0; i--) {
        if (matches(drafts[i]!, where)) drafts.splice(i, 1);
      }
    } },
    productControls: collection([]),
    products: collection([{ id: 5n, client_id: 7n, status: 1, trash: 0 }]),
    productVariants: collection([{ id: 6n, product_id: 5n, client_id: 7n, status: 1, trash: 0, dine_in_price: 50 }]),
    clientUsers: collection([
      { id: 3n, client_id: 7n, role_id: 3, name: "Raj", status: 1, trash: 0 },
      { id: 10n, client_id: 7n, role_id: 1, name: "Mira", status: 1, trash: 0 },
      { id: 11n, client_id: 8n, role_id: 2, name: "Other tenant", status: 1, trash: 0 },
    ]),
    clientRoles: collection([{ id: 1n, client_id: 7n, role_title: "Waiter", status: 1, trash: 0 }]),
    tables: { findFirst: async ({ where }: Row) => tables.find(table => table.id === where.id) ?? null,
      findMany: async () => tables },
    floors: { findMany: async () => [] },
    tableTypes: { findMany: async () => [] },
    dayCloseDetails: { findFirst: async () => null },
    customers: { findFirst: async () => ({ id: 9n, customer_name: "Guest", mobile: "9876543210" }) },
  };
  return {
    store: new PrismaKotStore(database as never), bookings, sessions, kots,
    items, drafts, bills, archivedBills,
    cancel: (kotId: number, kotTranId: number) =>
      new PrismaKotAdvancedStore(database as never).execute("cancelKotItem", account, { kotId, kotTranId }),
    customize: (next: Partial<typeof defaultDiningPolicy>) => { policy = { ...policy, ...next }; },
    lockCount: () => locks,
  };
}

const booking = (time: string, tableId = 1n) => ({
  tableId, at: instant(time), duration: undefined, persons: 4,
  customerName: "Guest", customerMobile: "9876543210", remarks: null,
});
const request = (reservationId: bigint) => ({ reservationId, items: [], remarks: null, arrivalConfirmed: true });

test("competing bookings are serialized, request retries are safe, and disabling affects new bookings", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: instant("12:00") });
  const { store, bookings, customize, lockCount } = restaurant();
  const first = { ...booking("14:00"), requestKey: "booking-1" };
  assert.deepEqual(await Promise.all([
    store.createReservation(account, first),
    store.createReservation(account, booking("14:15")),
  ]), ["created", "conflict"]);
  assert.equal(await store.createReservation(account, first), "created");
  assert.equal(bookings.length, 1);
  customize({ enabled: false, diningMinutes: 120 });
  assert.equal(await store.createReservation(account, booking("19:00")), "disabled");
  assert.equal(await store.updateReservation(account, 1n, booking("19:00", 2n)), "updated");
  assert.equal(bookings[0]!.duration_minutes, 90);
  assert.equal(bookings[0]!.table_id, 2n);
  assert.equal(lockCount(), 5);
});

function occupiedRestaurant() {
  const venue = restaurant();
  const scope = { client_id: 7n, table_session_id: 1n };
  venue.sessions.push({ id: 1n, client_id: 7n, table_id: 1n, session_status: 1, checkout_time: null,
    bill_no: null, bill_date: null, customer_id: 9n, checkin_time: new Date(), dining_policy: defaultDiningPolicy });
  venue.kots.push({ ...scope, id: 1n, kot_status: 1 });
  venue.items.push({ id: 1n, client_id: 7n, kot_id: 1n, item_status: 1 });
  venue.drafts.push({ ...scope, user_id: 3n }, { ...scope, user_id: 4n }, { ...scope, table_session_id: 2n });
  const table = async () => (await venue.store.layout(7n, {}, 10)).rows.find(row => row.tableId === 1);
  return { ...venue, scope, table };
}

test("live layout recovers a previously cancelled single-item session and leaves the next empty session open", async () => {
  const { table, store, sessions, items, kots, drafts } = occupiedRestaurant();
  items[0]!.item_status = 5;
  kots[0]!.kot_status = 5;
  assert.equal((await table())?.statusName, "Available");
  assert.equal(sessions[0]!.session_status, 3);
  assert.deepEqual(drafts.map(row => row.table_session_id), [2n]);
  assert.equal(typeof await store.startSession(account, { tableId: 1n, persons: 2, items: [], remarks: null }), "object");
  assert.equal((await table())?.statusName, "Occupied");
  assert.equal((await store.table(7n, 1n))?.session?.id, 2);
});

test("table details recheck individual lines before recovering a cancelled ticket", async () => {
  const { store, items, kots } = occupiedRestaurant();
  kots[0]!.kot_status = 5;
  items[0]!.item_status = 4;
  assert.equal((await store.table(7n, 1n))?.session?.id, 1);
  items[0]!.item_status = 5;
  assert.equal((await store.table(7n, 1n))?.session, null);
});

test("only the last cancellation across all KOTs releases the table and clears its drafts", async () => {
  const { store, sessions, items, drafts, kots, scope, cancel, table } = occupiedRestaurant();
  items.push({ id: 2n, client_id: 7n, kot_id: 1n, item_status: 2 },
    { id: 3n, client_id: 7n, kot_id: 2n, item_status: 3 });
  kots.push({ ...scope, id: 2n, kot_status: 3 });
  assert.deepEqual(await cancel(1, 1), { status: 5 });
  assert.equal((await table())?.statusName, "Occupied");
  assert.deepEqual(await cancel(1, 2), { status: 5 });
  assert.equal((await table())?.statusName, "Occupied");
  assert.equal(drafts.length, 3);
  assert.deepEqual(await cancel(2, 3), { status: 5, closedSession: { sessionId: 1, tableId: 1 } });
  assert.equal((await table())?.statusName, "Available");
  assert.ok(sessions[0]!.checkout_time instanceof Date);
  assert.equal(sessions[0]!.bill_no, null);
  assert.deepEqual(drafts.map(row => row.table_session_id), [2n]);
  assert.deepEqual(kots.map(row => row.kot_status), [5, 5]);
  assert.equal(typeof await store.startSession(account, { tableId: 1n, persons: 2, items: [], remarks: null }), "object");
  assert.deepEqual(await cancel(2, 3), { status: 5 });
  assert.equal((await table())?.statusName, "Occupied");
  const fresh = await store.sessionData(7n, sessions[1]!.id);
  assert.equal(fresh?.customerId, null);
  assert.deepEqual(fresh?.kots, []);
});

test("fully cancelling a single KOT respects an active reservation hold", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: instant("12:00") });
  const { store, table, cancel } = occupiedRestaurant();
  assert.equal(await store.createReservation(account, booking("14:00")), "created");
  t.mock.timers.setTime(+instant("14:00"));
  await cancel(1, 1);
  assert.equal((await table())?.statusName, "Reserved");
  assert.equal((await table())?.walkInAllowed, false);
});

test("served lines and current or archived billing records prevent cancellation release", async () => {
  for (const reason of ["served", "bill", "archived", "direct"]) {
    const { items, kots, drafts, bills, archivedBills, scope, cancel, table } = occupiedRestaurant();
    if (reason === "served") items.push({ id: 2n, client_id: 7n, kot_id: 1n, item_status: 4 });
    if (reason === "bill") bills.push(scope);
    if (reason === "archived") archivedBills.push(scope);
    if (reason === "direct") kots[0]!.table_session_id = null;
    assert.deepEqual(await cancel(1, 1), { status: 5 });
    assert.equal((await table())?.statusName, "Occupied", reason);
    assert.equal(drafts.length, 3);
  }
});

test("paid checkout makes an unreserved table available for the next session", async () => {
  const { store, sessions, kots } = restaurant();
  const walkIn = { tableId: 1n, persons: 2, items: [], remarks: null };
  const table = async () => (await store.layout(7n, {}, 10)).rows.find(row => row.tableId === 1);
  assert.equal(typeof await store.startSession(account, walkIn), "object");
  assert.equal((await table())?.statusName, "Occupied");
  Object.assign(sessions[0]!, { session_status: 2, checkout_time: new Date(), customer_id: 9n });
  kots.push({ id: 1n, client_id: 7n, table_session_id: sessions[0]!.id, kot_status: 4 });
  const available = await table();
  assert.equal(available?.statusName, "Available");
  assert.equal(available?.walkInAllowed, true);
  assert.equal(typeof await store.startSession(account, walkIn), "object");
  assert.equal(sessions.length, 2);
  assert.notEqual(sessions[0]!.id, sessions[1]!.id);
  assert.equal(await store.sessionData(7n, sessions[0]!.id), null);
  const next = await store.sessionData(7n, sessions[1]!.id);
  assert.deepEqual(next?.kots, []);
  assert.equal(next?.customerId, null);
  assert.equal(next?.customerName, null);
  assert.equal(next?.customerMobile, null);
});

test("walk-in exactly fits before a hold, overrun preserves occupancy, checkout releases occupancy during a hold", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: instant("12:16") });
  const { store, sessions } = restaurant();
  assert.equal(await store.createReservation(account, booking("14:00")), "created");
  const walkIn = { tableId: 1n, persons: 3, items: [], remarks: null, requestKey: "walk-in" };
  assert.equal(await store.startSession(account, walkIn), "reserved");
  t.mock.timers.setTime(+instant("12:15"));
  const started = await store.startSession(account, walkIn);
  assert.equal(typeof started, "object");
  assert.deepEqual(await store.startSession(account, walkIn), started);
  t.mock.timers.setTime(+instant("14:00"));
  const layout = await store.layout(7n, {}, 10);
  assert.equal(layout.rows[0]?.occupancy?.overrun, true);
  assert.equal(layout.rows[0]?.reservationConflict, true);
  assert.equal(await store.reservationArrival(account, 1n), "updated");
  assert.equal(await store.startSession(account, request(1n)), "occupied");
  assert.equal(await store.updateOccupancy(account, 1n, "departed"), "invalid_occupancy");

  // The checkout regression test exercises the real save path. Its committed state is simulated here.
  Object.assign(sessions[0]!, { session_status: 2, checkout_time: new Date() });
  const released = (await store.layout(7n, {}, 10)).rows[0];
  assert.equal(released?.statusName, "Reserved");
  assert.ok(!released?.occupancy);
  assert.equal(released?.walkInAllowed, false);
  t.mock.timers.setTime(+instant("14:20"));
  const [guest, replay] = await Promise.all([store.startSession(account, request(1n)), store.startSession(account, request(1n))]);
  assert.equal(typeof guest, "object");
  assert.deepEqual(replay, guest);
  assert.equal(sessions.length, 2);
});

test("a custom hold length agrees across table layout, walk-in enforcement, and reservation check-in", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: instant("12:50") });
  const { store, customize, sessions } = restaurant();
  customize({ holdMinutes: 25, diningMinutes: 45, cleaningMinutes: 10, allowEarlyCheckIn: false });
  assert.equal(await store.createReservation(account, booking("14:00")), "created");
  const table = async () => (await store.layout(7n, {}, 10)).rows.find(row => row.tableId === 1);
  const walkIn = { tableId: 1n, persons: 2, items: [], remarks: null };
  const early = await table();
  assert.equal(early?.statusName, "Available");
  assert.equal(early?.walkInAllowed, true);
  assert.equal(early?.nextReservation?.holdFrom.toISOString(), instant("13:35").toISOString());

  t.mock.timers.setTime(+instant("12:51"));
  assert.equal((await table())?.walkInAllowed, false);
  assert.equal(await store.startSession(account, walkIn), "reserved");
  t.mock.timers.setTime(+instant("13:35"));
  assert.equal((await table())?.statusName, "Reserved");
  assert.equal(await store.startSession(account, walkIn), "reserved");
  assert.equal(await store.startSession(account, request(1n)), "early");
  t.mock.timers.setTime(+instant("14:00"));
  const checkedIn = await store.startSession(account, request(1n));
  assert.equal(typeof checkedIn, "object");
  assert.equal((await table())?.statusName, "Occupied");
  assert.equal(sessions.length, 1);
});

test("early check-in, grace expiry, hold extension, cancellation, and automatic no-show", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: instant("12:00") });
  const { store, customize, bookings } = restaurant();
  customize({ allowEarlyCheckIn: true, earlyArrivalMinutes: 20 });
  assert.equal(await store.createReservation(account, booking("14:00")), "created");
  customize({ autoReleaseNoShow: true });
  assert.equal(await store.createReservation(account, booking("14:00", 2n)), "created");
  assert.equal(await store.markReservationNoShow(account, 1n), false);
  t.mock.timers.setTime(+instant("13:39"));
  assert.equal(await store.startSession(account, request(1n)), "early");
  t.mock.timers.setTime(+instant("13:40"));
  assert.equal(await store.startSession(account, { ...request(1n), arrivalConfirmed: false }), "arrival_required");
  assert.equal(typeof await store.startSession(account, request(1n)), "object");

  t.mock.timers.setTime(+instant("14:16"));
  assert.equal(await store.startSession(account, request(2n)), "late");
  await store.layout(7n, {}, 10);
  assert.equal(bookings[1]?.reservation_status, 2);
  assert.equal(await store.markReservationNoShow(account, 2n), true);
  customize({ autoReleaseNoShow: false });
  assert.equal(await store.createReservation(account, booking("15:00", 2n)), "created");
  assert.equal(await store.createReservation(account, booking("17:24", 2n)), "created");
  assert.equal(await store.extendReservationHold(account, 3n, instant("15:40")), "conflict");
  assert.equal(await store.cancelReservation(account, 4n, null), true);
  assert.equal(await store.extendReservationHold(account, 3n, instant("15:40")), "updated");
  t.mock.timers.setTime(+instant("15:30"));
  assert.equal(typeof await store.startSession(account, request(3n)), "object");
});


test("table moves retain the dining session and respect the destination booking", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: instant("12:00") });
  const { store, sessions, bookings } = restaurant();
  assert.equal(await store.createReservation(account, booking("14:00")), "created");
  assert.equal(await store.createReservation(account, booking("14:30", 2n)), "created");
  t.mock.timers.setTime(+instant("14:00"));
  const started = await store.startSession(account, request(1n));
  assert.equal(typeof started, "object");
  assert.equal(await store.shift(account, 1n, 2n), "reserved");
  assert.equal(await store.cancelReservation(account, 2n, null), true);
  assert.equal(await store.shift(account, 1n, 2n), "shifted");
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.table_id, 2n);
  assert.equal(bookings[0]?.table_id, 2n);
  assert.equal(await store.createReservation(account, booking("15:00", 2n)), "conflict");
});


test("previous-day pending KOTs stay visible and session details carry tenant-scoped customer and waiter data", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: instant("12:00") });
  const { store, sessions, kots } = restaurant();
  const input = {
    tableId: 1n, items: [], remarks: null, persons: 2,
    customerName: "Guest", customerMobile: "9876543210",
  };
  assert.deepEqual(await store.listWaiters(7n, 20), { rows: [{ id: 10, name: "Mira" }], truncated: false });
  assert.equal(await store.startSession(account, { ...input, waiterId: 11n }), "waiter_missing");
  assert.equal(sessions.length, 0);
  const result = await store.startSession(account, { ...input, waiterId: 10n });
  assert.notEqual(typeof result, "string");
  assert.equal(sessions[0]?.waiter_id, 10n);
  assert.equal(await store.assignWaiter(account, 1n, 11n), "waiter_missing");
  assert.equal(await store.assignWaiter(account, 99n, 10n), "session_missing");
  assert.equal(await store.assignWaiter(account, 1n, 10n), "updated");
  const createdAt = new Date("2026-12-01T12:00:00Z");
  kots.push({ id: 15n, client_id: 7n, table_session_id: 1n, kot_no: "3", kot_status: 1, created_at: createdAt });
  const all = await store.allSessions(7n, undefined, 20);
  assert.equal(all.rows[0]?.kots[0]?.createdAt, createdAt.toISOString());
  assert.equal(all.rows[0]?.kots[0]?.kotStatus, 1);
  assert.equal(all.rows[0]?.customerName, "Guest");
  assert.equal(all.rows[0]?.waiterName, "Mira");
  assert.equal(await store.assignWaiter(account, 1n, null), "updated");
  assert.equal(sessions[0]?.waiter_id, null);
});

test("KOT assigns the signed-in user or the selected waiter to both session and ticket", async () => {
  for (const waiterId of [undefined, 3n, 10n]) {
    const { store, sessions, kots } = restaurant();
    const result = await store.startSession(account, {
      tableId: 1n, persons: 2, remarks: null, waiterId,
      items: [{ productId: 5n, variantId: 6n, qty: 1, price: 50, remarks: null }],
    });
    assert.equal(typeof result, "object");
    assert.equal(sessions[0]?.waiter_id, waiterId ?? 3n);
    assert.equal(kots[0]?.waiter_id, waiterId ?? 3n);
    assert.equal((await store.sessionData(7n, sessions[0]!.id))?.waiterName, waiterId === 10n ? "Mira" : "Raj");
  }
});

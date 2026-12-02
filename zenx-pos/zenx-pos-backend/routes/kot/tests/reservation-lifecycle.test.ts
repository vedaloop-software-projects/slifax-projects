import assert from "node:assert/strict";
import { test } from "node:test";
import type { Account } from "../../../models/auth/contracts.ts";
import { defaultDiningPolicy } from "../../../models/kot/dining-policy.ts";
import { PrismaKotStore } from "../../../models/kot/prisma-store.ts";

const account = { client: { id: 7n }, user: { id: 3n } } as Account;
const instant = (time: string) => new Date(`2026-12-02T${time}:00Z`);

function restaurant() {
  type Row = Record<string, any>;
  const bookings: Row[] = [];
  const sessions: Row[] = [];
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
    kotMast: { updateMany: async () => ({ count: 1 }) },
    tables: { findFirst: async ({ where }: Row) => tables.find(table => table.id === where.id) ?? null,
      findMany: async () => tables },
    floors: { findMany: async () => [] },
    tableTypes: { findMany: async () => [] },
    dayCloseDetails: { findFirst: async () => null },
    customers: { findFirst: async () => ({ id: 9n }) },
  };
  return {
    store: new PrismaKotStore(database as never), bookings, sessions,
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

test("walk-in exactly fits before a hold, overrun preserves occupancy, payment requires departure and cleaning", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: instant("12:01") });
  const { store, sessions } = restaurant();
  assert.equal(await store.createReservation(account, booking("14:00")), "created");
  const walkIn = { tableId: 1n, persons: 3, items: [], remarks: null, requestKey: "walk-in" };
  assert.equal(await store.startSession(account, walkIn), "reserved");
  t.mock.timers.setTime(+instant("12:00"));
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
  assert.equal(await store.startSession(account, request(1n)), "occupied");
  assert.equal(await store.updateOccupancy(account, 1n, "cleaned"), "invalid_occupancy");
  assert.equal(await store.updateOccupancy(account, 1n, "departed"), "updated");
  assert.equal(await store.startSession(account, request(1n)), "occupied");
  assert.equal(await store.updateOccupancy(account, 1n, "cleaned"), "updated");
  t.mock.timers.setTime(+instant("14:20"));
  const [guest, replay] = await Promise.all([store.startSession(account, request(1n)), store.startSession(account, request(1n))]);
  assert.equal(typeof guest, "object");
  assert.deepEqual(replay, guest);
  assert.equal(sessions.length, 2);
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
  assert.equal(await store.createReservation(account, booking("17:30", 2n)), "created");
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

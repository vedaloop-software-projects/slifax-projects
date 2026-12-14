import test from "node:test";
import assert from "node:assert/strict";
import { bookingPolicy, defaultDiningPolicy, diningPolicySchema, reservationWindow, windowsOverlap } from "../../../models/kot/dining-policy.ts";

test("reservation policy defaults and persisted snapshots are independent of later tenant edits", () => {
  const saved = { ...defaultDiningPolicy, enabled: false, allowEarlyCheckIn: true, earlyArrivalMinutes: 30 };
  assert.equal(diningPolicySchema.safeParse(saved).success, true);
  assert.equal(diningPolicySchema.safeParse({ ...saved, cleaningMinutes: -1 }).success, false);
  assert.equal(bookingPolicy(null).diningMinutes, 90);
  assert.equal(bookingPolicy(null).allowEarlyCheckIn, true);
  assert.equal(bookingPolicy(null).earlyArrivalMinutes, 15);
  const start = new Date("2026-12-02T14:30:00Z");
  const booking = { reservation_time: start, duration_minutes: 60, dining_policy: saved, hold_until: null };
  const window = reservationWindow(booking);
  assert.equal(window.holdFrom.toISOString(), "2026-12-02T14:15:00.000Z");
  assert.equal(window.earlyFrom.toISOString(), "2026-12-02T14:00:00.000Z");
  assert.equal(window.lateUntil.toISOString(), "2026-12-02T14:45:00.000Z");
  assert.equal(window.endsAt.toISOString(), "2026-12-02T16:00:00.000Z");
  assert.equal(window.policy.autoReleaseNoShow, false);
});

test("consecutive reservation holds permit equality and reject a one-minute overlap", () => {
  const booking = {
    reservation_time: new Date("2026-12-02T14:30:00Z"),
    duration_minutes: 90, dining_policy: defaultDiningPolicy,
    hold_until: new Date("2026-12-02T15:00:00Z"),
  };
  const first = reservationWindow(booking);
  const second = reservationWindow({
    ...booking, hold_until: null, reservation_time: new Date("2026-12-02T17:00:00Z"),
  });
  assert.equal(windowsOverlap(first.holdFrom, first.endsAt, second.holdFrom, second.endsAt), false);
  assert.equal(windowsOverlap(first.holdFrom, first.endsAt, new Date(+second.holdFrom - 60_000), second.endsAt), true);
});

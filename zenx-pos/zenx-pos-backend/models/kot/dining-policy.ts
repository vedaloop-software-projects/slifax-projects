import { z } from "zod";
import type { Prisma, PrismaClient } from "@prisma/client";

const minutes = z.number().int().min(0).max(1440);
export const diningPolicySchema = z.object({
  enabled: z.boolean(),
  diningMinutes: minutes.min(1),
  // Keep accepting legacy settings and booking snapshots without adding a cleaning gap.
  cleaningMinutes: minutes.default(0).transform((): number => 0),
  holdMinutes: minutes,
  graceMinutes: minutes,
  allowEarlyCheckIn: z.boolean(),
  earlyArrivalMinutes: minutes,
  autoReleaseNoShow: z.boolean(),
});

export type DiningPolicy = z.infer<typeof diningPolicySchema>;
export const defaultDiningPolicy: DiningPolicy = {
  enabled: true,
  diningMinutes: 90,
  cleaningMinutes: 0,
  holdMinutes: 15,
  graceMinutes: 15,
  allowEarlyCheckIn: true,
  earlyArrivalMinutes: 15,
  autoReleaseNoShow: false,
};

export function bookingPolicy(snapshot: unknown): DiningPolicy {
  const parsed = diningPolicySchema.safeParse(snapshot);
  return parsed.success ? parsed.data : defaultDiningPolicy;
}

export async function readDiningPolicy(db: PrismaClient | Prisma.TransactionClient, clientId: bigint) {
  return bookingPolicy((await db.reservationDiningSettings.findUnique({
    where: { client_id: clientId },
  }))?.policy);
}

export const addMinutes = (at: Date, minutes: number) => new Date(+at + minutes * 60_000);

export function reservationWindow(row: {
  reservation_time: Date;
  duration_minutes: number;
  dining_policy: unknown;
  hold_until: Date | null;
}) {
  const policy = bookingPolicy(row.dining_policy);
  const start = row.reservation_time;
  const grace = addMinutes(start, policy.graceMinutes);
  const lateUntil = row.hold_until && row.hold_until > grace ? row.hold_until : grace;
  return {
    policy,
    holdFrom: addMinutes(start, -policy.holdMinutes),
    earlyFrom: addMinutes(start, policy.allowEarlyCheckIn ? -policy.earlyArrivalMinutes : 0),
    lateUntil,
    endsAt: addMinutes(lateUntil, row.duration_minutes + policy.cleaningMinutes),
  };
}

export function windowsOverlap(start: Date, end: Date, otherStart: Date, otherEnd: Date) {
  return start < otherEnd && otherStart < end;
}

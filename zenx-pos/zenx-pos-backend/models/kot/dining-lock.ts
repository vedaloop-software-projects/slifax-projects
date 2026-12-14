import { Prisma, type PrismaClient } from "@prisma/client";

export type DiningDatabase = PrismaClient | Prisma.TransactionClient;

// One tenant lock orders reservation, seating and dining checkout writes consistently.
export async function lockDining(db: DiningDatabase, clientId: bigint) {
  await db.$queryRaw`SELECT id FROM users WHERE id = ${clientId} FOR UPDATE`;
}

export function occupiedSessions(): Prisma.TableSessionsWhereInput {
  return {
    OR: [
      { session_status: 1, checkout_time: null },
      { session_status: 2, NOT: { dining_policy: { equals: Prisma.DbNull } }, cleaned_at: null },
    ],
  };
}


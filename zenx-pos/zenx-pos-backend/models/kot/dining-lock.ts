import type { Prisma, PrismaClient } from "@prisma/client";

export type DiningDatabase = PrismaClient | Prisma.TransactionClient;

// One tenant lock orders reservation, seating and dining checkout writes consistently.
export async function lockDining(db: DiningDatabase, clientId: bigint) {
  await db.$queryRaw`SELECT id FROM users WHERE id = ${clientId} FOR UPDATE`;
}

export function occupiedSessions(): Prisma.TableSessionsWhereInput {
  return { session_status: 1, checkout_time: null };
}


import type { Prisma, PrismaClient } from "@prisma/client";

export type DiningDatabase = PrismaClient | Prisma.TransactionClient;

// One tenant lock orders reservation, seating and dining checkout writes consistently.
export async function lockDining(db: DiningDatabase, clientId: bigint) {
  await db.$queryRaw`SELECT id FROM users WHERE id = ${clientId} FOR UPDATE`;
}

export function occupiedSessions(): Prisma.TableSessionsWhereInput {
  return { session_status: 1, checkout_time: null };
}

// Caller holds lockDining in the same transaction as the final item cancellation.
export async function closeCancelledSession(
  db: Prisma.TransactionClient, clientId: bigint, sessionId: bigint, userId: bigint | null, now: Date,
) {
  const session = await db.tableSessions.findFirst({
    where: { id: sessionId, client_id: clientId, ...occupiedSessions(), bill_no: null, bill_date: null },
    select: { table_id: true },
  });
  if (!session) return null;

  const scope = { client_id: clientId, table_session_id: sessionId };
  const tickets = await db.kotMast.findMany({
    where: scope, select: { id: true, kot_status: true, direct_bill_id: true },
  });
  if (!tickets.length || tickets.some(ticket => ticket.kot_status !== 5 || ticket.direct_bill_id != null)) return null;
  const remaining = await db.kotTran.findFirst({
    where: { client_id: clientId, kot_id: { in: tickets.map(ticket => ticket.id) }, item_status: { not: 5 } },
    select: { id: true },
  });
  if (remaining) return null;

  // Any issued bill must go through billing, including a partially settled bill.
  const bill = { where: scope, select: { id: true } };
  if (await db.kotBillMast.findFirst(bill) || await db.kotPrevBillMast.findFirst(bill)) return null;

  await db.tableSessions.update({
    where: { id: sessionId },
    data: { session_status: 3, checkout_time: now, updated_by: userId, updated_at: now },
  });
  await db.kotTempTran.deleteMany({ where: scope });
  return { sessionId: Number(sessionId), tableId: Number(session.table_id) };
}

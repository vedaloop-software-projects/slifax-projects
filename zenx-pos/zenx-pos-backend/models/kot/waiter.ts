import type { Prisma } from "@prisma/client";

export async function findActiveWaiter(db: Prisma.TransactionClient, clientId: bigint, id: bigint) {
  const user = await db.clientUsers.findFirst({
    where: { id, client_id: clientId, status: 1, trash: 0 },
    select: { id: true, role_id: true, name: true },
  });
  if (!user) return null;
  const role = await db.clientRoles.findFirst({
    where: { id: BigInt(user.role_id), client_id: clientId, status: 1, trash: 0 },
    select: { role_title: true },
  });
  return role?.role_title?.trim().toLowerCase() === "waiter" ? user : null;
}

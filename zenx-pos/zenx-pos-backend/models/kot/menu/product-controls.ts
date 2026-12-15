import type { Prisma } from "@prisma/client";

// Older products without a control row stay available until explicitly disabled.
export async function disabledKotProducts(db: Prisma.TransactionClient, clientId: bigint, ids?: bigint[]) {
  const rows = await db.productControls.findMany({
    where: { client_id: clientId, kot_required: 0, ...(ids ? { product_id: { in: ids } } : {}) },
    select: { product_id: true },
  });
  return rows.map(row => row.product_id);
}

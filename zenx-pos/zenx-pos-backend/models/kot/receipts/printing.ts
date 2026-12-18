import { snapshot } from '../combos.ts'
import type { Prisma, KotMast } from '@prisma/client';
import { readPrinting } from '../../settings/printing.ts';

type Db = Prisma.TransactionClient;
const n = Number;
const statusName = (x: number) =>
  ['Unknown', 'Pending', 'Preparing', 'Ready', 'Served', 'Cancelled'][x] ?? 'Unknown';

export async function ticketRows(db: Db, c: bigint, kots: KotMast[], lineIds?: bigint[]) {
  const items = await db.kotTran.findMany({
    where: { client_id: c, kot_id: { in: kots.map(k => k.id) }, ...(lineIds ? {id: {in:lineIds}} : {}) },
    orderBy: { id: 'asc' },
  });
  const lines = await printLines(db, c, items);
  return kots.map(k => ({
    kotId: n(k.id), kotNo: k.kot_no, kotStatus: k.kot_status,
    kotStatusName: statusName(k.kot_status),
    createdAt: k.created_at?.toISOString() ?? null, remarks: k.remarks,
    items: lines.filter((_, i) => items[i]!.kot_id === k.id),
  }));
}

type Line = { combo_snapshot?: unknown; product_id: bigint; variant_id: bigint; qty: unknown; price: unknown;
  id?: bigint; item_status?: number; remarks?: string | null; amount?: unknown };

export async function printLines(db: Db, c: bigint, items: Line[]) {
  const products = await db.products.findMany({
    where: { client_id: c, id: { in: items.map(x => x.product_id) } },
  });
  const variants = await db.productVariants.findMany({
    where: { client_id: c, id: { in: items.map(x => x.variant_id) } },
  });
  return items.map(x => ({
    ...(x.combo_snapshot && !snapshot(x.combo_snapshot)?.addOns ? { combo: snapshot(x.combo_snapshot) } : {}),
    kotTranId: Number(x.id ?? 0), productId: Number(x.product_id),
    categoryId: Number(products.find(p => p.id === x.product_id)?.category_id) || null,
    productFullName: products.find(p => p.id === x.product_id)?.product_full_name ?? null,
    variantId: Number(x.variant_id),
    packSize: variants.find(v => v.id === x.variant_id)?.pack_size ?? null,
    qty: Number(x.qty), price: Number(x.price),
    amount: Number(x.amount ?? Number(x.qty) * Number(x.price)),
    itemStatus: x.item_status ?? 1, itemStatusName: statusName(x.item_status ?? 1),
    remarks: [snapshot(x.combo_snapshot)?.addOns?.map(a => '+ ' + a.name).join(', '), x.remarks].filter(Boolean).join('\n') || null,
  }));
}

// Once the first ticket exists, even a legacy NULL snapshot is authoritative.
export async function sessionPrinting(db: Db, client_id: bigint, session?: bigint) {
  const first = session && await db.kotMast.findFirst({
    where: {client_id, table_session_id: session}, orderBy: {id:'asc'},
  });
  if (first) return { raw: first.printing ?? null, disabled: false };
  const settings = await db.kotSettings?.findFirst({where:{client_id}});
  return { raw: settings?.printing ?? null, disabled: !!settings?.printing && !settings.enable_kot };
}

export async function orderPrint(db: Db, kot: KotMast, lineIds?: bigint[]) {
  const printing = readPrinting(kot.printing);
  if (!printing || (!printing.kitchen && (lineIds || (!printing.customerOrder && !printing.waiter)))) return {};
  const [ticket] = await ticketRows(db, kot.client_id, [kot], lineIds);
  if (!ticket?.items.length) return {};
  const table = kot.table_id != null ? await db.tables.findFirst({where:{client_id:kot.client_id,id:kot.table_id}}) : null;
  const waiter = kot.waiter_id != null ? await db.clientUsers.findFirst({where:{client_id:kot.client_id,id:kot.waiter_id}}) : null;
  return { printEvent: { printing, kind: lineIds ? 'cancel' : 'order', kot: ticket,
    tableName: table?.table_name ?? kot.remarks, waiterName: waiter?.name } };
}

import type { Prisma, PrismaClient } from "@prisma/client";
import type { Account } from "../auth/contracts.ts";
import type {
  DiscountResult,
  ItemDiscountInput,
  ItemDiscountRow,
  ItemListFilter,
} from "./contracts.ts";

export class PrismaItemDiscountStore {
  protected readonly prisma: PrismaClient;
  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }
  private async validate(
    tx: Prisma.TransactionClient,
    clientId: bigint,
    value: ItemDiscountInput,
  ): Promise<DiscountResult | { productName: string }> {
    const product = await tx.products.findFirst({
      where: { id: value.productId, client_id: clientId, status: 1, trash: 0 },
    });
    if (!product) return "product_missing";
    const variant = await tx.productVariants.findFirst({
      where: {
        id: value.variantId,
        product_id: value.productId,
        client_id: clientId,
        status: 1,
        trash: 0,
      },
    });
    if (!variant) return "variant_missing";
    if (value.freeQty === 0 && value.discountValue > Number(variant.sale_price))
      return "discount_too_high";
    if (value.freeQty > 0) {
      const freeProduct = await tx.products.findFirst({
        where: {
          id: value.freeProductId,
          client_id: clientId,
          status: 1,
          trash: 0,
        },
      });
      if (!freeProduct) return "free_product_missing";
      const rewardVariant = await tx.productVariants.findFirst({
        where: {
          id: value.freeVariantId,
          product_id: value.freeProductId,
          client_id: clientId,
          status: 1,
          trash: 0,
        },
      });
      if (!rewardVariant) return "free_variant_missing";
      if (value.discountValue > Number(rewardVariant.sale_price))
        return "discount_too_high";
    }
    return { productName: product.product_full_name };
  }
  private duplicate(
    tx: Prisma.TransactionClient,
    clientId: bigint,
    value: ItemDiscountInput,
    exclude?: bigint,
  ) {
    return tx.itemWiseDiscounts.findFirst({
      where: {
        client_id: clientId,
        product_id: value.productId,
        variant_id: value.variantId,
        ...(exclude ? { id: { not: exclude } } : {}),
        from_date: { lte: value.toDate },
        to_date: { gte: value.fromDate },
      },
    });
  }
  async createItem(
    account: Account,
    value: ItemDiscountInput,
  ): Promise<DiscountResult> {
    return this.prisma.$transaction(async (tx) => {
      const valid = await this.validate(tx, account.client.id, value);
      if (typeof valid === "string") return valid;
      if (await this.duplicate(tx, account.client.id, value)) return "overlap";
      const now = new Date();
      await tx.itemWiseDiscounts.create({
        data: {
          client_id: account.client.id,
          product_id: value.productId,
          variant_id: value.variantId,
          purchase_qty: value.purchaseQty,
          free_product_id: value.freeProductId,
          free_variant_id: value.freeVariantId,
          free_qty: value.freeQty,
          discount_percentage: value.discountPercentage,
          discount_value: value.discountValue,
          from_date: value.fromDate,
          to_date: value.toDate,
          status: value.status,
          created_by: Number(account.user.id),
          updated_by: Number(account.user.id),
          created_at: now,
          updated_at: now,
        },
      });
      await tx.audits.create({
        data: {
          client_id: account.client.id,
          user_id: account.user.id,
          type: "add",
          description: `Item wise discount added for ${valid.productName}`,
          created_at: now,
          updated_at: now,
        },
      });
      return "created";
    });
  }
  async updateItem(
    account: Account,
    id: bigint,
    value: ItemDiscountInput,
  ): Promise<DiscountResult> {
    return this.prisma.$transaction(async (tx) => {
      if (
        !(await tx.itemWiseDiscounts.findFirst({
          where: { id, client_id: account.client.id },
        }))
      )
        return "missing";
      const valid = await this.validate(tx, account.client.id, value);
      if (typeof valid === "string") return valid;
      if (await this.duplicate(tx, account.client.id, value, id))
        return "overlap";
      const now = new Date();
      await tx.itemWiseDiscounts.update({
        where: { id },
        data: {
          product_id: value.productId,
          variant_id: value.variantId,
          purchase_qty: value.purchaseQty,
          free_product_id: value.freeProductId,
          free_variant_id: value.freeVariantId,
          free_qty: value.freeQty,
          discount_percentage: value.discountPercentage,
          discount_value: value.discountValue,
          from_date: value.fromDate,
          to_date: value.toDate,
          status: value.status,
          updated_by: Number(account.user.id),
          updated_at: now,
        },
      });
      await tx.audits.create({
        data: {
          client_id: account.client.id,
          user_id: account.user.id,
          type: "edit",
          description: `Item wise discount updated for ${valid.productName}`,
          created_at: now,
          updated_at: now,
        },
      });
      return "updated";
    });
  }
  private async itemRows(
    clientId: bigint,
    records: Array<{
      id: bigint;
      product_id: bigint;
      variant_id: bigint;
      purchase_qty: Prisma.Decimal;
      free_product_id: bigint;
      free_variant_id: bigint;
      free_qty: Prisma.Decimal;
      discount_percentage: Prisma.Decimal;
      discount_value: Prisma.Decimal;
      from_date: Date | null;
      to_date: Date | null;
      status: number;
    }>,
  ): Promise<ItemDiscountRow[]> {
    const productIds = [
        ...new Set(
          records.flatMap((row) => [
            row.product_id,
            ...(row.free_product_id > 0n ? [row.free_product_id] : []),
          ]),
        ),
      ],
      variantIds = [
        ...new Set(
          records.flatMap((row) => [
            row.variant_id,
            ...(row.free_variant_id > 0n ? [row.free_variant_id] : []),
          ]),
        ),
      ];
    const [products, variants] = await Promise.all([
        this.prisma.products.findMany({
          where: { client_id: clientId, id: { in: productIds } },
        }),
        this.prisma.productVariants.findMany({
          where: { client_id: clientId, id: { in: variantIds } },
        }),
      ]),
      pm = new Map(products.map((row) => [row.id, row])),
      vm = new Map(variants.map((row) => [row.id, row]));
    return records.flatMap((row) => {
      const product = pm.get(row.product_id),
        variant = vm.get(row.variant_id),
        freeProduct = pm.get(row.free_product_id),
        freeVariant = vm.get(row.free_variant_id);
      if (
        !product ||
        !variant ||
        variant.product_id !== product.id ||
        !row.from_date ||
        !row.to_date
      )
        return [];
      return [
        {
          id: row.id,
          productId: row.product_id,
          variantId: row.variant_id,
          productCode: product.product_code,
          productShortName: product.product_short_name,
          productFullName: product.product_full_name,
          packSize: variant.pack_size,
          mrp: Number(variant.mrp),
          salePrice: Number(variant.sale_price),
          purchaseQty: Number(row.purchase_qty),
          freeProductId: row.free_product_id,
          freeVariantId: row.free_variant_id,
          freeProductCode: freeProduct?.product_code ?? "",
          freeProductShortName: freeProduct?.product_short_name ?? "",
          freeProductFullName: freeProduct?.product_full_name ?? "",
          freePackSize: freeVariant?.pack_size ?? "",
          freeMrp: Number(freeVariant?.mrp ?? 0),
          freeSalePrice: Number(freeVariant?.sale_price ?? 0),
          freeQty: Number(row.free_qty),
          discountPercentage: Number(row.discount_percentage),
          discountValue: Number(row.discount_value),
          fromDate: row.from_date,
          toDate: row.to_date,
          status: row.status,
        },
      ];
    });
  }
  async getItem(clientId: bigint, id: bigint) {
    const row = await this.prisma.itemWiseDiscounts.findFirst({
      where: { id, client_id: clientId },
    });
    return row ? ((await this.itemRows(clientId, [row]))[0] ?? null) : null;
  }
  async searchItems(clientId: bigint, productId: bigint, variantId: bigint) {
    return this.itemRows(
      clientId,
      await this.prisma.itemWiseDiscounts.findMany({
        where: {
          client_id: clientId,
          product_id: productId,
          variant_id: variantId,
          status: 1,
        },
        orderBy: { id: "desc" },
        take: 500,
      }),
    );
  }
  async listItems(clientId: bigint, filter: ItemListFilter) {
    const productIds = filter.search
      ? (
          await this.prisma.products.findMany({
            where: {
              client_id: clientId,
              OR: [
                { product_code: { contains: filter.search } },
                { product_short_name: { contains: filter.search } },
                { product_full_name: { contains: filter.search } },
              ],
            },
            select: { id: true },
            take: 500,
          })
        ).map((row) => row.id)
      : undefined;
    const where = {
      client_id: clientId,
      ...(filter.status === undefined ? {} : { status: filter.status }),
      ...(productIds ? { product_id: { in: productIds } } : {}),
    };
    const [records, total] = await this.prisma.$transaction([
      this.prisma.itemWiseDiscounts.findMany({
        where,
        orderBy: { id: "desc" },
        skip: (filter.page - 1) * filter.pageSize,
        take: filter.pageSize,
      }),
      this.prisma.itemWiseDiscounts.count({ where }),
    ]);
    return { rows: await this.itemRows(clientId, records), total };
  }
}

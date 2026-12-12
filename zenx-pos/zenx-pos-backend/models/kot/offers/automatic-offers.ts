import { Prisma } from "@prisma/client";
import { businessCalendarDay } from "../../system/business-time.ts";
import { cents } from "../complimentary.ts";
import { priceKotHappyHours, type HappyHourLine } from "./happy-hours.ts";
import { kotGroupDiscountRates } from "./group-discounts.ts";
import {
  kotPurchaseTiers,
  productVariantKey as pair,
  type PurchaseTier,
} from "./purchase-tiers.ts";

type PricingSettings =
  | (NonNullable<Parameters<typeof priceKotHappyHours>[3]> & {
      discount_on_discounted_items?: number;
    })
  | null
  | undefined;
export type OfferLine = HappyHourLine & {
  productOffer?: {
    amount: number;
    percentage: number | null;
    rewardQty?: number;
  };
  productOfferSavings?: number;
  groupDiscount?: { amount: number; percentage: number };
  groupDiscountSavings?: number;
  purchaseScheme?: PurchaseTier & { savings: number };
  vipPriceApplied?: boolean;
  productOfferGift?: {
    productId: number;
    variantId: number;
    freeQty: number;
    name: string;
    portion: string;
  };
};

const groupKey = (session: bigint | null, product: bigint, variant: bigint) =>
  `${session ?? ""}:${product}:${variant}`;
const tierRow = <T extends OfferLine>(
  row: T,
  tier: PurchaseTier,
  exclusiveTax: boolean,
): T => {
  const amount = cents(Number(row.qty) * tier.unitPrice);
  const taxRate = Number(row.gst_percentage);
  return {
    ...row,
    purchaseScheme: {
      ...tier,
      savings: (cents(Number(row.amount)) - amount) / 100,
    },
    price: new Prisma.Decimal(tier.unitPrice),
    amount: new Prisma.Decimal(amount / 100),
    gst_amount: new Prisma.Decimal(
      Math.round((amount * taxRate) / (exclusiveTax ? 100 : 100 + taxRate)) /
        100,
    ),
  };
};

export async function priceKotAutomaticOffers(
  db: Prisma.TransactionClient,
  clientId: bigint,
  rows: OfferLine[],
  settings: PricingSettings,
  now = new Date(),
): Promise<OfferLine[]> {
  const groups = new Map<string, OfferLine[]>();
  const pairs = new Map<string, { product_id: bigint; variant_id: bigint }>();
  for (const row of rows) {
    if (row.coupon_id || Number(row.qty) <= 0) continue;
    const product = pair(row);
    const key = groupKey(row.table_session_id, row.product_id, row.variant_id);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
    pairs.set(product, {
      product_id: row.product_id,
      variant_id: row.variant_id,
    });
  }
  if (!groups.size) return rows;

  const date = businessCalendarDay(now);
  const [offers, groupRates, tiers] = await Promise.all([
    db.itemWiseDiscounts.findMany({
      where: {
        client_id: clientId,
        status: 1,
        from_date: { lte: date },
        to_date: { gte: date },
        AND: [
          { OR: [...pairs.values()] },
          {
            OR: [
              { discount_percentage: { gt: 0 } },
              { discount_value: { gt: 0 } },
              { free_qty: { gt: 0 } },
            ],
          },
        ],
      },
      orderBy: { id: "asc" },
      select: {
        product_id: true,
        variant_id: true,
        purchase_qty: true,
        discount_percentage: true,
        discount_value: true,
        free_product_id: true,
        free_variant_id: true,
        free_qty: true,
      },
    }),
    kotGroupDiscountRates(db, clientId, [...pairs.values()], date),
    kotPurchaseTiers(db, clientId, [...pairs.values()], date),
  ]);
  const tierByLine = new Map<bigint, PurchaseTier>();
  for (const group of groups.values()) {
    const quantity = group.reduce((sum, row) => sum + Number(row.qty), 0);
    const tier = tiers
      .get(pair(group[0]!))
      ?.find((candidate) => candidate.minimumQty <= quantity + 1e-9);
    if (!tier) continue;
    for (const row of group) {
      if (
        !row.vipPriceApplied &&
        cents(Number(row.qty) * tier.unitPrice) < cents(Number(row.amount))
      )
        tierByLine.set(row.id, tier);
    }
  }
  const exclusiveTax = settings?.exclusive_gst_billing === 1;
  const stackOnTier = settings?.discount_on_discounted_items === 1;
  const pricedBeforeOffers = new Map<bigint, OfferLine>();
  if (stackOnTier) {
    for (const row of rows) {
      const tier = tierByLine.get(row.id);
      if (tier && Number(row.discount_amount) === 0)
        pricedBeforeOffers.set(row.id, tierRow(row, tier, exclusiveTax));
    }
  }
  const pricingRows = rows.map((row) => pricedBeforeOffers.get(row.id) ?? row);
  const happyRows = await priceKotHappyHours(
    db,
    clientId,
    pricingRows,
    settings,
    now,
  );
  if (!offers.length && !groupRates.size && !tierByLine.size) return happyRows;

  const offersByPair = new Map<string, typeof offers>();
  for (const offer of offers) {
    const key = pair(offer);
    const matching = offersByPair.get(key);
    if (matching) matching.push(offer);
    else offersByPair.set(key, [offer]);
  }
  const offerByLine = new Map<bigint, NonNullable<OfferLine["productOffer"]>>();
  const setOffer = (
    id: bigint,
    offer: NonNullable<OfferLine["productOffer"]>,
  ) => {
    if (offer.amount > (offerByLine.get(id)?.amount ?? 0))
      offerByLine.set(id, offer);
  };
  const giftCandidates = new Map<
    bigint,
    { productId: bigint; variantId: bigint; freeQty: number }[]
  >();
  for (const group of groups.values()) {
    const first = group[0]!;
    const matching = offersByPair.get(pair(first));
    if (!matching) continue;
    const quantity = group.reduce((sum, row) => sum + Number(row.qty), 0);
    const gross = group.reduce(
      (sum, row) =>
        sum + cents(Number((pricedBeforeOffers.get(row.id) ?? row).amount)),
      0,
    );
    let best = 0;
    let percentage: number | null = null;
    const gifts: { productId: bigint; variantId: bigint; freeQty: number }[] =
      [];
    for (const offer of matching) {
      const minimum = Number(offer.purchase_qty);
      if (minimum <= 0 || quantity + 1e-9 < minimum) continue;
      const rate = Number(offer.discount_percentage);
      const flat = Number(offer.discount_value);
      const rewardQty = Number(offer.free_qty ?? 0);
      const bundles = Math.floor((quantity + 1e-9) / minimum);
      if (
        rewardQty > 0 &&
        offer.free_product_id > 0n &&
        offer.free_variant_id > 0n
      ) {
        if (rate <= 0 && flat <= 0) {
          gifts.push({
            productId: offer.free_product_id,
            variantId: offer.free_variant_id,
            freeQty: cents(bundles * rewardQty) / 100,
          });
          continue;
        }
        const target = groups.get(
          groupKey(
            first.table_session_id,
            offer.free_product_id,
            offer.free_variant_id,
          ),
        );
        if (!target) continue;
        let remaining = bundles * rewardQty;
        if (target === group) {
          const complete = Math.floor(
            (quantity + 1e-9) / (minimum + rewardQty),
          );
          remaining =
            complete * rewardQty +
            Math.min(
              rewardQty,
              Math.max(
                0,
                quantity - complete * (minimum + rewardQty) - minimum,
              ),
            );
        }
        for (const row of target) {
          if (remaining <= 0) break;
          const rowQty = Number(row.qty);
          const eligibleQty = Math.min(rowQty, remaining);
          const eligibleAmount =
            (Number((pricedBeforeOffers.get(row.id) ?? row).amount) *
              eligibleQty) /
            rowQty;
          const discount = cents(
            Math.min(
              eligibleAmount,
              rate > 0 ? (eligibleAmount * rate) / 100 : flat * eligibleQty,
            ),
          );
          setOffer(row.id, {
            amount: discount / 100,
            percentage: rate > 0 ? rate : null,
            rewardQty: eligibleQty,
          });
          remaining -= eligibleQty;
        }
        continue;
      }
      const discount = Math.min(
        gross,
        rate > 0 ? Math.round((gross * rate) / 100) : cents(flat),
      );
      if (discount > best) {
        best = discount;
        percentage = rate > 0 ? rate : null;
      }
    }
    if (!best) {
      if (gifts.length) {
        giftCandidates.set(
          first.id,
          gifts.sort((a, b) => b.freeQty - a.freeQty),
        );
      }
      continue;
    }
    let running = 0;
    let allocated = 0;
    for (const row of group) {
      running += cents(Number((pricedBeforeOffers.get(row.id) ?? row).amount));
      const next = Math.round((best * running) / gross);
      if (next > allocated)
        setOffer(row.id, { amount: (next - allocated) / 100, percentage });
      allocated = next;
    }
  }

  const giftByLine = new Map<
    bigint,
    NonNullable<OfferLine["productOfferGift"]>
  >();
  if (giftCandidates.size) {
    const candidates = [...giftCandidates.values()].flat();
    const [products, variants] = await Promise.all([
      db.products.findMany({
        where: {
          client_id: clientId,
          status: 1,
          trash: 0,
          id: { in: [...new Set(candidates.map((gift) => gift.productId))] },
        },
        select: { id: true, product_full_name: true },
      }),
      db.productVariants.findMany({
        where: {
          client_id: clientId,
          status: 1,
          trash: 0,
          id: { in: [...new Set(candidates.map((gift) => gift.variantId))] },
        },
        select: { id: true, product_id: true, pack_size: true },
      }),
    ]);
    const productById = new Map(
      products.map((product) => [product.id, product]),
    );
    const variantById = new Map(
      variants.map((variant) => [variant.id, variant]),
    );
    for (const [lineId, gifts] of giftCandidates) {
      const gift = gifts.find(
        (candidate) =>
          productById.has(candidate.productId) &&
          variantById.get(candidate.variantId)?.product_id ===
            candidate.productId,
      );
      if (!gift) continue;
      giftByLine.set(lineId, {
        productId: Number(gift.productId),
        variantId: Number(gift.variantId),
        freeQty: gift.freeQty,
        name: productById.get(gift.productId)!.product_full_name,
        portion: variantById.get(gift.variantId)!.pack_size,
      });
    }
  }

  return happyRows.map((row) => {
    const productOffer = offerByLine.get(row.id);
    const productOfferGift = giftByLine.get(row.id);
    const gross = cents(Number(row.amount));
    const groupRate =
      row.coupon_id || Number(row.qty) <= 0
        ? 0
        : (groupRates.get(pair(row)) ?? 0);
    const groupAmount = Math.round((gross * groupRate) / 100);
    const productAmount = cents(productOffer?.amount ?? 0);
    const useGroup = groupAmount > 0 && groupAmount >= productAmount;
    const discount = useGroup ? groupAmount : productAmount;
    const gift = productOfferGift ? { productOfferGift } : {};
    const existing = cents(Number(row.discount_amount));
    const unappliedTier =
      !pricedBeforeOffers.has(row.id) && tierByLine.get(row.id);
    if (
      unappliedTier &&
      gross - cents(Number(row.qty) * unappliedTier.unitPrice) >
        Math.max(discount, existing)
    ) {
      return tierRow(
        {
          ...row,
          ...gift,
          happyHourSavings: 0,
          happyHourDiscount: 0,
          discount_amount: new Prisma.Decimal(0),
          discount_percentage: new Prisma.Decimal(0),
          discount_components: null,
        },
        unappliedTier,
        exclusiveTax,
      );
    }
    if (!discount) return productOfferGift ? { ...row, ...gift } : row;
    const offer = useGroup
      ? { groupDiscount: { amount: groupAmount / 100, percentage: groupRate } }
      : { productOffer };
    if (discount <= existing) return { ...row, ...offer, ...gift };
    const components = row.discount_components;
    const item =
      components &&
      typeof components === "object" &&
      !Array.isArray(components) &&
      typeof components.itemAmount === "number"
        ? cents(components.itemAmount)
        : existing - cents(row.happyHourSavings ?? 0);
    const rate = Number(row.gst_percentage);
    return {
      ...row,
      ...offer,
      ...gift,
      ...(useGroup
        ? { groupDiscountSavings: (discount - item) / 100 }
        : { productOfferSavings: (discount - item) / 100 }),
      happyHourSavings: 0,
      discount_amount: new Prisma.Decimal(discount / 100),
      discount_percentage: new Prisma.Decimal((discount * 100) / gross),
      gst_amount: new Prisma.Decimal(
        Math.round(
          ((gross - discount) * rate) /
            (settings?.exclusive_gst_billing === 1 ? 100 : 100 + rate),
        ) / 100,
      ),
    };
  });
}

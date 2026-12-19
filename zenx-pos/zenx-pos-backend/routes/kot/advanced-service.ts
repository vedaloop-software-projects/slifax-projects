import { comboSelection } from '../../models/kot/combos.ts'
import { z } from "zod";
import type { Account, AuthStore } from "../../models/auth/contracts.ts";
import type {
  AdvancedKotOperation,
  KotAdvancedStore,
} from "../../models/kot/advanced-contracts.ts";
import { ApiError, isRestaurantBusinessType } from "../auth/service.ts";

const id = z.number().int().positive().safe(),
  amount = z.number().finite().min(0).max(1e9),
  qty = z.number().finite().positive().max(1000),
  nullable = z.string().trim().max(255).nullable().optional(),
  date = z.string().regex(/^\d{2}-\d{2}-\d{4}$/),
  payment = z.object({ paymentModeId: id, amount }),
  item = z.object({
    combo: comboSelection.optional(),
    productId: id,
    variantId: id,
    qty,
    price: amount,
    remarks: nullable,
  }),
  object = (shape: z.ZodRawShape) => z.object(shape),
  strictObject = (shape: z.ZodRawShape) => z.object(shape).strict();
const complimentary = z.object({
  ruleId: id,
  variantId: id.optional(),
  quantity: z.number().int().min(1).max(999).optional(),
  pin: z
    .string()
    .regex(/^\d{4}$/)
    .optional(),
});
const suspendMobile = nullable
  .transform(
    (value) =>
      value?.replace(/[ ()-]/g, "").replace(/^\+91(?=\d{10}$)/, "") || null,
  )
  .refine(
    (value) => value === null || /^[6-9]\d{9}$/.test(value),
    "Enter a valid 10-digit mobile number.",
  );
const recallSearch = z.string().trim().max(100).nullish();
const suspendedBillErrors: Partial<Record<AdvancedKotOperation, string>> = {
  KotSuspendBill: "Enter a customer name or mobile number.",
  getKotSuspendedBills: "Enter a search term of up to 100 characters.",
  KotResumeSuspendedBill: "Select a suspended restaurant bill to recall.",
};
const couponCode = z.string().trim().min(1).max(100);
const billBuster = z.object({ schemeId: id, rewardIds: z.array(id).max(100) });
const productOfferGifts = z.array(strictObject({
  productId: id,
  variantId: id,
  freeQty: z.number().finite().positive().max(1e9),
})).max(1000).optional();
const schemas: Record<AdvancedKotOperation, z.ZodType> = {
  addMoreItems: object({
    tableSessionId: id,
    waiterId: id.nullable().optional(),
    items: z.array(item).min(1).max(100),
    remarks: nullable,
  }),
  updateKotItemPreparing: object({ kotId: id, kotTranId: id }),
  updateKotItemReady: object({ kotId: id, kotTranId: id }),
  updateKotItemServed: object({ kotId: id, kotTranId: id }),
  cancelKotItem: object({ kotId: id, kotTranId: id }),
  addToTemp: object({ tableId: id, tableSessionId: id.optional() }),
  getKotTempBillItems: object({ customerId: z.union([id, z.string().regex(/^\d+$/).transform(Number).pipe(id)]).optional() }),
  getKotCustomerDiscount: strictObject({
    customerId: id,
    tableSessionId: id.optional(),
  }),
  applyCoupon: z.union([
    strictObject({
      checkout: z.literal(true),
      list: z.literal(true),
      tableSessionId: id.optional(),
      customerId: id.optional(),
      searchStr: recallSearch,
      page: id.max(10000).optional(),
    }),
    strictObject({
      checkout: z.literal(true),
      tableSessionId: id.optional(),
      customerId: id.optional(),
      couponCode,
    }),
    object({ customerId: id, totalAmount: amount, couponCode }),
  ]),
  getKotBillBusters: strictObject({
    tableSessionId: id.optional(),
    customerId: id.optional(),
    billBuster: billBuster.optional(),
  }),
  getKotComplimentary: strictObject({
    couponCode: couponCode.optional(),
    billBuster: billBuster.optional(),
    billType: z.union([z.literal(1), z.literal(2)]),
    tableSessionId: id.optional(),
    customerId: id.optional(),
    additionalCharges: amount.optional(),
    complimentary: complimentary.optional(),
  }),
  applyBillDiscount: strictObject({
    lineId: id.optional(),
    tableSessionId: id.nullable().optional(),
    customerId: id.optional(),
    discountPercentage: amount.max(100).optional(),
    discountAmount: amount.optional(),
    couponId: id.nullable().optional(),
  }).refine(
    (v) =>
      (v.discountPercentage === undefined) !== (v.discountAmount === undefined),
    "Choose one discount type.",
  ),
  applyKotItemDiscount: strictObject({
    lineId: id,
    tableSessionId: id.nullable(),
    customerId: id.optional(),
    discountPercentage: amount.max(100).optional(),
    discountAmount: amount.optional(),
  }).refine(
    (v) =>
      (v.discountPercentage === undefined) !== (v.discountAmount === undefined),
    "Choose one discount type.",
  ),
  saveTableBill: strictObject({
    tableSessionId: id,
    productOfferGifts,
    applyCustomerDiscount: z.literal(true).optional(),
    totalAmount: amount,
    payment: z.array(payment).max(20),
    complimentary: complimentary.optional(),
    billBuster: billBuster.optional(),
    couponCode: couponCode.optional(),
    additionalCharges: amount.optional(),
    roundOffValue: z.number().finite().min(-1000).max(1000).optional(),
    billMode: z.number().int().min(1).max(4).optional(),
  }),
  addDirectBillItem: z
    .object({
      productId: id,
      variantId: id,
      qty: z.number().finite().min(0).max(1000),
      billType: z.union([z.literal(1), z.literal(2)]),
      combo: comboSelection.optional(),
      lineId: id.optional(),
      replaceQuantity: z.boolean().optional(),
    })
    .refine((v) => v.qty > 0 || v.replaceQuantity === true),
  saveTakeawayBill: strictObject({
    waiterId: id.optional(),
    delivery: z.literal(true).optional(),
    billType: z.union([z.literal(1), z.literal(2)]),
    productOfferGifts,
    applyCustomerDiscount: z.literal(true).optional(),
    totalAmount: amount,
    payment: z.array(payment).max(20),
    complimentary: complimentary.optional(),
    billBuster: billBuster.optional(),
    couponCode: couponCode.optional(),
    additionalCharges: amount.optional(),
    roundOffValue: z.number().finite().min(-1000).max(1000).optional(),
    customerId: id.nullable().optional(),
    billMode: z.number().int().min(1).max(4).optional(),
  }).refine(value => !value.delivery || value.billType === 2),
  KotClearTempBill: object({}),
  KotSuspendBill: object({
    customerName: nullable,
    customerMobile: suspendMobile,
  }).refine(
    (v) => Boolean(v.customerName || v.customerMobile),
    "Customer is required.",
  ),
  getKotSuspendedBills: strictObject({
    searchStr: recallSearch,
    search: recallSearch,
  }).transform((v) => ({ search: v.searchStr ?? v.search ?? null })),
  KotResumeSuspendedBill: object({
    suspendedNumber: z
      .string()
      .trim()
      .regex(/^K\d+$/)
      .max(255),
  }),
  getKotDayCloseReport: object({ date, statusOnly: z.boolean().optional(), settlementSessionId: id.optional(), summary: z.boolean().optional(), latestBillOnly: z.boolean().optional() }),
  kotDayClose: strictObject({date:date.optional()}),
  kotOveringBill: object({
    reason: z.string().trim().min(1).max(200),
    refundReference: z.string().trim().max(100).optional(),
    billDate: date,
    billNo: z.union([id, z.string().trim().min(1).max(255)]),
  }),
  getKotPrint: z.union([strictObject({ latest: z.literal(true) }), object({
    billDate: date,
    billNumber: z.union([id, z.string().trim().min(1).max(255)]),
    reprint: z.boolean().optional(),
    cancellationPreview: z.boolean().optional(),
  })]),
};
const edits = new Set<AdvancedKotOperation>([
  "updateKotItemPreparing",
  "updateKotItemReady",
  "updateKotItemServed",
  "cancelKotItem",
  "KotClearTempBill",
  "applyBillDiscount",
  "applyKotItemDiscount",
  "kotDayClose",
  "kotOveringBill",
]);
const adds = new Set<AdvancedKotOperation>([
  "getKotComplimentary",
  "getKotBillBusters",
  "addMoreItems",
  "addToTemp",
  "saveTableBill",
  "addDirectBillItem",
  "saveTakeawayBill",
  "KotSuspendBill",
  "KotResumeSuspendedBill",
]);
const norm = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, "");
export class KotAdvancedService {
  private readonly store: KotAdvancedStore;
  private readonly auth: AuthStore;
  constructor(store: KotAdvancedStore, auth: AuthStore) {
    this.store = store;
    this.auth = auth;
  }
  async execute(
    operation: AdvancedKotOperation,
    account: Account,
    body: unknown = {},
  ) {
    const restaurantClose = operation === 'kotDayClose' || (operation === 'getKotDayCloseReport' && !!(body as {summary?:boolean})?.summary);
    if (restaurantClose && account.client.businessTypeId !== 2 && !isRestaurantBusinessType(account.businessType))
      throw new ApiError(403, 'Restaurant account required.');
    const grant = edits.has(operation)
        ? "edit"
        : adds.has(operation)
          ? "add"
          : "view",
      permissions = await this.auth.listPermissions(
        account.client.id,
        account.user.roleId,
      );
    const dayPermissions = permissions.filter(p => norm(p.subFeature ?? p.feature) === 'dayclose');
    if (restaurantClose && dayPermissions.length ? !dayPermissions.some(p=>p[grant]===1) :
      !permissions.some(
        (p) =>
          p[grant] === 1 && norm(p.subFeature ?? p.feature).includes("kot"),
      )
    )
      throw new ApiError(
        403,
        "You do not have permission to perform this action.",
      );
    const parsed = schemas[operation].safeParse(body);
    if (!parsed.success)
      throw new ApiError(
        422,
        operation === "KotSuspendBill" &&
          parsed.error.issues[0]?.path[0] === "customerMobile"
          ? "Enter a valid 10-digit mobile number."
          : (suspendedBillErrors[operation] ?? "Invalid KOT request."),
      );
    try {
      return await this.store.execute(
        operation,
        account,
        parsed.data as Record<string, unknown>,
      );
    } catch (error) {
      if (
        error instanceof Error &&
        /^(Invalid|No |Table |KOT |Final |Duplicate|Coupon|Discount|Bill |Payment|Insufficient|Clear |A suspended|Day is|Suspended)/.test(
          error.message,
        )
      ) {
        const status = /not found|unavailable/i.test(error.message)
          ? 404
          : /changed|already|Final|current/i.test(error.message)
            ? 409
            : 422;
        throw new ApiError(status, error.message);
      }
      throw error;
    }
  }
}

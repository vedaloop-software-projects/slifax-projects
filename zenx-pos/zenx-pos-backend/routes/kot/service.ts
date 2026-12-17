import { comboSelection, selectionKey } from '../../models/kot/combos.ts'
import { zonedParts, zonedTime } from "../../models/system/business-time.ts";
import { z } from "zod";
import type { Account, AuthStore } from "../../models/auth/contracts.ts";
import type {
  KotItem,
  KotStore,
  ReservationInput,
} from "../../models/kot/contracts.ts";
import { ApiError } from "../auth/service.ts";
const id = z.number().int().positive().safe(),
  nullableId = id.nullable(),
  str = z.string().trim().max(255).nullable(),
  item = z.object({
    combo: comboSelection.optional(),
    productId: id,
    variantId: id,
    qty: z.number().finite().positive().max(1000),
    price: z.number().finite().min(0).max(1e9),
    remarks: str,
  }),
  items = z.array(item).min(1).max(100),
  norm = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, "");
function at(d: string, t = "00:00") {
  const [mday, month, year] = d.split("-").map(Number),
    check = new Date(Date.UTC(year!, month! - 1, mday!)),
    x = zonedTime(year!, month!, mday!, `${t}:00`);
  if (
    Number.isFinite(+x) &&
    t === `${zonedParts(x).hour}:${zonedParts(x).minute}` &&
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month! - 1 &&
    check.getUTCDate() === mday
  )
    return x;
  throw new ApiError(422, "Invalid calendar date or time.");
}
const result = (v: string) => {
  const e: Record<string, [number, string]> = {
    table_missing: [404, "Table not found."],
    capacity: [422, "Table capacity is insufficient."],
    maintenance: [400, "Table is under maintenance."],
    early: [409, "Check-in or arrival is outside the early arrival window."],
    late: [409, "The arrival grace period ended. Extend the hold or mark the reservation no-show."],
    arrival_required: [409, "Confirm customer arrival before checking in."],
    invalid_occupancy: [409, "Table departure requires payment, and cleaning completion requires departure."],
    disabled: [409, "New reservations are disabled."],
    past: [422, "Reservation start must be in the future."],
    conflict: [409, "Reservation slot unavailable."],
    missing: [404, "Reservation not found."],
    occupied: [409, "Table is already occupied."],
    kot_disabled: [409, "KOT orders are disabled."],
    product_missing: [422, "Invalid product or variant."],
    customer_missing: [422, "Select an active customer."],
    customer_assigned: [409, "The table customer changed. Reload the table order."],
    reservation_customer: [409, "The reservation customer cannot be removed from billing."],
    waiter_missing: [422, "Select an active waiter."],
    session_missing: [404, "Table session not found."],
    same: [400, "Source and destination tables cannot be the same."],
    reserved: [409, "There is insufficient time before the next reservation hold."],
    day_closed: [
  409,
  "Day is closed. Billing resumes on the next business date.",
],
  };
  if (v !== "created" && v !== "updated" && v !== "shifted")
    throw new ApiError(...(e[v] ?? [422, "Invalid KOT operation."]));
};
export class KotService {
  private readonly s: KotStore;
  private readonly a: AuthStore;
  private readonly limit: number;
  constructor(s: KotStore, a: AuthStore, limit = 500) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 5000)
      throw new Error("KOT_RESULT_LIMIT is invalid.");
    this.s = s;
    this.a = a;
    this.limit = limit;
  }
  private async auth(
    a: Account,
    op: "view" | "add" | "edit",
    feature?: "tablereservation" | "tablelayout" | "salesbilling",
  ) {
    const p = await this.a.listPermissions(a.client.id, a.user.roleId);
    if (
      !p.some(
        (x) =>
          x[op] === 1 &&
          (norm(x.subFeature ?? x.feature).includes("kot") ||
            (feature !== undefined &&
              norm(x.subFeature ?? x.feature) === feature)),
      )
    )
      throw new ApiError(
        403,
        "You do not have permission to perform this action.",
      );
  }
  private bound<T extends { truncated: boolean }>(x: T) {
    if (x.truncated)
      throw new ApiError(
        422,
        `KOT results exceed the ${this.limit} item limit.`,
      );
    return x;
  }
  async categories(a: Account, includeTotal = false, kotOnly = false) {
    await this.auth(a, "view");
    const { rows, totalProductCount } = this.bound(await this.s.categories(a.client.id, this.limit, kotOnly));
    return includeTotal ? { rows, totalProductCount } : rows;
  }
  async products(a: Account, b: unknown) {
    await this.auth(a, "view");
    const p = z
      .object({
        searchStr: z.string().trim().max(100).nullable(),
        categoryId: nullableId,
        subCategoryId: nullableId,
        includeHotKeys: z.boolean().optional(),
        kotOnly: z.boolean().optional(),
      })
      .safeParse(b);
    if (!p.success) throw new ApiError(422, "Invalid product filters.");
    return this.bound(
      await this.s.products(
        a.client.id,
        {
          ...(p.data.searchStr ? { search: p.data.searchStr } : {}),
          ...(p.data.includeHotKeys ? { includeHotKeys: true } : {}),
          ...(p.data.kotOnly ? { kotOnly: true } : {}),
          ...(p.data.categoryId
            ? { categoryId: BigInt(p.data.categoryId) }
            : {}),
          ...(p.data.subCategoryId
            ? { subCategoryId: BigInt(p.data.subCategoryId) }
            : {}),
        },
        this.limit,
      ),
    ).rows;
  }
  async variants(a: Account, b: unknown) {
    await this.auth(a, "view");
    const p = z.object({ productId: id }).safeParse(b);
    if (!p.success) throw new ApiError(422, "Invalid product.");
    const x = await this.s.variants(
      a.client.id,
      BigInt(p.data.productId),
      this.limit,
    );
    if (!x) throw new ApiError(404, "Invalid product.");
    if (!x.length) throw new ApiError(404, "Variants not found.");
    return x;
  }
  async layout(a: Account, b: unknown) {
    await this.auth(a, "view", "tablelayout");
    const p = z
      .object({
        floorId: nullableId,
        noofPersons: z.number().int().positive().safe().nullable(),
        acOrNonac: z.union([z.literal(1), z.literal(2)]).nullable(),
        status: z.number().int().min(1).max(4).nullable(),
      })
      .safeParse(b);
    if (!p.success) throw new ApiError(422, "Invalid table filters.");
    return this.bound(
      await this.s.layout(
        a.client.id,
        {
          ...(p.data.floorId ? { floorId: BigInt(p.data.floorId) } : {}),
          ...(p.data.noofPersons ? { persons: p.data.noofPersons } : {}),
          ...(p.data.acOrNonac ? { ac: p.data.acOrNonac } : {}),
          ...(p.data.status ? { status: p.data.status } : {}),
        },
        this.limit,
      ),
    );
  }
  async table(a: Account, b: unknown) {
    await this.auth(a, "view", "tablelayout");
    const p = z.object({ tableId: id }).safeParse(b);
    if (!p.success) throw new ApiError(422, "Invalid table.");
    const x = await this.s.table(a.client.id, BigInt(p.data.tableId));
    if (!x) throw new ApiError(404, "Table not found.");
    return x;
  }
  async tableReservations(a: Account, b: unknown) {
    await this.auth(a, "view", "tablereservation");
    const p = z
      .object({
        tableId: id,
        reserveDate: z
          .string()
          .regex(/^\d{2}-\d{2}-\d{4}$/)
          .nullable(),
      })
      .safeParse(b);
    if (!p.success) throw new ApiError(422, "Invalid reservation filters.");
    const x = await this.s.tableReservations(
      a.client.id,
      BigInt(p.data.tableId),
      p.data.reserveDate ? at(p.data.reserveDate) : new Date(),
      this.limit,
    );
    if (!x) throw new ApiError(404, "Table not found.");
    return x;
  }
  async availability(a: Account, b: unknown) {
    await this.auth(a, "view", "tablereservation");
    const p = z
      .object({
        tableId: id,
        reserveDate: z.string().regex(/^\d{2}-\d{2}-\d{4}$/),
        reserveTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
        durationMinutes: z.number().int().min(1).max(1440).optional(),
        reservationId: nullableId,
      })
      .safeParse(b);
    if (!p.success) throw new ApiError(422, "Invalid reservation slot.");
    const x = await this.s.availability(
      a.client.id,
      BigInt(p.data.tableId),
      at(p.data.reserveDate, p.data.reserveTime),
      p.data.durationMinutes,
      p.data.reservationId ? BigInt(p.data.reservationId) : undefined,
    );
    if (!x) throw new ApiError(404, "Table not found.");
    return x;
  }
  private reservation(b: unknown) {
    const p = z
      .object({
        tableId: id,
        customerName: z.string().trim().min(1).max(100),
        customerMobile: z.string().regex(/^[6-9]\d{9}$/),
        noOfPersons: z.number().int().positive().max(1000),
        reserveDate: z.string().regex(/^\d{2}-\d{2}-\d{4}$/),
        reserveTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
        durationMinutes: z.number().int().min(1).max(1440).optional(),
        remarks: str,
        requestKey: z.string().trim().min(1).max(100).optional(),
      })
      .safeParse(b);
    if (!p.success) throw new ApiError(422, "Invalid reservation details.");
    const x = p.data;
    return {
      tableId: BigInt(x.tableId),
      customerName: x.customerName,
      customerMobile: x.customerMobile,
      persons: x.noOfPersons,
      at: at(x.reserveDate, x.reserveTime),
      duration: x.durationMinutes,
      remarks: x.remarks,
      ...(x.requestKey ? { requestKey: x.requestKey } : {}),
    } satisfies ReservationInput;
  }
  async availableReservationTables(a: Account, b: unknown) {
    await this.auth(a, "view", "tablereservation");
    const parsed = z
      .object({
        reserveDate: z.string().regex(/^\d{2}-\d{2}-\d{4}$/),
        reserveTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
        durationMinutes: z.number().int().min(1).max(1440).optional(),
        noOfPersons: z.number().int().positive().max(1000),
        reservationId: nullableId,
      })
      .safeParse(b);
    if (!parsed.success) throw new ApiError(422, "Invalid reservation slot.");
    const x = parsed.data;
    return this.s.availableReservationTables(
      a.client.id,
      at(x.reserveDate, x.reserveTime),
      x.durationMinutes,
      x.noOfPersons,
      x.reservationId ? BigInt(x.reservationId) : undefined,
    );
  }
  async markReservationNoShow(a: Account, b: unknown) {
    await this.auth(a, "edit", "tablereservation");
    const parsed = z.object({ reservationId: id }).safeParse(b);
    if (!parsed.success) throw new ApiError(422, "Invalid reservation.");
    if (
      !(await this.s.markReservationNoShow(
        a,
        BigInt(parsed.data.reservationId),
      ))
    )
      throw new ApiError(
        409,
        "Only a booked reservation past its grace period with no recorded arrival can be marked no-show.",
      );
  }
  async createReservation(a: Account, b: unknown) {
    await this.auth(a, "add", "tablereservation");
    result(await this.s.createReservation(a, this.reservation(b)));
  }
  async reservations(a: Account, b: unknown) {
    await this.auth(a, "view", "tablereservation");
    const parsed = z
      .object({
        searchStr: z.string().trim().max(100).nullable(),
        reservationDate: z
          .string()
          .regex(/^\d{2}-\d{2}-\d{4}$/)
          .nullable(),
        status: z
          .union([
            z.literal(1),
            z.literal(2),
            z.literal(3),
            z.literal(4),
            z.literal(5),
          ])
          .nullable(),
        afterId: z.number().int().nonnegative().safe().optional(),
      })
      .safeParse(b);
    if (!parsed.success)
      throw new ApiError(422, "Invalid reservation filters.");
    const f = parsed.data;
    const result = await this.s.listReservations(
      a.client.id,
      {
        ...(f.searchStr ? { search: f.searchStr } : {}),
        ...(f.reservationDate ? { date: at(f.reservationDate) } : {}),
        ...(f.status ? { status: f.status } : {}),
        ...(f.afterId === undefined ? {} : { afterId: BigInt(f.afterId) }),
      },
      f.afterId === undefined ? this.limit : Math.min(this.limit, 100),
    );
    if (f.afterId === undefined) return this.bound(result).rows;
    const last = result.rows.at(-1) as { reservationId: number } | undefined;
    return {
      rows: result.rows,
      nextAfterId: result.truncated ? (last?.reservationId ?? null) : null,
    };
  }
  async reservationDetails(a: Account, b: unknown) {
    await this.auth(a, "view", "tablereservation");
    const p = z.object({ reservationId: id }).safeParse(b);
    if (!p.success) throw new ApiError(422, "Invalid reservation.");
    const x = await this.s.reservation(
      a.client.id,
      BigInt(p.data.reservationId),
    );
    if (!x) throw new ApiError(404, "Reservation not found.");
    return x;
  }
  async updateReservation(a: Account, b: unknown) {
    await this.auth(a, "edit", "tablereservation");
    const p = z
      .object({
        reservationId: id,
        tableId: id,
        reserveDate: z.string().regex(/^\d{2}-\d{2}-\d{4}$/),
        reserveTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
        noOfPersons: z.number().int().positive().max(1000),
        remarks: str,
      })
      .safeParse(b);
    if (!p.success) throw new ApiError(422, "Invalid reservation details.");
    result(
      await this.s.updateReservation(a, BigInt(p.data.reservationId), {
        tableId: BigInt(p.data.tableId),
        persons: p.data.noOfPersons,
        at: at(p.data.reserveDate, p.data.reserveTime),
        remarks: p.data.remarks,
      }),
    );
  }
  async cancel(a: Account, b: unknown) {
    await this.auth(a, "edit", "tablereservation");
    const p = z.object({ reservationId: id, remarks: str }).safeParse(b);
    if (!p.success) throw new ApiError(422, "Invalid reservation.");
    if (
      !(await this.s.cancelReservation(
        a,
        BigInt(p.data.reservationId),
        p.data.remarks,
      ))
    )
      throw new ApiError(404, "Reservation not found.");
  }
  private orderItems(x: z.infer<typeof items>): KotItem[] {
    const keys = x.map((y) => `${y.productId}:${y.variantId}:${selectionKey(y.combo)}`);
    if (new Set(keys).size !== keys.length)
      throw new ApiError(422, "Duplicate products are not allowed.");
    return x.map((y) => ({
      ...(y.combo ? { combo: y.combo } : {}),
      productId: BigInt(y.productId),
      variantId: BigInt(y.variantId),
      qty: y.qty,
      price: y.price,
      remarks: y.remarks,
    }));
  }
  async checkIn(a: Account, b: unknown) {
    await this.auth(a, "add", "tablereservation");
    const p = z
      .object({
        reservationId: id,
        remarks: str.default(null),
        items: z.array(item).max(100).default([]),
        arrivalConfirmed: z.boolean().optional(),
      })
      .safeParse(b);
    if (!p.success) throw new ApiError(422, "Invalid check-in.");
    const outcome = await this.s.startSession(a, {
        reservationId: BigInt(p.data.reservationId),
        remarks: p.data.remarks,
        items: this.orderItems(p.data.items),
        ...(p.data.arrivalConfirmed !== undefined ? { arrivalConfirmed: p.data.arrivalConfirmed } : {}),
    });
    if (typeof outcome !== "string") return outcome;
    result(outcome);
    return null;
  }
  async createSession(a: Account, b: unknown) {
    await this.auth(a, "add");
    const p = z
      .object({
        tableId: id,
        customerName: z.string().trim().min(1).max(100).nullish(),
        customerMobile: z
          .string()
          .regex(/^[6-9]\d{9}$/)
          .nullish(),
        noOfPersons: z.number().int().positive().max(1000),
        remarks: str,
        items,
        requestKey: z.string().trim().min(1).max(100).optional(),
        waiterId: id.optional(),
      })
      .refine(
        (value) =>
          Boolean(value.customerName) === Boolean(value.customerMobile),
      )
      .safeParse(b);
    if (!p.success) throw new ApiError(422, "Invalid table session.");
    const outcome = await this.s.startSession(a, {
        tableId: BigInt(p.data.tableId),
        ...(p.data.waiterId ? { waiterId: BigInt(p.data.waiterId) } : {}),
        ...(p.data.customerName && p.data.customerMobile
          ? {
              customerName: p.data.customerName,
              customerMobile: p.data.customerMobile,
            }
          : {}),
        persons: p.data.noOfPersons,
        remarks: p.data.remarks,
        items: this.orderItems(p.data.items),
        ...(p.data.requestKey ? { requestKey: p.data.requestKey } : {}),
    });
    if (typeof outcome !== "string") return outcome;
    result(outcome);
    return null;
  }
  async arrival(a: Account, b: unknown) {
    await this.auth(a, "edit", "tablereservation");
    const p = z.object({ reservationId: id }).safeParse(b);
    if (!p.success) throw new ApiError(422, "Invalid reservation.");
    if (!this.s.reservationArrival) throw new ApiError(501, "Arrival is unavailable.");
    result(await this.s.reservationArrival(a, BigInt(p.data.reservationId)));
  }
  async extendHold(a: Account, b: unknown) {
    await this.auth(a, "edit", "tablereservation");
    const p = z.object({ reservationId: id, holdUntil: z.iso.datetime({ offset: true }) }).safeParse(b);
    if (!p.success) throw new ApiError(422, "Invalid hold extension.");
    if (!this.s.extendReservationHold) throw new ApiError(501, "Hold extension is unavailable.");
    result(await this.s.extendReservationHold(a, BigInt(p.data.reservationId), new Date(p.data.holdUntil)));
  }
  async occupancy(a: Account, b: unknown, action: "departed" | "cleaned") {
    await this.auth(a, "edit", "tablelayout");
    const p = z.object({ tableSessionId: id }).safeParse(b);
    if (!p.success) throw new ApiError(422, "Invalid table session.");
    if (!this.s.updateOccupancy) throw new ApiError(501, "Table occupancy is unavailable.");
    result(await this.s.updateOccupancy(a, BigInt(p.data.tableSessionId), action));
  }
  async shift(a: Account, b: unknown) {
    await this.auth(a, "edit");
    const p = z.object({ tableSessionId: id, toTableId: id }).safeParse(b);
    if (!p.success) throw new ApiError(422, "Invalid table shift.");
    result(
      await this.s.shift(
        a,
        BigInt(p.data.tableSessionId),
        BigInt(p.data.toTableId),
      ),
    );
  }
  async listWaiters(a: Account) {
    const permissions = await this.a.listPermissions(a.client.id, a.user.roleId);
    if (!permissions.some(grant => {
      const feature = norm(grant.subFeature ?? grant.feature);
      return (feature.includes("kot") && (grant.add === 1 || grant.edit === 1)) ||
        (feature === "salesbilling" && grant.edit === 1);
    })) throw new ApiError(403, "You do not have permission to select a waiter.");
    if (!this.s.listWaiters) throw new ApiError(501, "Waiter selection is unavailable.");
    return this.bound(await this.s.listWaiters(a.client.id, this.limit)).rows;
  }

  async assignWaiter(a: Account, b: unknown) {
    await this.auth(a, "edit", "salesbilling");
    const parsed = z.object({ tableSessionId: id, waiterId: id.nullable() }).safeParse(b);
    if (!parsed.success) throw new ApiError(422, "Invalid waiter assignment.");
    if (!this.s.assignWaiter) throw new ApiError(501, "Waiter assignment is unavailable.");
    result(await this.s.assignWaiter(a, BigInt(parsed.data.tableSessionId), parsed.data.waiterId === null ? null : BigInt(parsed.data.waiterId)));
  }
  async assignCustomer(a: Account, b: unknown) {
    await this.auth(a, "edit", "salesbilling");
    const parsed = z.object({ tableSessionId: id, customerId: id.nullable(), previousCustomerId: id.optional() }).safeParse(b);
    if (!parsed.success || (parsed.data.customerId === null && parsed.data.previousCustomerId === undefined)) {
      throw new ApiError(422, "Invalid customer assignment.");
    }
    if (!this.s.assignCustomer) throw new ApiError(501, "Customer assignment is unavailable.");
    const { tableSessionId, customerId, previousCustomerId } = parsed.data;
    const assignment = await this.s.assignCustomer(
      a,
      BigInt(tableSessionId),
      customerId === null ? null : BigInt(customerId),
      previousCustomerId === undefined ? undefined : BigInt(previousCustomerId),
    );
    if (typeof assignment === "string") {
      result(assignment);
      throw new ApiError(500, "Could not assign customer.");
    }
    return assignment;
  }
  async session(a: Account, b: unknown) {
    await this.auth(a, "view");
    const p = z.object({ tableSessionId: id }).safeParse(b);
    if (!p.success) throw new ApiError(422, "Invalid table session.");
    const x = await this.s.session(a.client.id, BigInt(p.data.tableSessionId));
    if (!x) throw new ApiError(404, "Table session not found.");
    return x;
  }
  async all(a: Account, b: unknown) {
    await this.auth(a, "view");
    const p = z
      .object({ status: z.number().int().min(1).max(5).nullable() })
      .safeParse(b);
    if (!p.success) throw new ApiError(422, "Invalid KOT status.");
    return this.bound(
      await this.s.allSessions(
        a.client.id,
        p.data.status ?? undefined,
        this.limit,
      ),
    );
  }
}

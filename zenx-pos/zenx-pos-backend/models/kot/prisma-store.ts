import { restaurantDayStatus, requireOpenDay } from './dining/day-status.ts';
import { menuCombos, resolveLine, activeAddOns, comboData } from './combos.ts'
import { sessionPrinting, orderPrint, ticketRows } from './receipts/printing.ts';
import { addMinutes, bookingPolicy, readDiningPolicy, reservationWindow, windowsOverlap, type DiningPolicy } from "./dining/policy.ts";
import { findActiveWaiter } from "./waiter.ts";
import { disabledKotProducts } from "./menu/product-controls.ts";
import { closeCancelledSession, lockDining, occupiedSessions } from "./dining/lock.ts";
import type { Prisma, PrismaClient } from "@prisma/client";
import { businessCalendarDay, businessDayRange } from "../system/business-time.ts";
import type { Account } from "../auth/contracts.ts";
import type { KotItem, KotStore, ReservationInput } from "./contracts.ts";
type Db = PrismaClient | Prisma.TransactionClient;
const n = (v: unknown) => Number(v);
export class PrismaKotStore implements KotStore {
  private readonly p: PrismaClient;
  constructor(p: PrismaClient) {
    this.p = p;
  }
  async categories(c: bigint, l: number, kotOnly = false) {
    const rows = await this.p.categories.findMany({
        where: { client_id: c, status: 1, trash: 0 },
        orderBy: { category_name: "asc" },
        take: l + 1,
      }),
      subs = await this.p.subCategories.findMany({
        where: {
          client_id: c,
          category_id: { in: rows.slice(0, l).map((x) => x.id) },
          status: 1,
          trash: 0,
        },
        orderBy: { sub_category_name: "asc" },
      });
    const counts = await this.p.$queryRaw<
      { categoryId: bigint | null; productCount: bigint }[]
    >`
      SELECT p.category_id AS categoryId, COUNT(*) AS productCount
      FROM products p
      WHERE p.client_id = ${c} AND p.status = 1 AND p.trash = 0
        AND (${kotOnly ? 1 : 0} = 0 OR NOT EXISTS (
          SELECT 1 FROM product_controls pc
          WHERE pc.client_id = p.client_id AND pc.product_id = p.id AND pc.kot_required = 0
        ))
        AND EXISTS (
          SELECT 1 FROM product_variants v
          WHERE v.product_id = p.id AND v.client_id = p.client_id
            AND v.status = 1 AND v.trash = 0
        )
      GROUP BY p.category_id
    `;
    const productCounts = new Map(counts.map((row) => [row.categoryId, n(row.productCount)]));
    return {
      totalProductCount: counts.reduce((total, row) => total + n(row.productCount), 0),
      rows: rows
        .slice(0, l)
        .map((x) => ({
          id: n(x.id),
          categoryCode: x.category_code,
          categoryName: x.category_name,
          printerPath: x.printer_address ?? x.printer_path,
          productCount: productCounts.get(x.id) ?? 0,
          subCategoryCount: subs.filter((y) => y.category_id === x.id).length,
          subCategories: subs
            .filter((y) => y.category_id === x.id)
            .map((y) => ({
              id: n(y.id),
              subCategoryCode: y.sub_category_code,
              subCategoryName: y.sub_category_name,
            })),
        })),
      truncated: rows.length > l,
    };
  }
  async products(
    c: bigint,
    f: { search?: string; categoryId?: bigint; subCategoryId?: bigint; includeHotKeys?: boolean; kotOnly?: boolean },
    l: number,
  ) {
    const disabled = f.kotOnly ? await disabledKotProducts(this.p, c) : [];
    if (f.includeHotKeys && f.search) {
      const hotKey = await this.p.hotKeysSettings.findFirst({
        where: { client_id: c, short_key: f.search, status: 1 },
        select: { product_id: true, variant_id: true },
      });
      if (hotKey && !disabled.includes(hotKey.product_id)) {
        const match = await this.menuProducts(c, { id: hotKey.product_id }, 1, hotKey.variant_id);
        if (match.rows.length) return match;
      }
    }

    return this.menuProducts(c, {
      ...(disabled.length ? { id: { notIn: disabled } } : {}),
      ...(f.categoryId ? { category_id: f.categoryId } : {}),
      ...(f.subCategoryId ? { sub_category_id: f.subCategoryId } : {}),
      ...(f.search
        ? {
            OR: [
              { product_full_name: { contains: f.search } },
              { product_short_name: { contains: f.search } },
              { product_code: { contains: f.search } },
            ],
          }
        : {}),
    }, l);
  }

  private async menuProducts(c: bigint, filters: Prisma.ProductsWhereInput, l: number, variantId?: bigint) {
    const where: Prisma.ProductsWhereInput = {
        ...filters,
        client_id: c,
        status: 1,
        trash: 0,
      },
      rows = await this.p.products.findMany({
        where,
        orderBy: { product_full_name: "asc" },
        take: l + 1,
      }),
      variants = await this.p.productVariants.findMany({
        where: {
          client_id: c,
          product_id: { in: rows.slice(0, l).map((x) => x.id) },
          ...(variantId === undefined ? {} : { id: variantId }),
          status: 1,
          trash: 0,
        },
        orderBy: { priority: "asc" },
      }),
      units = await this.p.unitTypes.findMany({
        where: {
          client_id: c,
          id: {
            in: rows.flatMap((x) => (x.unit_type_id ? [x.unit_type_id] : [])),
          },
        },
      });
    const combos = await menuCombos(this.p, c, variants);
    const variantsByProduct = new Map<bigint, typeof variants>();
    for (const variant of variants) {
      if (combos.get(variant.id) === null) continue;
      const group = variantsByProduct.get(variant.product_id);
      if (group) group.push(variant);
      else variantsByProduct.set(variant.product_id, [variant]);
    }
    return {
      rows: rows.slice(0, l).flatMap((x) => {
        const productVariants = variantsByProduct.get(x.id) ?? [];
        const addOns = activeAddOns(x.add_ons);
        const [v] = productVariants;
        if (!v) return [];
        return [
          {
            productId: n(x.id),
            productCode: x.product_code,
            productFullName: x.product_full_name,
            productShortName: x.product_short_name,
            dietaryType: x.dietary_type ?? "not_applicable",
            image: x.product_image,
            unitTypeId: x.unit_type_id ? n(x.unit_type_id) : null,
            unitTypeName:
              units.find((y) => y.id === x.unit_type_id)?.unit_type_name ??
              null,
            ...(combos.get(v.id) ? { combo: combos.get(v.id) } : {}),
            variantId: n(v.id),
            packSize: v.pack_size,
            salePrice: n(v.sale_price),
            costPrice: n(v.cost_price),
            mrp: n(v.mrp),
            wholeSalePrice: n(v.whole_sale_price),
            dineInPrice: n(v.dine_in_price),
            takeAwayPrice: n(v.take_away_price),
            ...(Number(v.vip_price) > 0 ? { vipPrice: v.vip_price } : {}),
            variants: productVariants.map((variant) => ({
              ...(combos.get(variant.id) ? { combo: combos.get(variant.id) } : {}),
              ...(addOns.length ? { addOns } : {}),
              variantId: n(variant.id),
              packSize: variant.pack_size,
              salePrice: n(variant.sale_price),
              dineInPrice: n(variant.dine_in_price),
              takeAwayPrice: n(variant.take_away_price),
              ...(Number(variant.vip_price) > 0 ? { vipPrice: variant.vip_price } : {}),
            })),
          },
        ];
      }),
      truncated: rows.length > l,
    };
  }
  async variants(c: bigint, p: bigint, l: number) {
    const product = await this.p.products.findFirst({
        where: { id: p, client_id: c, status: 1, trash: 0 },
      });
    if (!product) return null;
    const addOns = activeAddOns(product.add_ons);
    const choices = await this.p.productVariants.findMany({
        where: { client_id: c, product_id: p, status: 1, trash: 0 },
        orderBy: { priority: "asc" },
        take: l,
      });
    const combos = await menuCombos(this.p, c, choices);
    return choices.filter(v => combos.get(v.id) !== null).map((v) => ({
      ...(combos.get(v.id) ? { combo: combos.get(v.id) } : {}),
      ...(addOns.length ? { addOns } : {}),
      variantId: n(v.id),
      packSize: v.pack_size,
      salePrice: n(v.sale_price),
      costPrice: n(v.cost_price),
      wholeSalePrice: n(v.whole_sale_price),
      dineInPrice: n(v.dine_in_price),
      takeAwayPrice: n(v.take_away_price),
      ...(Number(v.vip_price) > 0 ? { vipPrice: v.vip_price } : {}),
      mrp: n(v.mrp),
      priority: v.priority,
    }));
  }
  private async liveSessions(clientId: bigint, tableIds: bigint[]) {
    const where = { client_id: clientId, table_id: { in: tableIds }, ...occupiedSessions() };
    const sessions = await this.p.tableSessions.findMany({ where });
    const ids = sessions.filter(s => s.bill_no == null && s.bill_date == null).map(s => s.id);
    if (!ids.length) return sessions;

    // Older servers could cancel the last ticket without closing its dining session.
    // A newly seated party with no tickets must stay occupied.
    const tickets = await this.p.kotMast.findMany({
      where: { client_id: clientId, table_session_id: { in: ids } },
      select: { table_session_id: true, kot_status: true },
    });
    const cancelled = new Set<bigint>();
    const active = new Set<bigint>();
    for (const ticket of tickets) {
      if (ticket.table_session_id == null) continue;
      (ticket.kot_status === 5 ? cancelled : active).add(ticket.table_session_id);
    }
    const candidates = [...cancelled].filter(id => !active.has(id));
    if (!candidates.length) return sessions;
    await this.p.$transaction(async tx => {
      await lockDining(tx, clientId);
      for (const id of candidates) {
        await closeCancelledSession(tx, clientId, id, null, new Date());
      }
    }, { isolationLevel: "ReadCommitted" });
    return this.p.tableSessions.findMany({ where });
  }

  async layout(
    c: bigint,
    f: { floorId?: bigint; persons?: number; ac?: number; status?: number },
    l: number,
  ) {
    await this.releaseNoShows(c);
    const tables = await this.p.tables.findMany({
      where: {
        client_id: c,
        status: 1,
        trash: 0,
        ...(f.floorId ? { floor_id: f.floorId } : {}),
        ...(f.persons ? { capacity: { gte: f.persons } } : {}),
        ...(f.ac ? { ac_non_ac: f.ac } : {}),
      },
      orderBy: { table_name: "asc" },
      take: l + 1,
    });
    const ids = tables.slice(0, l).map((x) => x.id),
      now = new Date(),
      [sessions, reservations, floors, types] = await Promise.all([
        this.liveSessions(c, ids),
        this.pendingReservations(this.p, c, ids),
        this.p.floors.findMany({
          where: { client_id: c, id: { in: tables.map((x) => x.floor_id) } },
        }),
        this.p.tableTypes.findMany({
          where: {
            client_id: c,
            id: { in: tables.map((x) => x.table_type_id) },
          },
        }),
      ]);
    const walkInPolicy = await readDiningPolicy(this.p, c);
    const summary = { occupied: 0, reserved: 0, available: 0, maintenance: 0 },
      rows = tables.slice(0, l).map((t) => {
        const session = sessions.find((x) => x.table_id === t.id),
          reservation = reservations
            .filter((x) => x.table_id === t.id && this.reservationIsPending(x, now))
            .sort((a, b) => +a.reservation_time - +b.reservation_time)[0];
        const timing = reservation ? this.reservationTiming(reservation, now) : null;
        const occupancy = session ? this.occupancyState(session, now) : null;
        const status = t.table_under_maintenance
          ? 4
          : session
            ? 1
            : timing?.holdActive
              ? 2
              : 3;
        summary[
          status === 1
            ? "occupied"
            : status === 2
              ? "reserved"
              : status === 3
                ? "available"
                : "maintenance"
        ]++;
        return {
          tableId: n(t.id),
          tableCode: t.table_code,
          tableName: t.table_name,
          capacity: t.capacity,
          acOrNonAc: t.ac_non_ac,
          floorId: n(t.floor_id),
          floorName:
            floors.find((x) => x.id === t.floor_id)?.floor_name ?? null,
          tableTypeId: n(t.table_type_id),
          tableType:
            types.find((x) => x.id === t.table_type_id)?.table_type ?? null,
          status,
          statusName: ["", "Occupied", "Reserved", "Available", "Maintenance"][
            status
          ],
          tableSessionId: session ? n(session.id) : null,
          reservationId: timing?.holdActive ? timing.id : null,
          nextReservation: timing,
          occupancy,
          reservationConflict: Boolean(occupancy && timing && (timing.holdActive || (occupancy.expectedAvailableAt && occupancy.expectedAvailableAt > timing.holdFrom))),
          walkInAllowed: status === 3 && (!timing || addMinutes(now, walkInPolicy.diningMinutes + walkInPolicy.cleaningMinutes) <= timing.holdFrom),
        };
      });
    return {
      rows: f.status ? rows.filter((x: any) => x.status === f.status) : rows,
      summary,
      truncated: tables.length > l,
    };
  }
  private reservationTiming(
    row: Parameters<typeof reservationWindow>[0] & { id: bigint; arrived_at: Date | null; reservation_status: number },
    now: Date,
  ) {
    const window = reservationWindow(row);
    return {
      id: n(row.id),
      at: row.reservation_time,
      arrivedAt: row.arrived_at,
      holdFrom: window.holdFrom,
      holdUntil: window.lateUntil,
      holdActive: row.reservation_status === 1 && now >= window.holdFrom,
      waiting: row.reservation_status === 1 && Boolean(row.arrived_at),
      arrivalFrom: addMinutes(row.reservation_time, -window.policy.earlyArrivalMinutes),
      checkInFrom: window.earlyFrom,
      expectedAvailableAt: window.endsAt,
    };
  }

  private occupancyState(
    session: { checkin_time: Date | null; session_status: number; dining_policy: unknown; departed_at: Date | null },
    now: Date,
  ) {
    const policy = bookingPolicy(session.dining_policy);
    const expectedEnd = addMinutes(session.checkin_time ?? now, policy.diningMinutes);
    const occupiedUntil = session.departed_at ?? (expectedEnd > now ? expectedEnd : now);
    return {
      state: session.departed_at ? "cleaning" : session.session_status === 2 ? "paid_occupied" : "dining",
      departedAt: session.departed_at,
      expectedAvailableAt: addMinutes(occupiedUntil, policy.cleaningMinutes),
      overrun: !session.departed_at && now > expectedEnd,
    };
  }

  async table(c: bigint, id: bigint) {
    const t = await this.p.tables.findFirst({
      where: { id, client_id: c, status: 1, trash: 0 },
    });
    if (!t) return null;
    await this.releaseNoShows(c);
    const now = new Date();
    const [[s], reservations] = await Promise.all([
      this.liveSessions(c, [id]),
      this.pendingReservations(this.p, c, [id]),
    ]);
    const next = reservations.find(row => this.reservationIsPending(row, now));
    return {
      tableId: n(t.id),
      tableCode: t.table_code,
      tableName: t.table_name,
      capacity: t.capacity,
      acOrNonAc: t.ac_non_ac,
      maintenance: t.table_under_maintenance,
      session: s
        ? { id: n(s.id), customerId: s.customer_id ? n(s.customer_id) : null }
        : null,
      nextReservation: next ? this.reservationTiming(next, now) : null,
      occupancy: s ? this.occupancyState(s, now) : null,
    };
  }
  async tableReservations(c: bigint, id: bigint, d: Date, l: number) {
    await this.releaseNoShows(c);
    if (
      !(await this.p.tables.findFirst({
        where: { id, client_id: c, status: 1, trash: 0 },
      }))
    )
      return null;
    return this.reservationRows(
      c,
      {
        table_id: id,
        reservation_time: businessDayRange(d),
        reservation_status: 1,
      },
      l,
    );
  }
  async availability(
    c: bigint,
    t: bigint,
    at: Date,
    duration: number,
    exclude?: bigint,
  ) {
    const table = await this.p.tables.findFirst({
      where: { id: t, client_id: c, status: 1, trash: 0 },
    });
    if (!table) return null;
    if (table.table_under_maintenance) return { available: false };
    const allocation = await this.allocationPolicy(this.p, c, exclude);
    return this.slotAvailability(this.p, c, t, at, duration ?? allocation.duration, exclude, allocation.policy);
  }

  private async overlappingReservations(
    db: Db, clientId: bigint, tableIds: bigint[], at: Date, duration: number,
    exclude?: bigint, policy?: DiningPolicy, holdUntil: Date | null = null,
  ) {
    if (!tableIds.length) return [];
    const requested = reservationWindow({
      reservation_time: at, duration_minutes: duration, dining_policy: policy, hold_until: holdUntil,
    });
    const end = policy ? requested.endsAt : addMinutes(at, duration);
    const rows = await db.tableReservations.findMany({
      where: {
        client_id: clientId,
        table_id: { in: tableIds },
        reservation_status: { in: [1, 5] },
        ...(exclude ? { id: { not: exclude } } : {}),
        reservation_time: { lt: policy ? addMinutes(end, 1440) : end },
      },
      orderBy: { reservation_time: "asc" },
    });
    const now = new Date();
    const overlaps = rows.filter(row => {
      const window = reservationWindow(row);
      if (row.reservation_status === 1 && !row.arrived_at && window.policy.autoReleaseNoShow && now > window.lateUntil)
        return false;
      // Older bookings retain their original allocation interval.
      return row.dining_policy && policy
        ? windowsOverlap(requested.holdFrom, end, window.holdFrom, window.endsAt)
        : windowsOverlap(at, addMinutes(at, duration), row.reservation_time, addMinutes(row.reservation_time, row.duration_minutes));
    });
    const completed = await this.completedReservations(clientId, overlaps
      .filter(row => row.reservation_status === 5).map(row => row.id), db);
    return overlaps.filter(row => !completed.has(row.id));
  }

  private async allocationPolicy(db: Db, c: bigint, exclude?: bigint) {
    const booking = exclude ? await db.tableReservations.findFirst({ where: { id: exclude, client_id: c } }) : null;
    const policy = booking ? bookingPolicy(booking.dining_policy) : await readDiningPolicy(db, c);
    return { policy, duration: booking?.duration_minutes ?? policy.diningMinutes };
  }

  async availableReservationTables(c: bigint, at: Date, duration: number | undefined, persons: number, exclude?: bigint) {
    const tables = await this.p.tables.findMany({
      where: { client_id: c, status: 1, trash: 0, table_under_maintenance: 0, capacity: { gte: persons } },
      orderBy: [{ capacity: "asc" }, { id: "asc" }],
    });
    const [floors, types] = await Promise.all([
      this.p.floors.findMany({ where: { client_id: c, id: { in: tables.map(table => table.floor_id) }, status: 1, trash: 0 } }),
      this.p.tableTypes.findMany({ where: { client_id: c, id: { in: tables.map(table => table.table_type_id) } } }),
    ]);
    const namesByFloor = new Map(floors.map(floor => [floor.id, floor.floor_name]));
    const namesByType = new Map(types.map(type => [type.id, type.table_type]));
    const allocation = await this.allocationPolicy(this.p, c, exclude);
    const tableIds = tables.map(table => table.id);
    const [conflicts, occupied] = await Promise.all([
      this.overlappingReservations(this.p, c, tableIds, at, duration ?? allocation.duration, exclude, allocation.policy),
      this.occupancyConflicts(this.p, c, tableIds, at, allocation.policy),
    ]);
    const blocked = new Set([...conflicts, ...occupied].map(row => row.table_id));
    return tables.filter(table => namesByFloor.has(table.floor_id) && !blocked.has(table.id)).map(table => ({
      id: n(table.id), name: table.table_name, code: table.table_code, seats: table.capacity,
      floorName: namesByFloor.get(table.floor_id), tableType: namesByType.get(table.table_type_id) ?? null,
    }));
  }

  private async slotAvailability(db: Db, c: bigint, t: bigint, at: Date, duration: number, exclude?: bigint, policy?: DiningPolicy, holdUntil?: Date | null) {
    const [conflict] = await this.overlappingReservations(db, c, [t], at, duration, exclude, policy, holdUntil);
    const occupied = policy && !conflict ? await this.occupancyConflicts(db, c, [t], at, policy) : [];
    return conflict
      ? {
          available: false,
          conflict: {
            reservationId: n(conflict.id),
            reservedFrom: conflict.reservation_time,
            reservedTo: new Date(
              +conflict.reservation_time + conflict.duration_minutes * 60000,
            ),
          },
        }
      : { available: !occupied.length };
  }

  private async occupancyConflicts(db: Db, c: bigint, tables: bigint[], at: Date, policy: DiningPolicy) {
    if (!tables.length) return [];
    const now = new Date();
    const hold = addMinutes(at, -policy.holdMinutes);
    const occupied = await db.tableSessions.findMany({
      where: { client_id: c, table_id: { in: tables }, ...occupiedSessions() },
    });
    return occupied.filter(session => {
      const availableAt = this.occupancyState(session, now).expectedAvailableAt;
      return hold <= now || hold < availableAt;
    });
  }
  async customer(
    db: Db,
    c: bigint,
    name: string,
    mobile: string,
    user: bigint,
  ) {
    let x = await db.customers.findFirst({
      where: { client_id: c, mobile, trash: 0 },
    });
    if (!x)
      x = await db.customers.create({
        data: {
          client_id: c,
          customer_name: name,
          mobile,
          status: 1,
          trash: 0,
          created_by: Number(user),
          updated_by: Number(user),
          created_at: new Date(),
          updated_at: new Date(),
        },
      });
    return x;
  }
  async createReservation(a: Account, i: ReservationInput) {
    return this.p.$transaction(async (tx) => {
      const clientId = a.client.id;
      await lockDining(tx, clientId);
      if (i.requestKey && await tx.tableReservations.findFirst({ where: { client_id: clientId, request_key: i.requestKey } }))
        return "created";
      const t = await tx.tables.findFirst({
        where: { id: i.tableId, client_id: clientId, status: 1, trash: 0 },
      });
      if (!t) return "table_missing";
      if (t.capacity < i.persons) return "capacity";
      if (t.table_under_maintenance) return "maintenance";
      const policy = await readDiningPolicy(tx, clientId);
      const duration = i.duration ?? policy.diningMinutes;
      if (!policy.enabled) return "disabled";
      if (i.at <= new Date()) return "past";
      if (!(await this.slotAvailability(tx, clientId, i.tableId, i.at, duration, undefined, policy)).available)
        return "conflict";
      const c = await this.customer(
        tx,
        a.client.id,
        i.customerName,
        i.customerMobile,
        a.user.id,
      );
      await tx.tableReservations.create({
        data: {
          client_id: a.client.id,
          table_id: i.tableId,
          customer_id: c.id,
          no_of_persons: i.persons,
          reservation_time: i.at,
          duration_minutes: duration,
          dining_policy: policy,
          request_key: i.requestKey ?? null,
          remarks: i.remarks,
          reservation_status: 1,
          created_by: a.user.id,
          updated_by: a.user.id,
          created_at: new Date(),
          updated_at: new Date(),
        },
      });
      return "created";
    }, { isolationLevel: "ReadCommitted" });
  }
  async reservationRows(
    c: bigint,
    where: Prisma.TableReservationsWhereInput,
    l: number,
    byId = false,
  ) {
    const rows = await this.p.tableReservations.findMany({
        where: { client_id: c, ...where },
        orderBy: byId ? { id: "asc" } : [{ reservation_time: "asc" }, { id: "asc" }],
        take: l,
      }),
      [tables, customers, completed] = await Promise.all([
        this.p.tables.findMany({
          where: { client_id: c, id: { in: rows.map((x) => x.table_id) } },
        }),
        this.p.customers.findMany({
          where: {
            client_id: c,
            id: {
              in: rows.flatMap((x) => (x.customer_id ? [x.customer_id] : [])),
            },
          },
        }),
        this.completedReservations(c, rows.filter(row => row.reservation_status === 5).map(row => row.id)),
      ]);
    return rows
      .slice(0, l)
      .map((x) => ({
        reservationId: n(x.id),
        tableId: n(x.table_id),
        tableCode: tables.find((t) => t.id === x.table_id)?.table_code ?? null,
        tableName: tables.find((t) => t.id === x.table_id)?.table_name ?? null,
        customerId: x.customer_id ? n(x.customer_id) : null,
        customerName:
          customers.find((y) => y.id === x.customer_id)?.customer_name ?? null,
        customerMobile:
          customers.find((y) => y.id === x.customer_id)?.mobile ?? null,
        noOfPersons: x.no_of_persons,
        reservationTime: x.reservation_time,
        durationMinutes: x.duration_minutes,
        ...this.reservationTiming(x, new Date()),
        remarks: x.remarks,
        status: x.reservation_status === 5 && completed.has(x.id) ? 3 : x.reservation_status,
      }));
  }
  private async completedReservations(clientId: bigint, reservations?: bigint[], db: Db = this.p) {
    if (reservations?.length === 0) return new Set<bigint>();
    const sessions = await db.tableSessions.findMany({
      where: {
        client_id: clientId,
        checkout_time: { not: null },
        reservation_id: reservations ? { in: reservations } : { not: null },
      },
      select: { reservation_id: true },
    });
    return new Set(sessions.flatMap(session => session.reservation_id === null ? [] : [session.reservation_id]));
  }

  async listReservations(
    c: bigint,
    f: { search?: string; date?: Date; status?: number; afterId?: bigint },
    l: number,
  ) {
    await this.releaseNoShows(c);
    const completed = f.status === 3 || f.status === 5 ? [...await this.completedReservations(c)] : [];
    const statusFilter = f.status === 3 ? { in: [3, 5] } : f.status ?? { in: [1, 2, 3, 4, 5] };
    const rows = await this.reservationRows(c, {
      reservation_status: statusFilter,
      ...(f.date ? { reservation_time: businessDayRange(f.date) } : {}),
      ...(f.afterId === undefined ? {} : { id: { gt: f.afterId } }),
      AND: [
        ...(f.status === 3 ? [{ OR: [{ reservation_status: 3 }, { id: { in: completed } }] }] : []),
        ...(f.status === 5 ? [{ id: { notIn: completed } }] : []),
      ],
      ...(f.search ? {
        rel_customer_id: { client_id: c, OR: [
          { customer_name: { contains: f.search } },
          { mobile: { contains: f.search } },
        ] },
      } : {}),
    }, l + 1, f.afterId !== undefined);
    return { rows: rows.slice(0, l), truncated: rows.length > l };
  }
  async reservation(c: bigint, id: bigint) {
    await this.releaseNoShows(c);
    return (await this.reservationRows(c, { id }, 1))[0] ?? null;
  }
  async updateReservation(
    a: Account,
    id: bigint,
    i: Omit<ReservationInput, "customerName" | "customerMobile" | "duration">,
  ) {
    return this.p.$transaction(async (tx) => {
      const clientId = a.client.id;
      await lockDining(tx, clientId);
      const where = { id, client_id: clientId, reservation_status: 1 };
      const r = await tx.tableReservations.findFirst({ where });
      if (!r) return "missing";
      const t = await tx.tables.findFirst({
        where: { id: i.tableId, client_id: clientId, status: 1, trash: 0 },
      });
      if (!t) return "table_missing";
      if (t.capacity < i.persons) return "capacity";
      if (t.table_under_maintenance) return "maintenance";
      const rescheduled = +r.reservation_time !== +i.at;
      if (rescheduled && i.at <= new Date()) return "past";
      if (rescheduled || r.table_id !== i.tableId) {
        const slot = await this.slotAvailability(tx, clientId, i.tableId, i.at, r.duration_minutes, id,
          bookingPolicy(r.dining_policy), rescheduled ? null : r.hold_until);
        if (!slot.available) return "conflict";
      }
      const result = await tx.tableReservations.updateMany({
        where: { ...where, table_id: r.table_id, reservation_time: r.reservation_time },
        data: {
          table_id: i.tableId,
          no_of_persons: i.persons,
          reservation_time: i.at,
          ...(rescheduled ? { arrived_at: null, hold_until: null } : {}),
          remarks: i.remarks,
          updated_by: a.user.id,
          updated_at: new Date(),
        },
      });
      return result.count === 1 ? "updated" : "conflict";
    }, { isolationLevel: "ReadCommitted" });
  }

  async markReservationNoShow(a: Account, id: bigint) {
    return this.p.$transaction(async tx => {
      await lockDining(tx, a.client.id);
      const where = { id, client_id: a.client.id };
      const row = await tx.tableReservations.findFirst({ where });
      if (row?.reservation_status === 2) return true;
      const now = new Date();
      if (!row || row.reservation_status !== 1 || row.arrived_at || now <= reservationWindow(row).lateUntil)
        return false;
      await tx.tableReservations.update({
        where: { id }, data: { reservation_status: 2, updated_by: a.user.id, updated_at: now },
      });
      return true;
    }, { isolationLevel: "ReadCommitted" });
  }

  async cancelReservation(a: Account, id: bigint, remarks: string | null) {
    return this.p.$transaction(async tx => {
      await lockDining(tx, a.client.id);
      const row = await tx.tableReservations.findFirst({ where: { id, client_id: a.client.id } });
      if (row?.reservation_status === 4) return true;
      if (row?.reservation_status !== 1) return false;
      await tx.tableReservations.update({
        where: { id },
        data: { reservation_status: 4, remarks, updated_by: a.user.id, updated_at: new Date() },
      });
      return true;
    }, { isolationLevel: "ReadCommitted" });
  }

  async validItems(db: Db, c: bigint, items: KotItem[]) {
    const ps = [...new Set(items.map((x) => x.productId))],
      vs = [...new Set(items.map((x) => x.variantId))],
      [disabled, products, variants] = await Promise.all([
        disabledKotProducts(db, c, ps),
        db.products.findMany({
          where: { client_id: c, id: { in: ps }, status: 1, trash: 0 },
        }),
        db.productVariants.findMany({
          where: { client_id: c, id: { in: vs }, status: 1, trash: 0 },
        }),
      ]);
    return (
      disabled.length === 0 &&
      products.length === ps.length &&
      variants.length === vs.length &&
      items.every((x) =>
        variants.some(
          (v) => v.id === x.variantId && v.product_id === x.productId,
        ),
      )
    );
  }
  private async pendingReservations(db: Db, clientId: bigint, tableIds?: bigint[]) {
    return db.tableReservations.findMany({
      where: { client_id: clientId, reservation_status: 1, ...(tableIds ? { table_id: { in: tableIds } } : {}) },
      orderBy: [{ reservation_time: "asc" }, { id: "asc" }],
    });
  }

  private noShowDue(row: Awaited<ReturnType<PrismaKotStore["pendingReservations"]>>[number], now: Date) {
    const window = reservationWindow(row);
    return window.policy.autoReleaseNoShow && !row.arrived_at && now > window.lateUntil;
  }

  private reservationIsPending(row: Awaited<ReturnType<PrismaKotStore["pendingReservations"]>>[number], now: Date) {
    if (this.noShowDue(row, now)) return false;
    // Historic bookings without a snapshot keep the original time-limited hold.
    return Boolean(row.dining_policy || row.arrived_at || row.hold_until || now < addMinutes(row.reservation_time, row.duration_minutes));
  }

  private async releaseNoShows(clientId: bigint) {
    const now = new Date();
    const candidates = { client_id: clientId, reservation_status: 1, arrived_at: null, reservation_time: { lt: now } };
    const rows = await this.p.tableReservations.findMany({ where: candidates });
    if (!rows.some(row => this.noShowDue(row, now))) return;
    await this.p.$transaction(async tx => {
      await lockDining(tx, clientId);
      const rows = await tx.tableReservations.findMany({ where: candidates });
      const ids = rows.filter(row => this.noShowDue(row, now)).map(row => row.id);
      if (ids.length) await tx.tableReservations.updateMany({
        where: { client_id: clientId, id: { in: ids }, reservation_status: 1 },
        data: { reservation_status: 2, updated_at: now },
      });
    }, { isolationLevel: "ReadCommitted" });
  }

  private async seatingConflict(db: Db, clientId: bigint, tableId: bigint, now: Date, end: Date, ignore?: bigint) {
    return (await this.pendingReservations(db, clientId, [tableId])).some(row => {
      if (row.id === ignore || !this.reservationIsPending(row, now)) return false;
      const window = reservationWindow(row);
      // A prior unresolved hold remains actionable until staff resolves it.
      return window.holdFrom < end;
    });
  }

  async reservationArrival(a: Account, id: bigint) {
    return this.p.$transaction(async tx => {
      await lockDining(tx, a.client.id);
      const row = await tx.tableReservations.findFirst({ where: { id, client_id: a.client.id } });
      if (!row) return "missing";
      if (row.reservation_status !== 1) return "conflict";
      if (row.arrived_at) return "updated";
      const now = new Date();
      const window = reservationWindow(row);
      if (now < addMinutes(row.reservation_time, -window.policy.earlyArrivalMinutes)) return "early";
      if (now > window.lateUntil) return "late";
      await tx.tableReservations.update({ where: { id }, data: { arrived_at: now, updated_by: a.user.id, updated_at: now } });
      return "updated";
    }, { isolationLevel: "ReadCommitted" });
  }

  async extendReservationHold(a: Account, id: bigint, until: Date) {
    return this.p.$transaction(async tx => {
      await lockDining(tx, a.client.id);
      const row = await tx.tableReservations.findFirst({ where: { id, client_id: a.client.id } });
      if (!row) return "missing";
      const now = new Date();
      if (row.reservation_status !== 1 || this.noShowDue(row, now)) return "conflict";
      if (row.hold_until && +row.hold_until === +until) return "updated";
      const window = reservationWindow(row);
      if (until <= now || until <= window.lateUntil || until > addMinutes(row.reservation_time, 1440)) return "conflict";
      if (!(await this.slotAvailability(tx, a.client.id, row.table_id, row.reservation_time, row.duration_minutes, id, window.policy, until)).available)
        return "conflict";
      await tx.tableReservations.update({ where: { id }, data: { hold_until: until, updated_by: a.user.id, updated_at: now } });
      return "updated";
    }, { isolationLevel: "ReadCommitted" });
  }

  async listWaiters(clientId: bigint, limit: number) {
    const roles = await this.p.clientRoles.findMany({
      where: { client_id: clientId, status: 1, trash: 0 },
      select: { id: true, role_title: true },
    });
    const roleIds = roles.filter(role => role.role_title?.trim().toLowerCase() === "waiter").map(role => Number(role.id));
    if (!roleIds.length) return { rows: [], truncated: false };
    const waiters = await this.p.clientUsers.findMany({
      where: { client_id: clientId, role_id: { in: roleIds }, status: 1, trash: 0 },
      orderBy: [{ name: "asc" }, { id: "asc" }],
      select: { id: true, name: true },
      take: limit + 1,
    });
    return { rows: waiters.slice(0, limit).map(waiter => ({ id: n(waiter.id), name: waiter.name })), truncated: waiters.length > limit };
  }

  async assignWaiter(a: Account, sessionId: bigint, waiterId: bigint | null) {
    return this.p.$transaction(async tx => {
      const clientId = a.client.id;
      await lockDining(tx, clientId);
      if (waiterId !== null && waiterId !== a.user.id && !(await findActiveWaiter(tx, clientId, waiterId))) return "waiter_missing" as const;
      const result = await tx.tableSessions.updateMany({
        where: { id: sessionId, client_id: clientId, session_status: 1, checkout_time: null },
        data: { waiter_id: waiterId, updated_by: a.user.id, updated_at: new Date() },
      });
      return result.count ? "updated" as const : "session_missing" as const;
    }, { isolationLevel: "ReadCommitted" });
  }

  async assignCustomer(a: Account, sessionId: bigint, customerId: bigint | null, previousCustomerId?: bigint) {
    return this.p.$transaction(async tx => {
      const clientId = a.client.id;
      await lockDining(tx, clientId);
      const session = await tx.tableSessions.findFirst({
        where: { id: sessionId, client_id: clientId, session_status: 1, checkout_time: null },
        select: { customer_id: true, reservation_id: true },
      });
      if (!session) return "session_missing" as const;
      if (customerId === null) {
        if (session.reservation_id !== null) return "reservation_customer" as const;
        if (session.customer_id !== null && session.customer_id !== previousCustomerId) return "customer_assigned" as const;
        if (session.customer_id !== null) {
          const now = new Date();
          const updated = await tx.tableSessions.updateMany({
            where: { id: sessionId, client_id: clientId, session_status: 1, checkout_time: null, customer_id: session.customer_id },
            data: { customer_id: null, updated_by: a.user.id, updated_at: now },
          });
          if (!updated.count) return "session_missing" as const;
          await tx.kotTempTran.updateMany({
            where: { client_id: clientId, table_session_id: sessionId, customer_id: session.customer_id },
            data: { customer_id: null, updated_at: now },
          });
        }
        return { customerId: null, customerName: null, customerMobile: null, customerType: null };
      }
      if (session.customer_id !== null && session.customer_id !== customerId) return "customer_assigned" as const;
      const customer = await tx.customers.findFirst({
        where: { id: customerId, client_id: clientId, status: 1, trash: 0 },
        select: { id: true, customer_name: true, mobile: true, customer_type: true },
      });
      if (!customer) return "customer_missing" as const;
      if (session.customer_id === null) {
        const updated = await tx.tableSessions.updateMany({
          where: { id: sessionId, client_id: clientId, session_status: 1, checkout_time: null, customer_id: null },
          data: { customer_id: customer.id, updated_by: a.user.id, updated_at: new Date() },
        });
        if (!updated.count) return "session_missing" as const;
      }
      await tx.kotTempTran.updateMany({
        where: { client_id: clientId, table_session_id: sessionId, customer_id: null },
        data: { customer_id: customer.id, updated_at: new Date() },
      });
      return {
        customerId: n(customer.id),
        customerName: customer.customer_name,
        customerMobile: customer.mobile,
        customerType: customer.customer_type,
      };
    }, { isolationLevel: "ReadCommitted" });
  }

  async startSession(
    a: Account,
    i: {
      reservationId?: bigint;
      tableId?: bigint;
      requestKey?: string;
      arrivalConfirmed?: boolean;
      waiterId?: bigint;
      customerName?: string;
      customerMobile?: string;
      persons?: number;
      remarks: string | null;
      items: KotItem[];
    },
  ) {
    // Replays are still readable after day close. Only new sessions obey the day-close guard.
    const closed = await this.p.dayCloseDetails.findFirst({ where: { client_id: a.client.id, day_close_date: businessDayRange(new Date()) }, select: { id: true } });
    if (closed) return "day_closed" as const;
    return this.p.$transaction(
      async (tx) => {
        const clientId = a.client.id;
        await lockDining(tx, clientId);
        const reservation = i.reservationId
          ? await tx.tableReservations.findFirst({ where: { id: i.reservationId, client_id: clientId } })
          : null;
        if (i.reservationId && !reservation) return "missing";
        const tableId = reservation?.table_id ?? i.tableId!;
        const previous = i.reservationId || i.requestKey
          ? await tx.tableSessions.findFirst({
              where: { client_id: clientId, ...(i.reservationId ? { reservation_id: i.reservationId } : { request_key: i.requestKey }) },
              orderBy: { id: "asc" },
            })
          : null;
        if (previous) {
          if (!i.reservationId && previous.table_id !== tableId) return "conflict";
          return this.sessionStartResult(previous, reservation);
        }
        requireOpenDay(await restaurantDayStatus(tx, clientId));
        if (reservation && reservation.reservation_status !== 1) return "conflict";
        const t = await tx.tables.findFirst({
          where: { id: tableId, client_id: clientId, status: 1, trash: 0 },
        });
        if (!t) return "table_missing";
        if (t.table_under_maintenance) return "maintenance";
        const persons = reservation?.no_of_persons ?? i.persons ?? null;
        if (persons && persons > t.capacity) return "capacity";
        const now = new Date();
        const policy = reservation ? bookingPolicy(reservation.dining_policy) : await readDiningPolicy(tx, clientId);
        const duration = reservation?.duration_minutes ?? policy.diningMinutes;
        if (reservation) {
          const window = reservationWindow(reservation);
          if (now < window.earlyFrom) return "early";
          if (now > window.lateUntil && !reservation.arrived_at) return "late";
          if (!reservation.arrived_at && i.arrivalConfirmed === false) return "arrival_required";
        }
        if (await tx.tableSessions.findFirst({
          where: { client_id: clientId, table_id: tableId, ...occupiedSessions() },
        })) return "occupied";
        if (await this.seatingConflict(tx, clientId, tableId, now, addMinutes(now, duration + policy.cleaningMinutes), reservation?.id))
          return "reserved";
        const config = i.items.length ? await sessionPrinting(tx, clientId) : null;
        if (config?.disabled) return "kot_disabled";
        if (i.items.length && !(await this.validItems(tx, clientId, i.items))) return "product_missing";
        // Seating alone does not assign a waiter. The first KOT defaults to its creator.
        const waiterId = i.waiterId ?? (i.items.length ? a.user.id : null);
        if (waiterId != null && !(i.items.length && waiterId === a.user.id) &&
            !(await findActiveWaiter(tx, clientId, waiterId))) return "waiter_missing";
        if (reservation) {
          await tx.tableReservations.update({
            where: { id: reservation.id },
            data: { reservation_status: 5, arrived_at: reservation.arrived_at ?? now, updated_by: a.user.id, updated_at: now },
          });
        }
        const customer = reservation
            ? reservation.customer_id && await tx.customers.findFirst({
                where: { id: reservation.customer_id, client_id: clientId },
              })
            : i.customerName && i.customerMobile
              ? await this.customer(tx, clientId, i.customerName, i.customerMobile, a.user.id)
              : null,
          session = await tx.tableSessions.create({
            data: {
              client_id: clientId,
              table_id: tableId,
              waiter_id: waiterId,
              customer_id: customer ? customer.id : null,
              reservation_id: reservation?.id ?? null,
              session_status: 1,
              checkin_time: now,
              dining_policy: { ...policy, diningMinutes: duration },
              guest_count: persons,
              request_key: reservation ? null : i.requestKey ?? null,
              created_by: a.user.id,
              updated_by: a.user.id,
              created_at: now,
              updated_at: now,
            },
          });
        let event = {};
        if (i.items.length) {
          const kotDate = businessCalendarDay(now);
          const last = await tx.kotMast.findFirst({
            where: { client_id: a.client.id, kot_date: kotDate },
            orderBy: { id: "desc" },
          }),
          kot = await tx.kotMast.create({
            data: {
              client_id: a.client.id,
              kot_no: String(Number(last?.kot_no ?? 0) + 1),
              printing: config?.raw ?? null,
              kot_date: kotDate,
              table_session_id: session.id,
              table_id: tableId,
              waiter_id: waiterId,
              kot_status: 1,
              remarks: i.remarks,
              created_by: a.user.id,
              updated_by: a.user.id,
              created_at: now,
              updated_at: now,
            },
          });
          const choices = await tx.productVariants.findMany({
            where: { id: { in: i.items.map(row => row.variantId) }, client_id: a.client.id, status: 1, trash: 0 },
          });
          const defs = await menuCombos(tx, a.client.id, choices);
          const customized = i.items.filter(row => row.combo?.id === 0);
          const products = customized.length ? await tx.products.findMany({
            where: { client_id: clientId, id: { in: customized.map(row => row.productId) }, status: 1, trash: 0 },
          }) : [];
          for (const x of i.items) {
            const variant = choices.find(v => v.id === x.variantId && v.product_id === x.productId);
            if (!variant) throw new Error("Invalid product or variant.");
            const combo = resolveLine(defs.get(x.variantId), x.combo, x.qty, products.find(p => p.id === x.productId), variant.dine_in_price);
            const price = combo?.price ?? Number(variant.dine_in_price);
            await tx.kotTran.create({
              data: {
                client_id: a.client.id,
                kot_id: kot.id,
                product_id: x.productId,
                variant_id: x.variantId,
                ...comboData(combo),
                qty: x.qty,
                price,
                amount: x.qty * price,
                item_status: 1,
                remarks: x.remarks,
                created_at: now,
                updated_at: now,
              },
            });
          }
          event = await orderPrint(tx, kot);
        }
        return { ...this.sessionStartResult(session, reservation), ...event };
      },
      { isolationLevel: "ReadCommitted" },
    );
  }
  async updateOccupancy(a: Account, id: bigint, action: "departed" | "cleaned") {
    return this.p.$transaction(async tx => {
      await lockDining(tx, a.client.id);
      const session = await tx.tableSessions.findFirst({ where: { id, client_id: a.client.id } });
      if (!session) return "session_missing";
      if (session.session_status !== 2 || !session.checkout_time || !session.dining_policy)
        return "invalid_occupancy";
      if (action === "departed" ? session.departed_at : session.cleaned_at) return "updated";
      if (action === "cleaned" && !session.departed_at) return "invalid_occupancy";
      const now = new Date();
      await tx.tableSessions.update({
        where: { id },
        data: {
          ...(action === "departed" ? { departed_at: now } : { cleaned_at: now }),
          updated_at: now,
          updated_by: a.user.id,
        },
      });
      return "updated";
    }, { isolationLevel: "ReadCommitted" });
  }

  private sessionStartResult(
    session: { id: bigint; table_id: bigint; customer_id: bigint | null; guest_count: number | null; session_status: number },
    reservation: { id: bigint; no_of_persons: number; reservation_time: Date; duration_minutes: number } | null,
  ) {
    return {
      tableSessionId: n(session.id),
      tableId: n(session.table_id),
      customerId: session.customer_id ? n(session.customer_id) : null,
      noOfPersons: session.guest_count ?? reservation?.no_of_persons ?? null,
      sessionStatus: session.session_status,
      reservationId: reservation ? n(reservation.id) : null,
      reservationTime: reservation?.reservation_time ?? null,
      durationMinutes: reservation?.duration_minutes ?? null,
    };
  }

  async shift(a: Account, sid: bigint, to: bigint) {
    return this.p.$transaction(async tx => {
      const clientId = a.client.id;
      await lockDining(tx, clientId);
      const session = await tx.tableSessions.findFirst({
        where: { id: sid, client_id: clientId, session_status: 1, checkout_time: null },
      });
      if (!session) return "session_missing";
      if (session.table_id === to) return "same";
      const table = await tx.tables.findFirst({ where: { id: to, client_id: clientId, status: 1, trash: 0 } });
      if (!table) return "table_missing";
      if (table.table_under_maintenance) return "maintenance";
      if (session.guest_count && session.guest_count > table.capacity) return "capacity";
      if (await tx.tableSessions.findFirst({ where: { client_id: clientId, table_id: to, ...occupiedSessions() } }))
        return "occupied";
      const now = new Date();
      const policy = bookingPolicy(session.dining_policy);
      const expectedEnd = addMinutes(session.checkin_time ?? now, policy.diningMinutes);
      const end = addMinutes(expectedEnd > now ? expectedEnd : now, policy.cleaningMinutes);
      if (await this.seatingConflict(tx, clientId, to, now, end, session.reservation_id ?? undefined)) return "reserved";
      await tx.tableSessions.update({ where: { id: sid }, data: { table_id: to, updated_by: a.user.id, updated_at: now } });
      await tx.kotMast.updateMany({
        where: { client_id: clientId, table_session_id: sid, kot_status: { not: 5 } },
        data: { table_id: to, updated_by: a.user.id, updated_at: now },
      });
      if (session.reservation_id) await tx.tableReservations.updateMany({
        where: { id: session.reservation_id, client_id: clientId, reservation_status: 5 },
        data: { table_id: to, updated_by: a.user.id, updated_at: now },
      });
      return "shifted";
    }, { isolationLevel: "ReadCommitted" });
  }

  async sessionData(c: bigint, sid: bigint, status?: number) {
    const s = await this.p.tableSessions.findFirst({
      where: { id: sid, client_id: c, session_status: 1, checkout_time: null },
    });
    if (!s) return null;
    const [kots, table, customer, waiter, reservation] = await Promise.all([
        this.p.kotMast.findMany({
          where: {
            client_id: c,
            table_session_id: sid,
            ...(status ? { kot_status: status } : {}),
          },
          orderBy: { id: "asc" },
        }),
        this.p.tables.findFirst({ where: { id: s.table_id, client_id: c } }),
        s.customer_id
          ? this.p.customers.findFirst({
              where: { id: s.customer_id, client_id: c },
            })
          : null,
        s.waiter_id
          ? this.p.clientUsers.findFirst({
              where: { id: s.waiter_id, client_id: c },
            })
          : null,
        s.reservation_id ? this.p.tableReservations.findFirst({
          where: { id: s.reservation_id, client_id: c },
          select: { id: true, no_of_persons: true, reservation_time: true },
        }) : null,
      ]);
    return {
      tableSessionId: n(s.id),
      tableId: n(s.table_id),
      tableName: table?.table_name ?? null,
      customerId: s.customer_id == null ? null : n(s.customer_id),
      customerName: customer?.customer_name ?? null,
      customerMobile: customer?.mobile ?? null,
      customerType: customer?.customer_type ?? null,
      noOfPersons: s.guest_count ?? reservation?.no_of_persons ?? null,
      reservationId: reservation ? n(reservation.id) : null,
      reservationTime: reservation?.reservation_time ?? null,
      waiterId: s.waiter_id == null ? null : n(s.waiter_id),
      waiterName: waiter?.name ?? null,
      kots: await ticketRows(this.p, c, kots),
    };
  }
  async session(c: bigint, id: bigint) {
    return this.sessionData(c, id);
  }
  async allSessions(c: bigint, status: number | undefined, l: number) {
    const sessions = await this.p.tableSessions.findMany({
        where: { client_id: c, session_status: 1, checkout_time: null },
        orderBy: { created_at: "asc" },
        take: l + 1,
      }),
      rows = [];
    for (const s of sessions.slice(0, l)) {
      const x = await this.sessionData(c, s.id, status);
      if (x && (x as any).kots.length) rows.push(x);
    }
    // Paid direct orders remain visible to KDS until served or cancelled.
    const direct = await this.p.kotMast.findMany({
      where: {client_id: c, table_session_id: null, direct_bill_id: {not:null},
        kot_status: status ? {equals:status, lt:4} : {lt:4}},
      orderBy: {id:'asc'}, take: l + 1,
    });
    if (direct.length) {
      const tickets = await ticketRows(this.p, c, direct.slice(0,l));
      for (const ticket of tickets) rows.push({tableSessionId:null, tableId:null,
        orderType:ticket.remarks?.startsWith('Delivery') ? 'delivery'
          : ticket.remarks?.startsWith('Take Away') ? 'takeaway' : 'dine-in',
        customerName:null,waiterName:null,tableName:ticket.remarks, kots:[ticket]});
    }
    const [
        totalKots,
        pendingKots,
        preparingKots,
        readyKots,
        servedKots,
        cancelledKots,
      ] = await Promise.all([
        this.p.kotMast.count({ where: { client_id: c } }),
        ...([1, 2, 3, 4, 5] as const).map((kot_status) =>
          this.p.kotMast.count({ where: { client_id: c, kot_status } }),
        ),
      ]),
      counts = {
        totalKots,
        pendingKots,
        preparingKots,
        readyKots,
        servedKots,
        cancelledKots,
      };
    return { rows, counts, truncated: sessions.length > l || direct.length > l };
  }
}

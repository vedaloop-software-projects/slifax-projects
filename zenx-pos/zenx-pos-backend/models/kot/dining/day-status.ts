import type { Prisma } from "@prisma/client";
import { ApiError } from "../../../routes/auth/service.ts";
import {
  businessCalendarDay,
  businessDateText,
  businessDayRange,
} from "../../system/business-time.ts";

type Db = Prisma.TransactionClient;

// Restaurant bills stay in kot_bill_mast after closing. The last close is
// the boundary, unlike retail where closed bills move to the archive.
export async function restaurantDayStatus(
  db: Db,
  client_id: bigint,
  now = new Date()
) {
  const today = businessDateText(now);
  const { gte: start, lt: end } = businessDayRange(now);
  const last = await db.dayCloseDetails.findFirst({
    where: { client_id, day_close_date: { lt: end } },
    orderBy: { day_close_date: "desc" },
    select: { day_close_date: true },
  });
  if (last && last.day_close_date >= start)
    return { today, todayClosed: true, pendingDate: null };
  const since = last && businessDayRange(last.day_close_date).lt;
  if (since && since >= start)
    return { today, todayClosed: false, pendingDate: null };
  const timestamps = { ...(since ? { gte: since } : {}), lt: start };
  const [bill, ticket, session] = await Promise.all([
    db.kotBillMast.aggregate({
      where: { client_id, bill_date: timestamps },
      _min: { bill_date: true },
    }),
    db.kotMast.aggregate({
      where: {
        client_id,
        kot_date: {
          ...(since ? { gte: businessCalendarDay(since) } : {}),
          lt: businessCalendarDay(now),
        },
      },
      _min: { kot_date: true },
    }),
    db.tableSessions.aggregate({
      where: { client_id, checkin_time: timestamps },
      _min: { checkin_time: true },
    }),
  ]);
  // kot_date is a SQL DATE. Compare all three sources as calendar dates.
  const dates = [
    bill._min.bill_date && businessCalendarDay(bill._min.bill_date),
    ticket._min.kot_date,
    session._min.checkin_time && businessCalendarDay(session._min.checkin_time),
  ].filter((d): d is Date => !!d);
  const pendingDate = dates.length
    ? new Date(Math.min(...dates.map(Number)))
        .toISOString()
        .slice(0, 10)
        .split("-")
        .reverse()
        .join("-")
    : null;
  return { today, todayClosed: false, pendingDate };
}

export function requireOpenDay(
  status: Awaited<ReturnType<typeof restaurantDayStatus>>,
  settlement?: Date | null
) {
  if (status.todayClosed)
    throw new ApiError(
      409,
      "Day is already closed. Billing resumes on the next business date."
    );
  if (
    status.pendingDate &&
    (!settlement || businessDateText(settlement) !== status.pendingDate)
  )
    throw new ApiError(
      409,
      "Close " +
        status.pendingDate +
        " before starting new bills or KOT orders."
    );
}

import { Prisma } from '@prisma/client'
import type { CouponEligibility } from '../coupon/contracts.ts'
import { businessCalendarDay } from '../system/business-time.ts'
import { cents } from './complimentary.ts'

function activeCoupons(clientId: bigint) {
  const today = businessCalendarDay()
  return { client_id: clientId, status: 1, from_date: { lte: today }, to_date: { gte: today } }
}

type CouponCustomer = { id: bigint; type: number }

export function assertCouponEligibility(value: Prisma.JsonValue | undefined, customer: CouponCustomer | null) {
  const eligibility = value as CouponEligibility | null | undefined
  if (eligibility == null || eligibility.mode === 'all') return
  if (customer && (
    (eligibility.mode === 'selected' && eligibility.customerIds.includes(Number(customer.id))) ||
    (eligibility.mode === 'segments' && eligibility.customerTypes.some(type => type === customer.type))
  )) return
  throw new Error('Coupon is not available for this customer.')
}

export async function findKotCoupon(db: Prisma.TransactionClient, clientId: bigint, code: string, billAmount: number, customer?: CouponCustomer | null | (() => Promise<CouponCustomer | null>)) {
  const coupon = await db.coupons.findFirst({
    where: { ...activeCoupons(clientId), coupon_code: code },
  })
  if (!coupon || billAmount < Number(coupon.min_amount)) throw new Error('Coupon is not applicable.')
  if (coupon.customer_eligibility != null) {
    assertCouponEligibility(coupon.customer_eligibility, typeof customer === 'function' ? await customer() : customer ?? null)
  }
  const percentage = Number(coupon.discount_percentage)
  const value = percentage > 0 ? billAmount * percentage / 100 : Number(coupon.discount_value)
  return { id: coupon.id, code: coupon.coupon_code, discountAmount: Math.min(value, billAmount) }
}

type Line = { comboDiscountBlocked?: boolean; id: bigint; amount: unknown; discount_amount: unknown; gst_percentage: unknown }
const base = (row: Line) => row.comboDiscountBlocked ? 0 : Math.max(0, cents(Number(row.amount) - Number(row.discount_amount)))
const eligibleSubtotal = (rows: Line[]) => rows.reduce((sum, row) => sum + base(row), 0)

export async function listKotCoupons(db: Prisma.TransactionClient, clientId: bigint, rows: Line[], search: string, page: number, customer: CouponCustomer | null = null) {
  const subtotal = eligibleSubtotal(rows)
  if (!subtotal) return { coupons: [], pagination: { lastPage: 1 } }
  const where: Prisma.CouponsWhereInput = {
    ...activeCoupons(clientId),
    min_amount: { lte: subtotal / 100 },
    AND: [
      { OR: [
        { customer_eligibility: { equals: Prisma.DbNull } },
        ...(customer ? [
          { AND: [
            { customer_eligibility: { path: '$.mode', equals: 'selected' } },
            { customer_eligibility: { path: '$.customerIds', array_contains: Number(customer.id) } },
          ] },
          { AND: [
            { customer_eligibility: { path: '$.mode', equals: 'segments' } },
            { customer_eligibility: { path: '$.customerTypes', array_contains: customer.type } },
          ] },
        ] : []),
      ] },
      { OR: [{ discount_percentage: { gte: 50 / subtotal } }, { discount_value: { gte: 0.005 } }] },
      ...(search ? [{ OR: [{ coupon_code: { contains: search } }, { coupon_name: { contains: search } }] }] : []),
    ],
  }
  const pageSize = 25
  const [count, coupons] = await Promise.all([
    db.coupons.count({ where }),
    db.coupons.findMany({ where, orderBy: { id: 'asc' }, skip: (page - 1) * pageSize, take: pageSize }),
  ])
  return {
    coupons: coupons.map(coupon => ({
      id: Number(coupon.id), couponCode: coupon.coupon_code, couponName: coupon.coupon_name,
      minAmount: Number(coupon.min_amount), discountPercentage: Number(coupon.discount_percentage),
      discountValue: Number(coupon.discount_value),
    })),
    pagination: { lastPage: Math.max(1, Math.ceil(count / pageSize)) },
  }
}

export async function priceKotCoupon<T extends Line>(
  db: Prisma.TransactionClient, clientId: bigint, code: string, rows: T[], exclusiveTax: boolean, customer: CouponCustomer | null = null,
) {
  const subtotal = eligibleSubtotal(rows)
  const coupon = await findKotCoupon(db, clientId, code, subtotal / 100, customer)
  const discount = cents(coupon.discountAmount)
  if (discount <= 0) throw new Error('Coupon has no discount on this bill.')
  let allocated = 0
  let running = 0
  const lines = rows.map(row => {
    running += base(row)
    const next = Math.round(discount * running / subtotal)
    const rowDiscount = cents(Number(row.discount_amount)) + next - allocated
    allocated = next
    const rate = Number(row.gst_percentage)
    const taxable = Math.max(0, cents(Number(row.amount)) - rowDiscount)
    return { ...row, discount_amount: rowDiscount / 100,
      discount_percentage: Number(row.amount) ? rowDiscount / cents(Number(row.amount)) * 100 : 0,
      gst_amount: Math.round(taxable * rate / (exclusiveTax ? 100 : 100 + rate)) / 100 }
  })
  return { ...coupon, discountAmount: discount / 100, lines }
}

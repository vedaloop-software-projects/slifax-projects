import type { Prisma, PrismaClient } from "@prisma/client";
import type { Account } from "../auth/contracts.ts";
import type { CustomerInput, CustomerStore } from "./contracts.ts";
const row = (x: any) => ({
  id: x.id,
  clientId: x.client_id,
  name: x.customer_name ?? "",
  mobile: x.mobile ?? "",
  city: x.city,
  address: x.address,
  gst: x.gst,
  discount: x.discount ?? 0,
  customerType: x.customer_type,
  creditLimit: x.credit_limit ?? 0,
  creditDays: x.credit_days ?? 0,
  outstandingAmount: x.outstanding_amount ?? 0,
  birthday: x.birthday,
  anniversary: x.anniversary,
  preferredTable: x.preferred_table,
  status: x.status,
  trash: x.trash,
  createdBy: x.created_by,
  updatedBy: x.updated_by,
  createdAt: x.created_at,
  updatedAt: x.updated_at,
});
const data = (v: CustomerInput) => ({
  customer_name: v.name,
  mobile: v.mobile,
  city: v.city,
  address: v.address,
  gst: v.gst,
  discount: v.discount,
  customer_type: v.customerType,
  credit_limit: v.creditLimit,
  credit_days: v.creditDays,
  outstanding_amount: v.outstandingAmount,
  birthday: v.birthday,
  anniversary: v.anniversary,
  preferred_table: v.preferredTable,
  status: v.status,
});
export class PrismaCustomerStore implements CustomerStore {
  private readonly p: PrismaClient;
  constructor(p: PrismaClient) {
    this.p = p;
  }
  async create(a: Account, v: CustomerInput) {
    return this.p.$transaction(async (t) => {
      if (
        await t.customers.findFirst({
          where: { client_id: a.client.id, mobile: v.mobile, trash: 0 },
        })
      )
        return "mobile_duplicate" as const;
      const n = new Date();
      const customer = await t.customers.create({
        select: { id: true },
        data: {
          client_id: a.client.id,
          ...data(v),
          trash: 0,
          created_by: Number(a.user.id),
          updated_by: Number(a.user.id),
          created_at: n,
        },
      });
      await t.audits.create({
        data: {
          client_id: a.client.id,
          user_id: a.user.id,
          type: "add",
          description: `${v.name} customer added`,
          created_at: n,
          updated_at: n,
        },
      });
      return customer;
    });
  }
  async update(a: Account, id: bigint, v: CustomerInput) {
    return this.p.$transaction(async (t) => {
      if (
        !(await t.customers.findFirst({
          where: { id, client_id: a.client.id, trash: 0 },
        }))
      )
        return "missing" as const;
      if (
        await t.customers.findFirst({
          where: {
            client_id: a.client.id,
            mobile: v.mobile,
            trash: 0,
            id: { not: id },
          },
        })
      )
        return "mobile_duplicate" as const;
      const n = new Date();
      await t.customers.update({
        where: { id },
        data: { ...data(v), updated_by: Number(a.user.id), updated_at: n },
      });
      await t.audits.create({
        data: {
          client_id: a.client.id,
          user_id: a.user.id,
          type: "update",
          description: `${v.name} customer updated`,
          created_at: n,
          updated_at: n,
        },
      });
      return "saved" as const;
    });
  }
  async get(c: bigint, id: bigint) {
    const x = await this.p.customers.findFirst({
      where: { id, client_id: c, trash: 0 },
    });
    return x ? row(x) : null;
  }
  async list(
    c: bigint,
    f: {
      search?: string;
      status?: number;
      customerType?: number;
      page: number;
      perPage: number;
    },
  ) {
    const w: Prisma.CustomersWhereInput = {
      client_id: c,
      trash: 0,
      ...(f.status === undefined ? {} : { status: f.status }),
      ...(f.customerType === undefined
        ? {}
        : { customer_type: f.customerType }),
      ...(f.search
        ? {
            OR: [
              { customer_name: { contains: f.search } },
              { mobile: { contains: f.search } },
            ],
          }
        : {}),
    };
    const [x, total] = await Promise.all([
      this.p.customers.findMany({
        where: w,
        orderBy: { id: "desc" },
        skip: (f.page - 1) * f.perPage,
        take: f.perPage,
      }),
      this.p.customers.count({ where: w }),
    ]);
    return { rows: x.map(row), total };
  }
}

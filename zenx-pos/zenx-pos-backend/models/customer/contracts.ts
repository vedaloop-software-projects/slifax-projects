import type { Account } from "../auth/contracts.ts";
export type CustomerInput = {
  name: string;
  mobile: string;
  city: string | null;
  address: string | null;
  gst: string | null;
  discount: number;
  customerType: number;
  creditLimit: number;
  creditDays: number;
  outstandingAmount: number;
  birthday: Date | null;
  anniversary: Date | null;
  preferredTable: string | null;
  status: number;
};
export type CustomerRow = CustomerInput & {
  id: bigint;
  clientId: bigint;
  trash: number;
  createdBy: number;
  updatedBy: number;
  createdAt: Date | null;
  updatedAt: Date | null;
};
export type CustomerResult = "saved" | "missing" | "mobile_duplicate";
export interface CustomerStore {
  create(
    a: Account,
    v: CustomerInput,
  ): Promise<{ id: bigint } | Exclude<CustomerResult, "saved">>;
  update(a: Account, id: bigint, v: CustomerInput): Promise<CustomerResult>;
  get(clientId: bigint, id: bigint): Promise<CustomerRow | null>;
  list(
    clientId: bigint,
    f: {
      search?: string;
      status?: number;
      customerType?: number;
      page: number;
      perPage: number;
    },
  ): Promise<{ rows: CustomerRow[]; total: number }>;
}

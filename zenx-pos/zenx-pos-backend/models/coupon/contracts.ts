import type{Account}from'../auth/contracts.ts';export type CouponEligibility =
  | { mode: 'all' }
  | { mode: 'selected'; customerIds: number[] }
  | { mode: 'segments'; customerTypes: (1 | 2)[] };

export type CouponInput={name:string;code:string;minAmount:number;discountPercentage:number;discountValue:number;fromDate:Date;toDate:Date;usageTypeId:bigint;validationMode:number;lockDays:number;status:number;eligibility?:CouponEligibility};export type CouponResult='saved'|'missing'|'usage_type_missing'|'duplicate'|'invalid_customers';export type CouponRow=CouponInput&{id:bigint;usageTypeTitle:string;createdAt:Date|null};export interface CouponStore{create(a:Account,input:CouponInput):Promise<CouponResult>;update(a:Account,id:bigint,input:CouponInput):Promise<CouponResult>;list(clientId:bigint,filter:{search?:string;status?:number;fromDate?:Date;toDate?:Date;page:number;perPage:number}):Promise<{rows:CouponRow[];total:number}>;get(clientId:bigint,id:bigint):Promise<CouponRow|null>;usageTypes():Promise<{id:bigint;title:string}[]>}

import assert from'node:assert/strict';import{once}from'node:events';import{createServer}from'node:http';import{test}from'node:test';import{hash}from'bcryptjs';import type{AuthConfig}from'../../../models/auth/config.ts';import type{Account,AuthStore,PermissionRow}from'../../../models/auth/contracts.ts';import type{CouponInput,CouponResult,CouponRow,CouponStore}from'../../../models/coupon/contracts.ts';import{createAuthRouter}from'../../auth/router.ts';import{AuthService}from'../../auth/service.ts';import{createApp}from'../../system/app.ts';import{createCouponRouter}from'../router.ts';import{CouponService}from'../service.ts';
const account:Account={user:{id:3n,clientId:7n,name:'A',mobile:'9876543210',email:'a@x.com',passwordHash:null,roleId:4,updatedAt:null},client:{id:7n,businessTypeId:1,businessName:'S',logo:null,address:'',city:'',startDate:new Date('2025-01-01'),endDate:new Date('2030-01-01')},businessType:'Retail',roleTitle:'Admin'};class A implements AuthStore{permissions:PermissionRow[]=[{featureId:1n,feature:'Coupons',featurePriority:1,subFeatureId:null,subFeature:null,subFeaturePriority:null,view:1,add:1,edit:1}];async findAccountByLogin(){return account}async findAccountByIdentity(){return account}async listPermissions(){return this.permissions}async getProfile(){return null}async recordAudit(){}async changePassword(){return new Date()}}
const value:CouponInput={name:'Festival',code:'FEST10',minAmount:100,discountPercentage:10,discountValue:0,fromDate:new Date('2026-10-01T00:00:00Z'),toDate:new Date('2026-10-31T00:00:00Z'),usageTypeId:2n,validationMode:1,lockDays:0,status:1},row:CouponRow={...value,id:5n,usageTypeTitle:'Once',createdAt:new Date('2026-10-01T10:00:00Z')};class S implements CouponStore{result:CouponResult='saved';saved?:CouponInput;async create(_a:Account,v:CouponInput){this.saved=v;return this.result}async update(_a:Account,_id:bigint,v:CouponInput){this.saved=v;return this.result}async list(){return{rows:[row],total:1}}async get(){return this.result==='missing'?null:row}async usageTypes(){return[{id:2n,title:'Once'}]}}
async function api(fn:(base:string,token:string,s:S,a:A)=>Promise<void>){const a=new A(),s=new S();account.user.passwordHash=await hash('Valid1!',4);const config:AuthConfig={jwtSecret:new TextEncoder().encode('coupon-test-secret-at-least-32-bytes'),jwtIssuer:'t',jwtAudience:'t',jwtLifetime:'1h',publicBaseUrl:''},auth=new AuthService(a,config),server=createServer(createApp(undefined,[createAuthRouter(auth),createCouponRouter(auth,new CouponService(s,a,25))]));server.listen(0,'127.0.0.1');await once(server,'listening');const address=server.address();assert.ok(address&&typeof address!=='string');try{const base=`http://127.0.0.1:${address.port}/api`,login=await fetch(`${base}/login`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({mobileEmail:'a@x.com',password:'Valid1!'})}),body=await login.json()as any;await fn(base,body.data.user.token,s,a)}finally{server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()))}}
const post=(b:string,p:string,t:string,v:unknown)=>fetch(`${b}/${p}`,{method:'POST',headers:{Authorization:`Bearer ${t}`,'Content-Type':'application/json'},body:JSON.stringify(v)}),input={couponName:'Festival',couponCode:'FEST10',minAmount:100,discountPercentage:10,discountValue:null,fromDate:'01-10-2026',toDate:'31-10-2026',couponUsageTypeId:2,validationMode:1,lockDays:null,status:1};
test('coupon create and update validate exclusive discounts, dates, parents and grants',()=>api(async(b,t,s,a)=>{assert.equal((await post(b,'addCoupon',t,input)).status,200);assert.equal(s.saved?.lockDays,0);assert.equal((await post(b,'addCoupon',t,{...input,discountValue:5})).status,422);assert.equal((await post(b,'addCoupon',t,{...input,toDate:'30-09-2026'})).status,422);s.result='usage_type_missing';assert.equal((await post(b,'updateCoupon',t,{id:5,...input})).status,422);a.permissions[0]!.add=0;assert.equal((await post(b,'addCoupon',t,input)).status,403)}));
test('coupon list, detail and usage types preserve bounded tenant contracts',()=>api(async(b,t,s)=>{let response=await post(b,'getCoupons',t,{page:null,status:null,searchStr:null,fromDate:null,toDate:null}),body=await response.json()as any;assert.equal(body.data.pagination.perPage,25);assert.equal(body.data.coupons[0].fromDate,'01-10-2026');response=await post(b,'getCouponById',t,{id:5});assert.equal((await response.json()as any).data.couponUsageTypeId,2);response=await fetch(`${b}/getCouponUsageTypes`,{headers:{Authorization:`Bearer ${t}`}});assert.equal((await response.json()as any).data[0].couponUsageType,'Once');s.result='missing';assert.equal((await post(b,'getCouponById',t,{id:5})).status,404)}));

test('coupon add and edit accept customer eligibility and default existing coupons to all customers', () => api(async (b, t, s) => {
  const selected = { mode: 'selected', customerIds: [30, 32] };
  assert.equal((await post(b, 'addCoupon', t, { ...input, eligibility: selected })).status, 200);
  assert.deepEqual(s.saved?.eligibility, selected);

  const segments = { mode: 'segments', customerTypes: [1, 2] };
  assert.equal((await post(b, 'updateCoupon', t, { ...input, id: 5, eligibility: segments })).status, 200);
  assert.deepEqual(s.saved?.eligibility, segments);

  for (const eligibility of [
    { mode: 'selected', customerIds: [] },
    { mode: 'segments', customerTypes: [] },
    { mode: 'segments', customerTypes: [3] },
    { mode: 'all', customerIds: [30] },
  ]) {
    assert.equal((await post(b, 'addCoupon', t, { ...input, eligibility })).status, 422);
  }
  s.result = 'invalid_customers';
  assert.equal((await post(b, 'addCoupon', t, { ...input, eligibility: selected })).status, 422);
  s.result = 'saved';
  const response = await post(b, 'getCouponById', t, { id: 5 });
  assert.deepEqual((await response.json() as any).data.eligibility, { mode: 'all' });
  assert.equal((await post(b, 'updateCoupon', t, { ...input, id: 5, eligibility: { mode: 'all' } })).status, 200);
  assert.deepEqual(s.saved?.eligibility, { mode: 'all' });
}));

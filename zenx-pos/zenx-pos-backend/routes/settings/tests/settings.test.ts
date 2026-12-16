import { createDiningSettingsRouter } from "../dining-router.ts";
import { defaultDiningPolicy, type DiningPolicy } from "../../../models/kot/dining-policy.ts";
import assert from'node:assert/strict';import{once}from'node:events';import{createServer}from'node:http';import{test}from'node:test';import{hash}from'bcryptjs';import type{AuthConfig}from'../../../models/auth/config.ts';import type{Account,AuthStore,PermissionRow}from'../../../models/auth/contracts.ts';import type{BillingInput,HardwareInput,KotFormat,KotInput,SettingsResult,SettingsStore}from'../../../models/settings/contracts.ts';import{createAuthRouter}from'../../auth/router.ts';import{AuthService}from'../../auth/service.ts';import{createApp}from'../../system/app.ts';import{createSettingsRouter}from'../router.ts';import{SettingsService}from'../service.ts';
const account:Account={user:{id:3n,clientId:7n,name:'A',mobile:'9876543210',email:'a@x.com',passwordHash:null,roleId:4,updatedAt:null},client:{id:7n,businessTypeId:1,businessName:'S',logo:null,address:'',city:'',startDate:new Date('2025-01-01'),endDate:new Date('2030-01-01')},businessType:'Retail',roleTitle:'Admin'};class A implements AuthStore{permissions:PermissionRow[]=[['Hardware Settings','hardware'],['Billing Settings','billing'],['KOT Settings','kot']].map((x,i)=>({featureId:BigInt(i+1),feature:x[0]!,featurePriority:i+1,subFeatureId:null,subFeature:null,subFeaturePriority:null,view:1,add:1,edit:1}));async findAccountByLogin(){return account}async findAccountByIdentity(){return account}async listPermissions(){return this.permissions}async getProfile(){return null}async recordAudit(){}async changePassword(){return new Date()}}
const hardware:HardwareInput={printerPath:null,networkPath:null,kotPrinterPath:null,barcodePath:null,barcodePrinterName:null,barcodePort:null,weighingMachineBrand:null,weighingMachinePort:null,cashDrawer:0},billing={billPrefix:'INV',billCaption:null,paymentModeId:2,paymentModeName:'Cash',billFormatNumber:null,refundDays:null,discountOnDiscountedItems:0,companyLogoOnBills:0,confirmationToPrintBill:0,askSalesmanCode:0,happyHours:0,askQtyWhileAddingItems:0,printTokenCategoryWise:0,enableSplitSummary:0,resetBillNoAfterDayClose:0,qrCodeInBill:0,exclusiveGstBilling:1,allowNegativeInventory:1,descriptions:[{id:8n,description:'Thanks'}]},kot={kotPrefix:'K',enableKot:1,enableKds:0,printKotCategoryWise:0,enableTakeAway:1,descriptions:[{id:9n,description:'No onion'}]};class S implements SettingsStore{result:SettingsResult='saved';hardware=hardware;billing=billing;kot=kot;savedHardware?:HardwareInput;savedBilling?:BillingInput;savedKot?:KotInput;deleted?:bigint;async getHardware(){return this.hardware}async saveHardware(_a:Account,v:HardwareInput){this.savedHardware=v}async getBilling(){return this.billing}async saveBilling(_a:Account,v:BillingInput){this.savedBilling=v;return this.result}async deleteBillingDescription(_a:Account,id:bigint){this.deleted=id;return this.result}kotFormatNumber?: KotFormat;async getKot(){return {...this.kot,kotFormatNumber:this.kotFormatNumber}}async saveKotFormat(_a:Account,format:KotFormat){this.kotFormatNumber=format}async saveKot(_a:Account,v:KotInput){this.savedKot=v;return this.result}async deleteKotDescription(_a:Account,id:bigint){this.deleted=id;return this.result}}
async function api(fn:(base:string,token:string,s:S,a:A)=>Promise<void>){const a=new A(),s=new S();
const diningPolicies = new Map<bigint, DiningPolicy>();
const diningDb = {
  $transaction: (run: (db: unknown) => Promise<unknown>) => run(diningDb),
  $queryRaw: async () => [{ id: account.client.id }],
  reservationDiningSettings: {
    findUnique: async ({ where }: { where: { client_id: bigint } }) => {
      const policy = diningPolicies.get(where.client_id);
      return policy && { policy };
    },
    upsert: async ({ where, update }: { where: { client_id: bigint }; update: { policy: DiningPolicy } }) => {
      assert.equal(where.client_id, account.client.id);
      diningPolicies.set(where.client_id, update.policy);
    },
  },
};
account.user.passwordHash=await hash('Valid1!',4);const config:AuthConfig={jwtSecret:new TextEncoder().encode('settings-test-secret-at-least-32-bytes'),jwtIssuer:'t',jwtAudience:'t',jwtLifetime:'1h',publicBaseUrl:''},auth=new AuthService(a,config),server=createServer(createApp(undefined,[createAuthRouter(auth),createSettingsRouter(auth,new SettingsService(s,a)),createDiningSettingsRouter(auth,a,diningDb as never)]));server.listen(0,'127.0.0.1');await once(server,'listening');const address=server.address();assert.ok(address&&typeof address!=='string');try{const base=`http://127.0.0.1:${address.port}/api`,login=await fetch(`${base}/login`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({mobileEmail:'a@x.com',password:'Valid1!'})}),body=await login.json()as any;await fn(base,body.data.user.token,s,a)}finally{server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()))}}
const get=(b:string,p:string,t:string)=>fetch(`${b}/${p}`,{headers:{Authorization:`Bearer ${t}`}}),post=(b:string,p:string,t:string,v:unknown)=>fetch(`${b}/${p}`,{method:'POST',headers:{Authorization:`Bearer ${t}`,'Content-Type':'application/json'},body:JSON.stringify(v)});
test('hardware settings preserve defaults and require server edit grants',()=>api(async(b,t,s,a)=>{let response=await get(b,'getHardwareSettings',t);assert.equal(response.status,200);assert.equal((await response.json()as any).data.cashDrawer,0);response=await post(b,'addHardwareSettings',t,{printerPath:'USB1',cashDrawer:1});assert.equal(response.status,200);assert.equal(s.savedHardware?.networkPath,null);a.permissions[0]!.edit=0;assert.equal((await post(b,'addHardwareSettings',t,{})).status,403)}));
test('billing settings serialize IDs, validate payment mode results and tenant-safe deletes',()=>api(async(b,t,s)=>{const response=await get(b,'getBillingSettings',t),body=await response.json()as any;assert.equal(body.data.descriptions[0].id,8);assert.equal(body.data.exclusiveGstBilling,1);assert.equal(body.data.allowNegativeInventory,1);assert.equal((await post(b,'addBillingSettings',t,{billPrefix:'A',paymentModeId:2,descriptions:[{id:null,description:'Hi'}]})).status,200);assert.equal(s.savedBilling?.exclusiveGstBilling,0);assert.equal(s.savedBilling?.allowNegativeInventory,undefined);assert.equal((await post(b,'addBillingSettings',t,{paymentModeId:2,allowNegativeInventory:'1'})).status,200);assert.equal(s.savedBilling?.allowNegativeInventory,1);s.result='payment_mode_missing';assert.equal((await post(b,'addBillingSettings',t,{paymentModeId:99})).status,422);s.result='description_missing';assert.equal((await post(b,'deleteBillingDescription',t,{id:900})).status,404)}));
test('KOT settings support transactional descriptions and legacy extra fields',()=>api(async(b,t,s)=>{let response=await get(b,'getKotSettings',t);assert.equal((await response.json()as any).data.descriptions[0].id,9);response=await post(b,'addKotSettings',t,{kotPrefix:'K2',enableKot:1,descriptions:[{id:9,description:'Updated'}]});assert.equal(response.status,200);assert.equal(s.savedKot?.descriptions[0]?.id,9n);assert.equal((await post(b,'deleteKotDescription',t,{id:9,extra:true})).status,200)}));
test('KOT format is saved independently and is available to KOT viewers', () => api(async (base, token, store, auth) => {
  store.hardware = { ...store.hardware, kotPrinterPath: '1234:5678' };
  const read = async () => (await (await get(base, 'getKotPrintSettings', token)).json()).data;
  assert.deepEqual(await read(), { kotFormatNumber: 'KOT002', kotPrinterRouting: 'separate', kotPrinterPath: '1234:5678' });
  assert.equal((await post(base, 'addHardwareSettings', token, { kotPrinterRouting: 'shared' })).status, 422);
  assert.equal((await post(base, 'addHardwareSettings', token, { kotPrinterRouting: 'separate' })).status, 422);
  assert.equal((await post(base, 'addHardwareSettings', token, { kotPrinterRouting: 'category' })).status, 200);
  assert.equal((await post(base, 'addHardwareSettings', token, { kotPrinterRouting: 'shared', printerPath: 'USB1', billItemGrouping: 'category' })).status, 200);
  assert.equal(store.savedHardware?.billItemGrouping, 'category');
  store.hardware = store.savedHardware!;
  assert.deepEqual(await read(), { kotFormatNumber: 'KOT002', kotPrinterRouting: 'shared', kotPrinterPath: 'USB1' });
  assert.equal((await post(base, 'updateKotFormat', token, { kotFormatNumber: 'BF012' })).status, 422);
  assert.equal((await post(base, 'updateKotFormat', token, { kotFormatNumber: 'KOT001' })).status, 200);
  assert.equal((await read()).kotFormatNumber, 'KOT001');
  assert.equal(store.savedKot, undefined);
  auth.permissions = auth.permissions.filter(permission => permission.feature === 'KOT Settings');
  auth.permissions[0]!.edit = 0;
  assert.equal((await read()).kotFormatNumber, 'KOT001');
  assert.equal((await post(base, 'updateKotFormat', token, { kotFormatNumber: 'KOT002' })).status, 403);
}));
test('broad Settings grant authorizes every settings section',()=>api(async(b,t,_s,a)=>{a.permissions=[{featureId:9n,feature:'Settings',featurePriority:1,subFeatureId:null,subFeature:null,subFeaturePriority:null,view:1,add:1,edit:1}];assert.equal((await get(b,'getHardwareSettings',t)).status,200);assert.equal((await get(b,'getBillingSettings',t)).status,200);assert.equal((await get(b,'getKotSettings',t)).status,200)}));

test("Business Settings reads defaults and validates tenant-scoped dining changes", () => api(async (base, token, _store, auth) => {
  assert.equal((await get(base, "getReservationDiningSettings", token)).status, 403);
  auth.permissions = [{ ...auth.permissions[0]!, feature: "Settings", subFeature: "Business Settings" }];
  const settings = await (await get(base, "getReservationDiningSettings", token)).json();
  assert.deepEqual(settings.data, defaultDiningPolicy);
  assert.equal((await post(base, "saveReservationDiningSettings", token, { ...defaultDiningPolicy, cleaningMinutes: -10 })).status, 422);
  const saved = { ...defaultDiningPolicy, enabled: false, diningMinutes: 105, autoReleaseNoShow: true };
  assert.equal((await post(base, "saveReservationDiningSettings", token, saved)).status, 200);
  assert.deepEqual((await (await get(base, "getReservationDiningSettings", token)).json()).data, saved);
  auth.permissions[0]!.edit = 0;
  assert.equal((await post(base, "saveReservationDiningSettings", token, defaultDiningPolicy)).status, 403);
}));

test('printing preferences validate independent copies and keep KDS and hardware separate', () => api(async (base, token, store) => {
  const printing = { kitchen:false, customerOrder:true, waiter:true, direct:'kot', copies:2, token:true };
  const save = (enableKot:number, patch = {}) => post(base, 'addKotSettings', token,
    { printingOnly:true, enableKot, printing:{...printing,...patch} });
  assert.equal((await save(0)).status,422);
  assert.equal((await save(1,{copies:0})).status,422);
  assert.equal((await save(1,{copies:11})).status,422);
  assert.equal((await save(1,{printerPath:'USB'})).status,422);
  assert.equal((await save(1)).status,200);
  assert.deepEqual(store.savedKot?.printing,printing);
  assert.equal(store.savedKot?.printingOnly,true);
  assert.equal(store.savedHardware,undefined);
  assert.equal((await save(0,{direct:'kitchen'})).status,200);
}));

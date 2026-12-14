import type { Account } from '../auth/contracts.ts'

export const advancedKotOperations = ['addMoreItems','updateKotItemPreparing','updateKotItemReady','updateKotItemServed','cancelKotItem','addToTemp','getKotTempBillItems','getKotCustomerDiscount','applyCoupon','getKotComplimentary','getKotBillBusters','applyBillDiscount','applyKotItemDiscount','saveTableBill','addDirectBillItem','saveTakeawayBill','KotClearTempBill','KotSuspendBill','getKotSuspendedBills','KotResumeSuspendedBill','getKotDayCloseReport','kotDayClose','kotOveringBill','getKotPrint'] as const
export type AdvancedKotOperation = typeof advancedKotOperations[number]
export interface KotAdvancedStore { execute(operation: AdvancedKotOperation, account: Account, payload: Record<string, unknown>): Promise<unknown> }

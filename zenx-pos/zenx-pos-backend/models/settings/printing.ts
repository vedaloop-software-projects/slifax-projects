import { z } from 'zod';

export const printingSchema = z.object({
  kitchen: z.boolean(),
  customerOrder: z.boolean(),
  waiter: z.boolean(),
  direct: z.enum(['bill', 'kitchen', 'kot']),
  token: z.boolean(),
  copies: z.number().int().min(1).max(10),
}).strict();

export type Printing = z.infer<typeof printingSchema>;

// NULL identifies legacy businesses with manual printing and no order gate.
export function readPrinting(raw?: string | null): Printing | null {
  if (!raw) return null;
  return printingSchema.parse(JSON.parse(raw));
}

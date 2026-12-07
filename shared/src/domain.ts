import { z } from "zod";

export const Tier = z.enum(["basic", "pro", "enterprise"]);
export type Tier = z.infer<typeof Tier>;

export const ContractStatus = z.enum(["active", "expired", "past_due"]);
export type ContractStatus = z.infer<typeof ContractStatus>;

/** Which interface a turn came from. Both share one session and one agent. */
export const Mode = z.enum(["text", "voice"]);
export type Mode = z.infer<typeof Mode>;

export const OrderId = z.string().regex(/^ORD-\d{4}$/, "Order ids look like ORD-1234");

export const OrderSummary = z.object({
  id: OrderId,
  description: z.string(),
  amountCents: z.number().int().positive(),
  purchasedAt: z.string(), // ISO 8601
});
export type OrderSummary = z.infer<typeof OrderSummary>;

export const VerifiedCustomer = z.object({
  customerId: z.string(),
  name: z.string(),
  tier: Tier,
  contractStatus: ContractStatus,
  orders: z.array(OrderSummary),
});
export type VerifiedCustomer = z.infer<typeof VerifiedCustomer>;

import type {
  ContractStatus,
  Tier,
  VerifyCustomerInput,
  VerifyCustomerOutput,
} from "@looop/shared";
import type { ToolDefinition } from "./types";

interface CustomerOrderRow {
  id: string;
  name: string;
  tier: Tier;
  contract_status: ContractStatus;
  order_id: string;
  description: string;
  amount_cents: number;
  purchased_at: Date;
}

export const verifyCustomer: ToolDefinition<VerifyCustomerInput, VerifyCustomerOutput> = {
  name: "verify_customer",
  description:
    "Verify who the customer is. Call this before any account-specific answer or action, such as a refund or a question about their orders or plan. " +
    "Input: the customer's account email and one order number (like ORD-1234) that belongs to them; ask for both if either is missing. " +
    "On success it returns their name, plan tier (basic, pro or enterprise), contract status (active, expired or past_due) and their orders with amounts and purchase dates. " +
    "If it returns { verified: false, reason: 'no_match' }, the email and order number do not match an account. The reply is deliberately identical whether the email or the order was wrong, so never say which one it was: ask the customer to check both and try again. " +
    "This confirms identity only. An expired or past-due contract still verifies; issue_refund applies the eligibility rules.",

  async run({ email, orderId }, ctx) {
    // The customer must match the email AND own the order. Joining their orders returns the full list in the same query.
    const { rows } = await ctx.db.query<CustomerOrderRow>(
      `SELECT c.id, c.name, c.tier, c.contract_status,
              o.id AS order_id, o.description, o.amount_cents, o.purchased_at
         FROM customers c
         JOIN orders o ON o.customer_id = c.id
        WHERE lower(c.email) = lower($1)
          AND EXISTS (SELECT 1 FROM orders mine WHERE mine.customer_id = c.id AND mine.id = $2)
        ORDER BY o.id`,
      [email, orderId],
    );
    const first = rows[0];
    if (!first) return { verified: false, reason: "no_match" };

    return {
      verified: true,
      customerId: first.id,
      name: first.name,
      tier: first.tier,
      contractStatus: first.contract_status,
      orders: rows.map((r) => ({
        id: r.order_id,
        description: r.description,
        amountCents: r.amount_cents,
        purchasedAt: r.purchased_at.toISOString(),
      })),
    };
  },
};

import { randomBytes } from "node:crypto";
import type {
  ContractStatus,
  IssueRefundInput,
  IssueRefundOutput,
  RefundDenialReason,
  Tier,
} from "@looop/shared";
import { TIER_RULES } from "../data/tier-rules";
import type { Db } from "../db/pool";
import type { ToolDefinition } from "./types";

const DAY_MS = 86_400_000;
const UNIQUE_VIOLATION = "23505";

const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const deny = (reason: RefundDenialReason, detail: string): IssueRefundOutput => ({ status: "denied", reason, detail });

interface OrderRow {
  customer_id: string;
  amount_cents: number;
  purchased_at: Date;
  tier: Tier;
  contract_status: ContractStatus;
}

/** The refund already on this order: a replay if this same call made it, a duplicate if anyone else did. */
async function existingRefund(db: Db, orderId: string, key: string): Promise<IssueRefundOutput | null> {
  const { rows } = await db.query<{ id: string; amount_cents: number; idempotency_key: string }>(
    "SELECT id, amount_cents, idempotency_key FROM refunds WHERE order_id = $1",
    [orderId],
  );
  const refund = rows[0];
  if (!refund) return null;
  return refund.idempotency_key === key
    ? { status: "issued", refundId: refund.id, orderId, amountCents: refund.amount_cents }
    : deny("already_refunded", `Order ${orderId} has already been refunded.`);
}

/**
 * Inserts the refund in its own transaction. Returns false when the unique index rejects it (a refund for this order already exists).
 *
 * runTool aborts a timed-out attempt but cannot stop its work: it may still be queued for a pool connection, which is the usual
 * cause of a timeout. So the signal is checked right before the commit, and an abandoned attempt rolls back instead of paying late.
 * shortcut: an abort landing inside the commit's own round trip still commits; a same-session retry then replays that refund, so no double payment.
 */
async function insertRefund(
  db: Db,
  signal: AbortSignal,
  row: [id: string, orderId: string, customerId: string, cents: number, reason: string, key: string],
) {
  const tx = await db.connect();
  try {
    await tx.query("BEGIN");
    await tx.query(
      `INSERT INTO refunds (id, order_id, customer_id, amount_cents, reason, idempotency_key)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      row,
    );
    signal.throwIfAborted();
    await tx.query("COMMIT");
    return true;
  } catch (err) {
    await tx.query("ROLLBACK").catch(() => undefined);
    if ((err as { code?: string }).code === UNIQUE_VIOLATION) return false;
    throw err;
  } finally {
    // Released before the caller looks up the winning refund: holding a connection while asking the pool
    // for a second one deadlocks the pool as soon as every connection is held by a losing insert.
    tx.release();
  }
}

export const issueRefund: ToolDefinition<IssueRefundInput, IssueRefundOutput> = {
  name: "issue_refund",
  description:
    "Issue a refund for one order. Call it only after verify_customer succeeded and search_policies confirmed what the policy allows. " +
    "`amountCents` is in US cents (12000 = $120.00) and cannot exceed the order total or the plan's refund cap. " +
    "The rules are enforced by the system, not by you: verified identity, the order belongs to the customer, an active contract, the plan's refund window, the amount limit, and one refund per order. " +
    "It returns { status: 'issued', refundId, orderId, amountCents } or { status: 'denied', reason, detail }. " +
    "Explain a denial plainly from `detail`. Never promise exceptions or offer credits instead. Do not repeat a denied request unless its cause has changed: the customer is now verified, or agreed to the maximum amount that `detail` names for over_cap. " +
    "For session_escalated, tell the customer a human is already handling their case.",

  async run({ orderId, amountCents, reason }, ctx) {
    const customer = ctx.session.customer;
    if (ctx.session.escalatedTicketId) {
      return deny("session_escalated", "This conversation has been handed to a human, so refunds can't be issued here.");
    }
    if (!customer) {
      return deny("not_verified", "The customer has not been verified. Call verify_customer with their email and an order number first.");
    }

    // Tier and contract come from the database, not the session snapshot, which can be stale.
    const { rows } = await ctx.db.query<OrderRow>(
      `SELECT o.customer_id, o.amount_cents, o.purchased_at, c.tier, c.contract_status
         FROM orders o JOIN customers c ON c.id = o.customer_id
        WHERE o.id = $1`,
      [orderId],
    );
    const order = rows[0];
    if (!order) return deny("order_not_found", `No order ${orderId} was found.`);
    if (order.customer_id !== customer.customerId) {
      return deny("not_owner", `Order ${orderId} is not on the verified customer's account.`);
    }
    if (order.contract_status !== "active") {
      const status = order.contract_status === "past_due" ? "past due" : order.contract_status;
      return deny("contract_inactive", `The account's contract is ${status}; refunds are only available on active contracts.`);
    }

    const rule = TIER_RULES[order.tier];
    const ageDays = (Date.now() - order.purchased_at.getTime()) / DAY_MS;
    if (ageDays > rule.refundWindowDays) {
      return deny(
        "outside_window",
        `Order ${orderId} was placed more than ${rule.refundWindowDays} days ago; the ${order.tier} plan's refund window is ${rule.refundWindowDays} days.`,
      );
    }

    const maxCents = Math.min(order.amount_cents, rule.refundCapCents);
    if (amountCents > maxCents) {
      return deny(
        "over_cap",
        `The most that can be refunded on ${orderId} is ${usd(maxCents)} (order total ${usd(order.amount_cents)}, ${order.tier} plan cap ${usd(rule.refundCapCents)}); ${usd(amountCents)} was requested.`,
      );
    }

    // Set here, never by the model: a retry or replay in this session finds its own refund instead of paying twice.
    const key = `${ctx.sessionId}:${orderId}`;
    const prior = await existingRefund(ctx.db, orderId, key);
    if (prior) return prior;

    const refundId = `R-${randomBytes(4).toString("hex").toUpperCase()}`;
    if (await insertRefund(ctx.db, ctx.signal, [refundId, orderId, order.customer_id, amountCents, reason, key])) {
      return { status: "issued", refundId, orderId, amountCents };
    }
    // The pre-check above is a courtesy; the unique index on refunds(order_id) is the real guard. Losing the
    // race to a concurrent insert is a normal outcome, reported as a replay or a duplicate rather than an error.
    const winner = await existingRefund(ctx.db, orderId, key);
    if (winner) return winner;
    throw new Error(`The refund insert for ${orderId} conflicted, but no refund was found`);
  },
};

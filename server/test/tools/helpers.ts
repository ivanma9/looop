import { randomUUID } from "node:crypto";
import {
  ChaosConfig,
  type SearchPoliciesOutput,
  type ToolFault,
  type ToolName,
  type VerifiedCustomer,
} from "@looop/shared";
import { vi } from "vitest";
import { DEMO_CUSTOMERS, purchasedAt } from "../../src/data/customers";
import { getDb } from "../../src/db/pool";
import type { Retriever } from "../../src/rag/types";
import type { ToolContext } from "../../src/tools/types";

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;

/** What the orchestrator stores in the session once `verify_customer` succeeds. */
export function verifiedAs(customerId: string): VerifiedCustomer {
  const c = DEMO_CUSTOMERS.find((x) => x.id === customerId);
  if (!c) throw new Error(`unknown demo customer ${customerId}`);
  const now = new Date();
  return {
    customerId: c.id,
    name: c.name,
    tier: c.tier,
    contractStatus: c.contractStatus,
    orders: c.orders.map((o) => ({
      id: o.id,
      description: o.description,
      amountCents: o.amountCents,
      purchasedAt: purchasedAt(now, o.daysAgo).toISOString(),
    })),
  };
}

export const POLICY_RESULT: SearchPoliciesOutput = {
  results: [
    {
      chunkId: "refund-policy#refunds-pro-0",
      docId: "refund-policy",
      docTitle: "Refund Policy",
      section: "Refunds › Pro",
      text: "Pro customers can request a refund within 30 days of purchase.",
      score: 0.82,
    },
  ],
  topScore: 0.82,
  threshold: 0.45,
  confident: true,
};

export function fakeRetriever(output: SearchPoliciesOutput = POLICY_RESULT) {
  return { search: vi.fn<Retriever["search"]>(async () => output) };
}

export interface CtxOptions {
  /** Demo customer id the session is verified as. Omit for an unverified session. */
  as?: string;
  sessionId?: string;
  escalatedTicketId?: string;
  faults?: Partial<Record<ToolName, ToolFault>>;
  retriever?: Retriever;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export function makeCtx(o: CtxOptions = {}): ToolContext {
  return {
    db: getDb(),
    sessionId: o.sessionId ?? `sess-${randomUUID()}`,
    session: {
      customer: o.as ? verifiedAs(o.as) : null,
      escalatedTicketId: o.escalatedTicketId ?? null,
      chaos: ChaosConfig.parse({ tools: o.faults ?? {} }),
    },
    retriever: o.retriever ?? fakeRetriever(),
    signal: o.signal ?? new AbortController().signal,
    timeoutMs: o.timeoutMs,
  };
}

export async function refundRows(orderId?: string) {
  const { rows } = await getDb().query(
    `SELECT id, order_id, customer_id, amount_cents, reason, idempotency_key
       FROM refunds WHERE $1::text IS NULL OR order_id = $1 ORDER BY created_at, id`,
    [orderId ?? null],
  );
  return rows;
}

export async function ticketRows() {
  const { rows } = await getDb().query(
    "SELECT id, session_id, customer_id, reason, summary, priority FROM tickets ORDER BY created_at, id",
  );
  return rows;
}

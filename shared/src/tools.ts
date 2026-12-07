import { z } from "zod";
import { ContractStatus, OrderId, OrderSummary, Tier } from "./domain";

export const ToolName = z.enum([
  "verify_customer",
  "search_policies",
  "issue_refund",
  "create_escalation_ticket",
]);
export type ToolName = z.infer<typeof ToolName>;

// --- verify_customer ---------------------------------------------------------

export const VerifyCustomerInput = z.strictObject({
  email: z.email().max(254),
  orderId: OrderId,
});
export type VerifyCustomerInput = z.infer<typeof VerifyCustomerInput>;

export const VerifyCustomerOutput = z.discriminatedUnion("verified", [
  z.object({
    verified: z.literal(true),
    customerId: z.string(),
    name: z.string(),
    tier: Tier,
    contractStatus: ContractStatus,
    orders: z.array(OrderSummary),
  }),
  // One reason for unknown email and wrong order alike: no account enumeration.
  z.object({ verified: z.literal(false), reason: z.literal("no_match") }),
]);
export type VerifyCustomerOutput = z.infer<typeof VerifyCustomerOutput>;

// --- search_policies ---------------------------------------------------------

export const SearchPoliciesInput = z.strictObject({
  query: z.string().trim().min(1).max(500),
});
export type SearchPoliciesInput = z.infer<typeof SearchPoliciesInput>;

export const PolicyHit = z.object({
  chunkId: z.string(),
  docId: z.string(),
  docTitle: z.string(),
  section: z.string(),
  text: z.string(),
  score: z.number(), // cosine similarity, higher is closer
});
export type PolicyHit = z.infer<typeof PolicyHit>;

export const SearchPoliciesOutput = z.object({
  results: z.array(PolicyHit),
  topScore: z.number(),
  threshold: z.number(),
  confident: z.boolean(), // topScore >= threshold
});
export type SearchPoliciesOutput = z.infer<typeof SearchPoliciesOutput>;

// --- issue_refund ------------------------------------------------------------

export const IssueRefundInput = z.strictObject({
  orderId: OrderId,
  amountCents: z.number().int().positive().max(10_000_000),
  reason: z.string().trim().min(1).max(500),
});
export type IssueRefundInput = z.infer<typeof IssueRefundInput>;

export const RefundDenialReason = z.enum([
  "session_escalated",
  "not_verified",
  "order_not_found",
  "not_owner",
  "contract_inactive",
  "outside_window",
  "over_cap",
  "already_refunded",
]);
export type RefundDenialReason = z.infer<typeof RefundDenialReason>;

export const IssueRefundOutput = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("issued"),
    refundId: z.string(),
    orderId: OrderId,
    amountCents: z.number().int().positive(),
  }),
  z.object({ status: z.literal("denied"), reason: RefundDenialReason, detail: z.string() }),
]);
export type IssueRefundOutput = z.infer<typeof IssueRefundOutput>;

// --- create_escalation_ticket ------------------------------------------------

export const CreateTicketInput = z.strictObject({
  reason: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(2000),
  priority: z.enum(["low", "normal", "high"]),
});
export type CreateTicketInput = z.infer<typeof CreateTicketInput>;

export const CreateTicketOutput = z.object({
  ticketId: z.string(),
  status: z.literal("open"),
});
export type CreateTicketOutput = z.infer<typeof CreateTicketOutput>;

// --- registry ----------------------------------------------------------------

export const TOOL_SCHEMAS = {
  verify_customer: { input: VerifyCustomerInput, output: VerifyCustomerOutput },
  search_policies: { input: SearchPoliciesInput, output: SearchPoliciesOutput },
  issue_refund: { input: IssueRefundInput, output: IssueRefundOutput },
  create_escalation_ticket: { input: CreateTicketInput, output: CreateTicketOutput },
} as const satisfies Record<ToolName, { input: z.ZodType; output: z.ZodType }>;

/** Human-readable step labels shown in the UI while a tool runs / after it finishes. */
export const TOOL_LABELS: Record<ToolName, { running: string; done: string; failed: string }> = {
  verify_customer: {
    running: "Verifying account tier…",
    done: "Account verified",
    failed: "Couldn't verify the account",
  },
  search_policies: {
    running: "Searching knowledge base…",
    done: "Knowledge base searched",
    failed: "Knowledge base unavailable",
  },
  issue_refund: {
    running: "Processing refund…",
    done: "Refund processed",
    failed: "Refund service unavailable",
  },
  create_escalation_ticket: {
    running: "Creating escalation ticket…",
    done: "Escalated to a human",
    failed: "Couldn't create the ticket",
  },
};

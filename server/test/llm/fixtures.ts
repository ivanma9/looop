import type Anthropic from "@anthropic-ai/sdk";
import type {
  IssueRefundOutput,
  PolicyHit,
  SearchPoliciesOutput,
  ToolName,
  VerifiedCustomer,
  VerifyCustomerOutput,
} from "@looop/shared";
import type { ModelClient, ModelRequest } from "../../src/llm/types";

export type Msg = Anthropic.Beta.BetaMessageParam;
type Verified = Extract<VerifyCustomerOutput, { verified: true }>;

const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.UTC(2026, 11, 7) - n * DAY).toISOString();

export const AVA: Verified = {
  verified: true,
  customerId: "C-1001",
  name: "Ava Chen",
  tier: "pro",
  contractStatus: "active",
  orders: [
    { id: "ORD-5001", description: "Pro plan, monthly", amountCents: 12000, purchasedAt: daysAgo(10) },
    { id: "ORD-5002", description: "Extra seats", amountCents: 48000, purchasedAt: daysAgo(5) },
  ],
};

export const EMMA: Verified = {
  verified: true,
  customerId: "C-1005",
  name: "Emma Rossi",
  tier: "basic",
  contractStatus: "past_due",
  orders: [{ id: "ORD-5007", description: "Basic plan, monthly", amountCents: 1900, purchasedAt: daysAgo(2) }],
};

/** The `customer` shape inside `sessionNote`. */
export function noteCustomer(v: Verified): VerifiedCustomer {
  const { verified: _verified, ...customer } = v;
  return customer;
}

export const REFUND_HIT: PolicyHit = {
  chunkId: "refund-policy#refunds-0",
  docId: "refund-policy",
  docTitle: "Refund Policy",
  section: "Refunds",
  text:
    "Refund Policy › Refunds\n\n" +
    "Customers can request a refund within the refund window for their plan. " +
    "Refund windows are 14 days for Basic, 30 days for Pro and 60 days for Enterprise. " +
    "Refunds are capped at $50 for Basic, $200 for Pro and $1,000 for Enterprise.",
  score: 0.72,
};

export const SLA_HIT: PolicyHit = {
  chunkId: "support-slas#first-response-0",
  docId: "support-slas",
  docTitle: "Support SLAs",
  section: "First response",
  text:
    "Support SLAs › First response\n\n" +
    "<!-- tiers: all -->\n" +
    "| Plan | First response |\n" +
    "|---|---|\n" +
    "| Basic | 72 hours |\n" +
    "| Pro | 24 hours |\n" +
    "| Enterprise | 4 hours |\n\n" +
    "Enterprise customers also get a dedicated support line.",
  score: 0.65,
};

export const CANCEL_HIT: PolicyHit = {
  chunkId: "cancellation#how-0",
  docId: "cancellation",
  docTitle: "Cancellation",
  section: "How to cancel",
  text:
    "Cancellation › How to cancel\n\n" +
    "### Steps\n\n" +
    "- Open **Settings** and choose [Billing](https://example.com/billing).\n" +
    "- Select `Cancel plan` and confirm.\n" +
    "1. Your plan stays active until the end of the billing period.\n",
  score: 0.6,
};

export function searchOutput(hits: PolicyHit[], confident = true): SearchPoliciesOutput {
  return { results: hits, topScore: hits[0]?.score ?? 0, threshold: 0.35, confident };
}

export const ISSUED: Extract<IssueRefundOutput, { status: "issued" }> = {
  status: "issued",
  refundId: "R-7K2M9Q",
  orderId: "ORD-5001",
  amountCents: 12000,
};

export const TOOLS: Anthropic.Beta.BetaTool[] = (
  ["verify_customer", "search_policies", "issue_refund", "create_escalation_ticket"] as ToolName[]
).map((name) => ({ name, description: `${name} tool`, input_schema: { type: "object", properties: {} } }));

let toolSeq = 0;

/** One assistant tool call plus the user message carrying its result, as the orchestrator persists them. */
export function step(
  name: ToolName,
  input: unknown,
  output: unknown,
  opts: { isError?: boolean } = {},
): Msg[] {
  const id = `toolu_fixture_${++toolSeq}`;
  return [
    {
      role: "assistant",
      content: [
        { type: "text", text: "Let me check that for you." },
        { type: "tool_use", id, name, input },
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: id,
          content: typeof output === "string" ? output : JSON.stringify(output),
          is_error: opts.isError,
        },
      ],
    },
  ];
}

export const conversation = (userText: string, ...steps: Msg[][]): Msg[] => [
  { role: "user", content: userText },
  ...steps.flat(),
];

export interface Note {
  customer?: VerifiedCustomer | null;
  escalated?: boolean;
}

export function request(messages: Msg[], note: Note = {}, overrides: Partial<ModelRequest> = {}) {
  const deltas: string[] = [];
  const req: ModelRequest = {
    system: "You are Acme Cloud's support agent.",
    messages,
    sessionNote: JSON.stringify({ customer: note.customer ?? null, escalated: note.escalated ?? false }),
    tools: TOOLS,
    signal: new AbortController().signal,
    onText: (d) => deltas.push(d),
    ...overrides,
  };
  return { req, deltas };
}

export async function run(client: ModelClient, messages: Msg[], note: Note = {}) {
  const { req, deltas } = request(messages, note);
  const message = await client.createTurn(req);
  const toolUse = message.content.find((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
  const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  return { message, toolUse, text, streamed: deltas.join(""), deltas };
}

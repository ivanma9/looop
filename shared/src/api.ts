import { z } from "zod";
import { ContractStatus, Mode, OrderSummary, Tier, VerifiedCustomer } from "./domain";
import { Citation } from "./events";

// --- Fault injection (per session, for demoing recovery) ---------------------

export const ToolFault = z.enum(["error", "timeout", "slow"]);
export type ToolFault = z.infer<typeof ToolFault>;

export const ChaosConfig = z.object({
  tools: z
    .object({
      verify_customer: ToolFault.optional(),
      search_policies: ToolFault.optional(),
      issue_refund: ToolFault.optional(),
      create_escalation_ticket: ToolFault.optional(),
    })
    .default({}),
  llm: z.enum(["timeout", "rate_limit"]).nullable().default(null),
  /** Appends an unsupported claim to the model's draft so the grounding check can catch it. */
  hallucinate: z.boolean().default(false),
});
export type ChaosConfig = z.infer<typeof ChaosConfig>;

// --- Requests ----------------------------------------------------------------

export const CreateTurnBody = z.object({
  text: z.string().trim().min(1).max(2000),
  mode: Mode,
});
export type CreateTurnBody = z.infer<typeof CreateTurnBody>;

/** Voice barge-in: how many words of the answer the user heard before cutting the agent off. The server cuts its own stored text. */
export const InterruptBody = z.object({
  messageId: z.string().min(1),
  wordsHeard: z.number().int().min(0).max(2000),
});
export type InterruptBody = z.infer<typeof InterruptBody>;

// --- Responses ---------------------------------------------------------------

export const CreateSessionResponse = z.object({ sessionId: z.string() });
export type CreateSessionResponse = z.infer<typeof CreateSessionResponse>;

export const TranscriptMessage = z.object({
  id: z.string(),
  role: z.enum(["user", "assistant"]),
  text: z.string(),
  mode: Mode,
  at: z.number(),
  status: z.enum(["final", "retracted", "interrupted"]).default("final"),
  citations: z.array(Citation).default([]),
});
export type TranscriptMessage = z.infer<typeof TranscriptMessage>;

export const SessionView = z.object({
  id: z.string(),
  customer: VerifiedCustomer.omit({ orders: true }).nullable(),
  escalatedTicketId: z.string().nullable(),
  transcript: z.array(TranscriptMessage),
  chaos: ChaosConfig,
  models: z.object({
    agent: z.string(),
    agentMocked: z.boolean(),
    voice: z.enum(["simulated", "realtime"]),
  }),
});
export type SessionView = z.infer<typeof SessionView>;

export const DemoCustomer = z.object({
  name: z.string(),
  email: z.string(),
  tier: Tier,
  contractStatus: ContractStatus,
  orders: z.array(OrderSummary),
  scenario: z.string(), // what this customer is good for demoing
});
export type DemoCustomer = z.infer<typeof DemoCustomer>;

export const RealtimeTokenResponse = z.object({
  value: z.string(),
  model: z.string(),
  expiresAt: z.number().optional(),
});
export type RealtimeTokenResponse = z.infer<typeof RealtimeTokenResponse>;

export const ApiError = z.object({
  error: z.string(),
  message: z.string().optional(),
  retryAfterMs: z.number().optional(),
});
export type ApiError = z.infer<typeof ApiError>;

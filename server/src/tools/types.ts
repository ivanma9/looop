import type { ChaosConfig, ToolName, VerifiedCustomer } from "@looop/shared";
import type { Db } from "../db/pool";
import type { Retriever } from "../rag/types";

/** Session state the tools may read. Only the orchestrator writes it. */
export interface SessionState {
  customer: VerifiedCustomer | null;
  escalatedTicketId: string | null;
  chaos: ChaosConfig;
}

export interface ToolContext {
  db: Db;
  sessionId: string;
  session: SessionState;
  retriever: Retriever;
  signal: AbortSignal;
  /** Tests shorten this; production uses the default from run-tool.ts. */
  timeoutMs?: number;
}

export interface ToolRunResult<O = unknown> {
  ok: boolean;
  output?: O;
  error?: string; // "invalid_input" | "timeout" | "upstream error"
  /** For invalid_input: the zod issues, for the model only. */
  detail?: string;
  durationMs: number;
  attempts: number;
}

export interface ToolDefinition<I = unknown, O = unknown> {
  name: ToolName;
  /** Sent to the model as the tool description. */
  description: string;
  run(input: I, ctx: ToolContext): Promise<O>;
}

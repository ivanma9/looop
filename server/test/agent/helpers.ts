import type { AgentEvent, AgentEventOf, AgentEventType, Mode } from "@looop/shared";
import { TokenBudget } from "../../src/agent/budget";
import { runTurn, type AgentDeps } from "../../src/agent/orchestrator";
import { SessionStore } from "../../src/agent/session-store";
import { getDb } from "../../src/db/pool";
import { LexicalGroundingChecker } from "../../src/guardrails/grounding";
import { MockModelClient } from "../../src/llm/mock-client";
import { createRetriever } from "../../src/rag/retriever";
import { getEmbedder } from "../../src/rag/embedder";

export function makeDeps(over: Partial<AgentDeps> = {}): AgentDeps {
  const db = getDb();
  return {
    store: new SessionStore(db),
    db,
    model: new MockModelClient(),
    grounding: new LexicalGroundingChecker(),
    retriever: createRetriever(db, getEmbedder()),
    budget: new TokenBudget(1_000_000_000),
    ...over,
  };
}

/** Runs one turn and returns every event it emitted, in order. */
export async function play(deps: AgentDeps, sessionId: string, text: string, mode: Mode = "text"): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  await runTurn(deps, { sessionId, text, mode }, (e) => events.push(e));
  return events;
}

export const types = (events: AgentEvent[]) => events.map((e) => e.type);

export function only<T extends AgentEventType>(events: AgentEvent[], type: T): AgentEventOf<T>[] {
  return events.filter((e): e is AgentEventOf<T> => e.type === type);
}

export const one = <T extends AgentEventType>(events: AgentEvent[], type: T): AgentEventOf<T> => {
  const found = only(events, type);
  if (found.length !== 1) throw new Error(`expected exactly one ${type}, got ${found.length}`);
  return found[0]!;
};

// --- scripted model ------------------------------------------------------------------------------

import type Anthropic from "@anthropic-ai/sdk";
import type { ModelClient, ModelRequest } from "../../src/llm/types";

type Block = Anthropic.Beta.BetaContentBlock;

export function message(content: Block[], stop: "tool_use" | "end_turn", usage = { input: 10, output: 5 }): Anthropic.Beta.BetaMessage {
  return {
    id: "msg_x",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: usage.input, output_tokens: usage.output, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  } as unknown as Anthropic.Beta.BetaMessage;
}

let toolSeq = 0;
export const toolBlock = (name: string, input: unknown): Block =>
  ({ type: "tool_use", id: `toolu_s${++toolSeq}`, name, input }) as Block;
export const useTools = (...blocks: Block[]) => message(blocks, "tool_use");

/** Streams `text` the way a real client does, then returns it as an end_turn message. */
export function say(req: ModelRequest, text: string, usage?: { input: number; output: number }) {
  req.onText(text);
  return message([{ type: "text", text, citations: null } as Block], "end_turn", usage);
}

export interface Scripted extends ModelClient {
  requests: { messages: Anthropic.Beta.BetaMessageParam[]; sessionNote: string }[];
}

/** A model whose every step is decided by the test. `n` counts calls across all turns. */
export function scripted(
  step: (req: ModelRequest, n: number) => Anthropic.Beta.BetaMessage | Promise<Anthropic.Beta.BetaMessage>,
  opts: { mocked?: boolean } = {},
): Scripted {
  const requests: Scripted["requests"] = [];
  return {
    model: "claude-opus-5-5",
    mocked: opts.mocked ?? true,
    requests,
    async createTurn(req) {
      requests.push({ messages: [...req.messages], sessionNote: req.sessionNote });
      return step(req, requests.length);
    },
  };
}

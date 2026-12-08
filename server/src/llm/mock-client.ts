import type Anthropic from "@anthropic-ai/sdk";
import { config } from "../config";
import { latencyProfile, pick, type LatencyProfile, type ProfileName } from "./latency";
import { planStep, type Plan } from "./mock-planner";
import type { ModelClient, ModelRequest } from "./types";
import { estimateTokens } from "./usage";
import { wait } from "./wait";

const CHARS_PER_TOKEN = 4;

/**
 * Stands in for Claude until an API key is set: same latency profile, same streaming, same
 * tool-calling message shape. What it says comes from mock-planner.ts.
 */
export class MockModelClient implements ModelClient {
  readonly model = config.CLAUDE_MODEL;
  readonly mocked = true;
  private readonly profile: LatencyProfile;
  private messageSeq = 0;
  private toolSeq = 0;

  constructor(opts: { profile?: ProfileName } = {}) {
    this.profile = latencyProfile(opts.profile);
  }

  async createTurn(req: ModelRequest): Promise<Anthropic.Beta.BetaMessage> {
    const plan = planStep(req);
    await wait(pick(this.profile.ttftMs), req.signal);
    await this.stream(plan.text, req);
    if (plan.tool) await wait(pick(this.profile.toolInputMs), req.signal);
    return this.toMessage(req, plan);
  }

  private async stream(text: string, req: ModelRequest): Promise<void> {
    // pick() on the "off" profile's [Infinity, Infinity] is NaN: no pacing at all.
    const tokensPerSec = pick(this.profile.tokensPerSec);
    const charsPerMs = Number.isFinite(tokensPerSec) ? (tokensPerSec * CHARS_PER_TOKEN) / 1000 : Infinity;
    const start = performance.now();
    for (let sent = 0; sent < text.length; ) {
      const size = chunkSize(text.length - sent);
      req.onText(text.slice(sent, sent + size));
      sent += size;
      if (sent < text.length) await wait(start + sent / charsPerMs - performance.now(), req.signal);
    }
  }

  private toMessage(req: ModelRequest, { text, tool }: Plan): Anthropic.Beta.BetaMessage {
    const content: Anthropic.Beta.BetaContentBlock[] = [{ type: "text", text, citations: null }];
    if (tool) content.push({ type: "tool_use", id: `toolu_mock_${++this.toolSeq}`, name: tool.name, input: tool.input });
    const sent = req.system + JSON.stringify(req.messages) + JSON.stringify(req.tools) + req.sessionNote;
    const outputChars = text.length + (tool ? tool.name.length + JSON.stringify(tool.input).length : 0);
    return {
      id: `msg_mock_${++this.messageSeq}`,
      type: "message",
      role: "assistant",
      model: this.model,
      content,
      stop_reason: tool ? "tool_use" : "end_turn",
      stop_sequence: null,
      stop_details: null,
      container: null,
      context_management: null,
      diagnostics: null,
      usage: {
        input_tokens: estimateTokens(sent),
        output_tokens: Math.ceil(outputChars / CHARS_PER_TOKEN),
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation: null,
        fallback_credit: null,
        inference_geo: null,
        iterations: null,
        output_tokens_details: null,
        server_tool_use: null,
        service_tier: null,
        speed: null,
      },
    };
  }
}

/** A random 3–6 character chunk that never leaves a 1–2 character tail behind. */
function chunkSize(remaining: number): number {
  const size = 3 + Math.floor(Math.random() * 4);
  const tail = remaining - size;
  if (tail <= 0 || tail >= 3) return Math.min(size, remaining);
  return remaining <= 6 ? remaining : remaining - 3;
}

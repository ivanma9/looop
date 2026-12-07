import type { ToolName } from "@looop/shared";
import { config } from "../config";

/** Uniform random range in milliseconds (or tokens/second for `tokensPerSec`). */
export type Range = readonly [min: number, max: number];

export interface LatencyProfile {
  ttftMs: Range; // model: request → first text token
  tokensPerSec: Range; // model output speed (≈4 chars per token)
  toolInputMs: Range; // model: time spent generating a tool call's input
  tools: Record<ToolName, Range>; // simulated upstream latency added to each tool
  groundingMs: Range; // answer-checking call
}

const REALISTIC: LatencyProfile = {
  ttftMs: [500, 900],
  tokensPerSec: [45, 75],
  toolInputMs: [150, 350],
  tools: {
    verify_customer: [180, 420],
    search_policies: [40, 120], // on top of the real embedding + vector query time
    issue_refund: [400, 800],
    create_escalation_ticket: [250, 500],
  },
  groundingMs: [600, 1200],
};

const OFF: LatencyProfile = {
  ttftMs: [0, 0],
  tokensPerSec: [Infinity, Infinity],
  toolInputMs: [0, 0],
  tools: {
    verify_customer: [0, 0],
    search_policies: [0, 0],
    issue_refund: [0, 0],
    create_escalation_ticket: [0, 0],
  },
  groundingMs: [0, 0],
};

export const PROFILES = { realistic: REALISTIC, off: OFF } as const;
export type ProfileName = keyof typeof PROFILES;

export function latencyProfile(name: ProfileName = config.LATENCY_PROFILE): LatencyProfile {
  return PROFILES[name];
}

export function pick([min, max]: Range): number {
  // min === max covers the `off` profile's [Infinity, Infinity], where the formula gives NaN.
  return min === max ? min : min + Math.random() * (max - min);
}

/** Resolves after `ms`; rejects with `signal.reason` as soon as the signal aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

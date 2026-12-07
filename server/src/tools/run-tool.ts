import { TOOL_SCHEMAS, ToolName } from "@looop/shared";
import { latencyProfile, pick, sleep } from "../llm/latency";
import { TOOLS } from "./registry";
import type { ToolContext, ToolRunResult } from "./types";

export const DEFAULT_TOOL_TIMEOUT_MS = 8000;
const SLOW_FAULT_MS = 3000;
// One retry. Refunds are safe to repeat because their idempotency key is set by code, not the model.
const MAX_ATTEMPTS = 2;

/** Rejects with the signal's reason as soon as it aborts, even if `work` ignores the signal. */
function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    if (signal.aborted) onAbort();
  });
}

async function attempt(name: ToolName, input: unknown, ctx: ToolContext, timeoutMs: number): Promise<unknown> {
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(timeoutMs)]);
  const fault = ctx.session.chaos.tools[name];

  const call = async () => {
    if (fault === "error") throw new Error(`${name}: injected upstream error`);
    if (fault === "timeout") await sleep(timeoutMs * 2, signal); // ends only when the timeout aborts it
    await sleep(pick(latencyProfile().tools[name]) + (fault === "slow" ? SLOW_FAULT_MS : 0), signal);
    return TOOLS[name].run(input, { ...ctx, signal });
  };
  return abortable(call(), signal);
}

/** Database and network errors carry internals (constraint names, hosts): expose their code only. */
function describeError(err: unknown): string {
  if (err instanceof Error && err.name === "TimeoutError") return "timeout";
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? `upstream error (${code})` : "upstream error";
}

export async function runTool(name: ToolName, rawInput: unknown, ctx: ToolContext): Promise<ToolRunResult> {
  const startedAt = performance.now();
  const finish = (r: Omit<ToolRunResult, "durationMs">): ToolRunResult => ({
    ...r,
    durationMs: Math.round(performance.now() - startedAt),
  });

  // attempts is 1, not 0: the tool.finished event contract requires attempts >= 1.
  // The name comes from model output: a made-up one must not reach TOOL_SCHEMAS.
  if (!ToolName.safeParse(name).success) return finish({ ok: false, error: "unknown_tool", attempts: 1 });

  const schemas = TOOL_SCHEMAS[name];
  const input = schemas.input.safeParse(rawInput);
  if (!input.success) {
    // The model sees which field was wrong so it can correct itself; the UI event keeps just the code.
    const detail = input.error.issues.map((i) => `${i.path.join(".") || "(input)"}: ${i.message}`).join("; ");
    return finish({ ok: false, error: "invalid_input", detail, attempts: 1 });
  }

  const timeoutMs = ctx.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
  let error = "unknown";
  for (let attempts = 1; attempts <= MAX_ATTEMPTS; attempts++) {
    try {
      const output = schemas.output.safeParse(await attempt(name, input.data, ctx, timeoutMs));
      // A malformed output is a bug in the tool, not a transient failure: don't retry it.
      if (!output.success) return finish({ ok: false, error: "invalid_output", attempts });
      return finish({ ok: true, output: output.data, attempts });
    } catch (err) {
      if (ctx.signal.aborted) return finish({ ok: false, error: "aborted", attempts }); // the caller gave up: no retry
      error = describeError(err);
    }
  }
  return finish({ ok: false, error, attempts: MAX_ATTEMPTS });
}

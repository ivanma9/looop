import { ChaosConfig } from "@looop/shared";
import { describe, expect, it, vi } from "vitest";
import { withChaos } from "../../src/llm/chaos-client";
import { MockModelClient } from "../../src/llm/mock-client";
import { ModelError, type ModelClient } from "../../src/llm/types";
import { conversation, request } from "./fixtures";

const chaos = (over: Partial<ChaosConfig> = {}): ChaosConfig => ChaosConfig.parse(over);
const messages = conversation("What's the SLA on the enterprise plan?");

function spyClient(): ModelClient & { calls: number } {
  const inner = new MockModelClient();
  const spy = {
    calls: 0,
    model: inner.model,
    mocked: inner.mocked,
    createTurn(req: Parameters<ModelClient["createTurn"]>[0]) {
      spy.calls++;
      return inner.createTurn(req);
    },
  };
  return spy;
}

describe("withChaos", () => {
  it("passes requests and identity through when no fault is set", async () => {
    const inner = spyClient();
    const wrapped = withChaos(inner, () => chaos());
    expect(wrapped).toMatchObject({ model: "claude-sonnet-5-5", mocked: true });
    const { req } = request(messages);
    const message = await wrapped.createTurn(req);
    expect(message.stop_reason).toBe("tool_use");
    expect(inner.calls).toBe(1);
  });

  it("rate_limit: the first call of a turn throws rate_limited with retryAfterMs 2000", async () => {
    const inner = spyClient();
    const wrapped = withChaos(inner, () => chaos({ llm: "rate_limit" }));
    const { req } = request(messages);
    const err = await wrapped.createTurn(req).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ModelError);
    expect(err).toMatchObject({ kind: "rate_limited", retryAfterMs: 2000 });
    expect(inner.calls).toBe(0);
  });

  it("rate_limit: the retry within the same turn (same signal) goes through", async () => {
    const inner = spyClient();
    const wrapped = withChaos(inner, () => chaos({ llm: "rate_limit" }));
    const { req } = request(messages);
    await expect(wrapped.createTurn(req)).rejects.toMatchObject({ kind: "rate_limited" });
    await expect(wrapped.createTurn(req)).resolves.toMatchObject({ stop_reason: "tool_use" });
    await expect(wrapped.createTurn(req)).resolves.toMatchObject({ stop_reason: "tool_use" }); // later steps too
    expect(inner.calls).toBe(2);
  });

  it("rate_limit: a new turn (new signal) is limited again", async () => {
    const wrapped = withChaos(spyClient(), () => chaos({ llm: "rate_limit" }));
    for (let turn = 0; turn < 3; turn++) {
      const { req } = request(messages); // each request() gets its own AbortController
      await expect(wrapped.createTurn(req)).rejects.toMatchObject({ kind: "rate_limited" });
      await expect(wrapped.createTurn(req)).resolves.toBeDefined();
    }
  });

  it("timeout: hangs until the request signal aborts, then throws ModelError('timeout')", async () => {
    const inner = spyClient();
    const wrapped = withChaos(inner, () => chaos({ llm: "timeout" }));
    const ctl = new AbortController();
    const { req } = request(messages, {}, { signal: ctl.signal });
    const settled = vi.fn();
    const pending = wrapped.createTurn(req).then(() => settled("resolved"), (e: unknown) => settled(e));

    await new Promise((r) => setTimeout(r, 120));
    expect(settled).not.toHaveBeenCalled(); // still waiting, like a stalled connection

    const abortedAt = performance.now();
    ctl.abort();
    await pending;
    expect(performance.now() - abortedAt).toBeLessThan(50);
    expect(settled).toHaveBeenCalledWith(expect.any(ModelError));
    expect(settled.mock.calls[0]![0]).toMatchObject({ kind: "timeout" });
    expect(inner.calls).toBe(0);
  });

  it("timeout: an already-aborted signal rejects at once", async () => {
    const wrapped = withChaos(spyClient(), () => chaos({ llm: "timeout" }));
    const ctl = new AbortController();
    ctl.abort();
    const { req } = request(messages, {}, { signal: ctl.signal });
    await expect(wrapped.createTurn(req)).rejects.toMatchObject({ kind: "timeout" });
  });

  it("reads the chaos config on every call, so toggling mid-session takes effect", async () => {
    let current = chaos();
    const wrapped = withChaos(spyClient(), () => current);
    await expect(wrapped.createTurn(request(messages).req)).resolves.toBeDefined();
    current = chaos({ llm: "rate_limit" });
    await expect(wrapped.createTurn(request(messages).req)).rejects.toMatchObject({ kind: "rate_limited" });
    current = chaos();
    await expect(wrapped.createTurn(request(messages).req)).resolves.toBeDefined();
  });

  it("ignores tool and hallucination faults (those belong to the tool runner and orchestrator)", async () => {
    const wrapped = withChaos(spyClient(), () => chaos({ tools: { issue_refund: "error" }, hallucinate: true }));
    await expect(wrapped.createTurn(request(messages).req)).resolves.toBeDefined();
  });
});

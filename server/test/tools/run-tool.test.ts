import type { ToolName } from "@looop/shared";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { closeDb } from "../../src/db/pool";
import { PROFILES, latencyProfile } from "../../src/llm/latency";
import { TOOLS } from "../../src/tools/registry";
import { DEFAULT_TOOL_TIMEOUT_MS, runTool } from "../../src/tools/run-tool";
import { fakeRetriever, makeCtx, POLICY_RESULT } from "./helpers";

// Wrap (not replace) latencyProfile so one test can inject simulated upstream latency.
vi.mock("../../src/llm/latency", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../src/llm/latency")>();
  return { ...mod, latencyProfile: vi.fn(mod.latencyProfile) };
});

// search_policies is the pipeline's test subject: it needs no database, only the fake retriever.
const QUERY = { query: "refund window" };
const hangs = () => new Promise<never>(() => {});

afterEach(() => vi.restoreAllMocks());
afterAll(closeDb);

describe("runTool", () => {
  it("invalid_input carries the zod issue paths and messages in `detail`, leaving the other fields intact", async () => {
    const result = await runTool("verify_customer", { email: "not-an-email" }, makeCtx());
    expect(result).toMatchObject({ ok: false, error: "invalid_input", attempts: 1 });
    expect(result.detail).toMatch(/email/);
    expect(result.detail).toMatch(/orderId/);
  });

  it("times each attempt out after 8 seconds by default, or after ctx.timeoutMs when set", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");

    await runTool("search_policies", QUERY, makeCtx());
    await runTool("search_policies", QUERY, makeCtx({ timeoutMs: 1234 }));

    expect(DEFAULT_TOOL_TIMEOUT_MS).toBe(8000);
    expect(timeout.mock.calls).toEqual([[8000], [1234]]);
  });

  it("runs the tool once and returns its validated output", async () => {
    const retriever = fakeRetriever();

    const result = await runTool("search_policies", QUERY, makeCtx({ retriever }));

    expect(result).toMatchObject({ ok: true, output: POLICY_RESULT, attempts: 1 });
    expect(result.error).toBeUndefined();
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(retriever.search).toHaveBeenCalledOnce();
  });

  describe("input validation", () => {
    it.each([
      ["an empty object", {}],
      ["an empty query", { query: "" }],
      ["a non-string query", { query: 5 }],
      ["an unexpected extra field", { query: "refunds", extra: true }],
      ["null", null],
      ["a bare string", "refund window"],
    ])("rejects %s with invalid_input and never calls the tool", async (_label, input) => {
      const retriever = fakeRetriever();
      const run = vi.spyOn(TOOLS.search_policies, "run");

      const result = await runTool("search_policies", input, makeCtx({ retriever }));

      expect(result).toMatchObject({ ok: false, error: "invalid_input" });
      // Events require attempts >= 1, so a rejected call still reports one.
      expect(result.attempts).toBe(1);
      expect(run).not.toHaveBeenCalled();
      expect(retriever.search).not.toHaveBeenCalled();
    });
  });

  describe("tool names", () => {
    it.each(["lookup_order", "constructor", "__proto__", ""])(
      "rejects the made-up tool name %j instead of crashing",
      async (name) => {
        const result = await runTool(name as ToolName, {}, makeCtx());

        expect(result).toMatchObject({ ok: false, error: "unknown_tool", attempts: 1 });
      },
    );
  });

  describe("retries", () => {
    it("retries once after a thrown error and reports the second attempt", async () => {
      const run = vi.spyOn(TOOLS.search_policies, "run").mockRejectedValueOnce(new Error("connection reset"));

      const result = await runTool("search_policies", QUERY, makeCtx());

      expect(result).toMatchObject({ ok: true, output: POLICY_RESULT, attempts: 2 });
      expect(run).toHaveBeenCalledTimes(2);
    });

    it("gives up after one retry: a tool that keeps throwing is called twice, not three times", async () => {
      const run = vi.spyOn(TOOLS.search_policies, "run").mockRejectedValue(new Error("connection reset"));

      const result = await runTool("search_policies", QUERY, makeCtx());

      expect(result).toMatchObject({ ok: false, error: "upstream error", attempts: 2 });
      expect(run).toHaveBeenCalledTimes(2);
    });

    it("reports database and network errors by code only: constraint names and hosts stay out of the result", async () => {
      const dbError = Object.assign(new Error('duplicate key value violates unique constraint "refunds_one_per_order"'), {
        code: "23505",
      });
      const netError = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5433"), { code: "ECONNREFUSED" });
      const run = vi.spyOn(TOOLS.search_policies, "run").mockRejectedValue(dbError);

      expect(await runTool("search_policies", QUERY, makeCtx())).toMatchObject({
        ok: false,
        error: "upstream error (23505)",
        attempts: 2,
      });
      run.mockRejectedValue(netError);
      expect(await runTool("search_policies", QUERY, makeCtx())).toMatchObject({
        ok: false,
        error: "upstream error (ECONNREFUSED)",
      });
    });

    it("never exposes the raw message of an unknown error", async () => {
      vi.spyOn(TOOLS.search_policies, "run").mockRejectedValue(new Error("password=hunter2 at db.internal:5432"));
      const result = await runTool("search_policies", QUERY, makeCtx());
      expect(result.error).toBe("upstream error");
      expect(JSON.stringify(result)).not.toContain("hunter2");
    });

    it("retries a tool that hangs past the timeout, then reports 'timeout'", async () => {
      const run = vi.spyOn(TOOLS.search_policies, "run").mockImplementation(hangs);

      const result = await runTool("search_policies", QUERY, makeCtx({ timeoutMs: 50 }));

      expect(result).toMatchObject({ ok: false, error: "timeout", attempts: 2 });
      expect(run).toHaveBeenCalledTimes(2);
    });

    it("does not retry output that fails the shared schema", async () => {
      const run = vi.spyOn(TOOLS.search_policies, "run").mockResolvedValue({ results: "nope" });

      const result = await runTool("search_policies", QUERY, makeCtx());

      expect(result).toMatchObject({ ok: false, error: "invalid_output", attempts: 1 });
      expect(result.output).toBeUndefined();
      expect(run).toHaveBeenCalledTimes(1);
    });
  });

  describe("chaos", () => {
    it("'error' fails every attempt before reaching the tool: two attempts, then ok: false", async () => {
      const retriever = fakeRetriever();

      const result = await runTool("search_policies", QUERY, makeCtx({ retriever, faults: { search_policies: "error" } }));

      expect(result).toMatchObject({ ok: false, attempts: 2 });
      expect(result.error).toEqual(expect.any(String));
      expect(result.error).not.toBe("timeout");
      expect(retriever.search).not.toHaveBeenCalled();
    });

    it("'timeout' waits past the timeout on both attempts and reports 'timeout'", async () => {
      const retriever = fakeRetriever();

      const result = await runTool(
        "search_policies",
        QUERY,
        makeCtx({ retriever, faults: { search_policies: "timeout" }, timeoutMs: 60 }),
      );

      expect(result).toMatchObject({ ok: false, error: "timeout", attempts: 2 });
      expect(result.durationMs).toBeGreaterThanOrEqual(110); // two attempts of 60 ms
      expect(result.durationMs).toBeLessThan(2000); // nowhere near the 8 s default
      expect(retriever.search).not.toHaveBeenCalled();
    });

    it("'slow' adds three seconds and still succeeds under the default timeout", async () => {
      const result = await runTool("search_policies", QUERY, makeCtx({ faults: { search_policies: "slow" } }));

      expect(result).toMatchObject({ ok: true, attempts: 1 });
      expect(result.durationMs).toBeGreaterThanOrEqual(2900);
      expect(result.durationMs).toBeLessThan(5000);
    });

    it("only affects the tool it names", async () => {
      const result = await runTool("search_policies", QUERY, makeCtx({ faults: { verify_customer: "error" } }));

      expect(result).toMatchObject({ ok: true, attempts: 1 });
    });
  });

  describe("timing", () => {
    it("adds the simulated upstream latency of the active profile", async () => {
      vi.mocked(latencyProfile).mockReturnValueOnce({
        ...PROFILES.off,
        tools: { ...PROFILES.off.tools, search_policies: [150, 150] },
      });

      const result = await runTool("search_policies", QUERY, makeCtx());

      expect(result.ok).toBe(true);
      expect(result.durationMs).toBeGreaterThanOrEqual(140);
    });

    it("adds no delay when the profile is off", async () => {
      const result = await runTool("search_policies", QUERY, makeCtx());

      expect(result.ok).toBe(true);
      expect(result.durationMs).toBeLessThan(100);
    });
  });

  describe("caller cancellation", () => {
    it("stops at once and does not retry when the caller aborts mid-call", async () => {
      const run = vi.spyOn(TOOLS.search_policies, "run").mockImplementation(hangs);
      const controller = new AbortController();

      const pending = runTool("search_policies", QUERY, makeCtx({ signal: controller.signal }));
      setTimeout(() => controller.abort(new Error("turn cancelled")), 30);
      const result = await pending;

      expect(result).toMatchObject({ ok: false, error: "aborted", attempts: 1 });
      expect(result.durationMs).toBeLessThan(1000);
      expect(run).toHaveBeenCalledTimes(1);
    });

    it("never starts the tool when the caller already aborted", async () => {
      const retriever = fakeRetriever();
      const run = vi.spyOn(TOOLS.search_policies, "run");
      const controller = new AbortController();
      controller.abort();

      const result = await runTool("search_policies", QUERY, makeCtx({ retriever, signal: controller.signal }));

      expect(result).toMatchObject({ ok: false, error: "aborted", attempts: 1 });
      expect(run).not.toHaveBeenCalled();
    });
  });
});

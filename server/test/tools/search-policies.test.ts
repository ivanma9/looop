import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { closeDb } from "../../src/db/pool";
import { TOOLS } from "../../src/tools/registry";
import { runTool } from "../../src/tools/run-tool";
import { searchPolicies } from "../../src/tools/search-policies";
import { fakeRetriever, makeCtx, POLICY_RESULT } from "./helpers";

afterEach(() => vi.restoreAllMocks());
afterAll(closeDb);

describe("search_policies", () => {
  it.each([
    ["C-1001", "pro"],
    ["C-1002", "basic"],
    ["C-1003", "enterprise"],
  ])("searches with the tier of the verified customer %s (%s)", async (customerId, tier) => {
    const retriever = fakeRetriever();

    const out = await searchPolicies.run({ query: "refund window" }, makeCtx({ as: customerId, retriever }));

    expect(retriever.search).toHaveBeenCalledOnce();
    expect(retriever.search).toHaveBeenCalledWith("refund window", { tier });
    expect(out).toEqual(POLICY_RESULT);
  });

  it("searches tier-neutral documents only (tier null) before the customer is verified", async () => {
    const retriever = fakeRetriever();

    await searchPolicies.run({ query: "support SLA" }, makeCtx({ retriever }));

    expect(retriever.search).toHaveBeenCalledWith("support SLA", { tier: null });
  });

  it("passes a below-threshold result through untouched so the orchestrator can escalate", async () => {
    const lowConfidence = { results: [], topScore: 0.12, threshold: 0.45, confident: false };
    const retriever = fakeRetriever(lowConfidence);

    expect(await searchPolicies.run({ query: "weather in Paris" }, makeCtx({ retriever }))).toEqual(lowConfidence);
  });
});

describe("search_policies input validation (through runTool)", () => {
  it("trims the query before searching", async () => {
    const retriever = fakeRetriever();

    const result = await runTool("search_policies", { query: "  refund window  " }, makeCtx({ retriever }));

    expect(result).toMatchObject({ ok: true, output: POLICY_RESULT });
    expect(retriever.search).toHaveBeenCalledWith("refund window", { tier: null });
  });

  it.each([
    ["an empty query", { query: "" }],
    ["a whitespace-only query", { query: "   " }],
    ["a query of 501 characters", { query: "x".repeat(501) }],
    ["a missing query", {}],
    ["a non-string query", { query: 42 }],
    ["an unexpected extra field", { query: "refunds", k: 50 }],
  ])("rejects %s without searching", async (_label, input) => {
    const retriever = fakeRetriever();
    const run = vi.spyOn(TOOLS.search_policies, "run");

    const result = await runTool("search_policies", input, makeCtx({ retriever }));

    expect(result).toMatchObject({ ok: false, error: "invalid_input" });
    expect(run).not.toHaveBeenCalled();
    expect(retriever.search).not.toHaveBeenCalled();
  });

  it("accepts a query of exactly 500 characters", async () => {
    const result = await runTool("search_policies", { query: "x".repeat(500) }, makeCtx());

    expect(result.ok).toBe(true);
  });
});

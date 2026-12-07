import type { SearchPoliciesInput, SearchPoliciesOutput } from "@looop/shared";
import type { ToolDefinition } from "./types";

export const searchPolicies: ToolDefinition<SearchPoliciesInput, SearchPoliciesOutput> = {
  name: "search_policies",
  description:
    "Search Acme Cloud's policy and troubleshooting documentation. Call this before you state any policy, limit, price, deadline, SLA or troubleshooting step, and answer only from what it returns. " +
    "Each result has docTitle, section and text; cite it as 'docTitle › section'. Results are limited to documents that apply to the verified customer's plan, or to all plans if the customer is not verified yet. " +
    "`confident` is false when nothing in the documentation matches the question well enough. Do not answer from memory in that case; escalate to a human instead.",

  run: (input, ctx) =>
    ctx.retriever.search(input.query, { tier: ctx.session.customer?.tier ?? null }),
};

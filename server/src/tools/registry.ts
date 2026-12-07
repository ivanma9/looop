import { TOOL_SCHEMAS, type ToolName } from "@looop/shared";
import { z } from "zod";
import { createTicket } from "./create-ticket";
import { issueRefund } from "./issue-refund";
import { searchPolicies } from "./search-policies";
import type { ToolDefinition } from "./types";
import { verifyCustomer } from "./verify-customer";

export const TOOLS: Record<ToolName, ToolDefinition> = {
  verify_customer: verifyCustomer,
  search_policies: searchPolicies,
  issue_refund: issueRefund,
  create_escalation_ticket: createTicket,
};

/** The tool list sent to the model, built from the same zod input schemas that validate its calls. */
export function toolSchemasForModel(): Array<{
  name: ToolName;
  description: string;
  input_schema: Record<string, unknown>;
}> {
  return Object.values(TOOLS).map(({ name, description }) => {
    const { $schema: _draft, ...input_schema } = z.toJSONSchema(TOOL_SCHEMAS[name].input, { io: "input" });
    return { name, description, input_schema };
  });
}

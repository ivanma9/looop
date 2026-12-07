import { ToolName } from "@looop/shared";
import { describe, expect, it } from "vitest";
import { TOOLS, toolSchemasForModel } from "../../src/tools/registry";

describe("TOOLS", () => {
  it("has one definition per tool name, each with a description written for the model", () => {
    expect(Object.keys(TOOLS).sort()).toEqual([...ToolName.options].sort());
    for (const [name, def] of Object.entries(TOOLS)) {
      expect(def.name).toBe(name);
      expect(def.description.length, `${name} description`).toBeGreaterThan(80);
    }
  });
});

describe("toolSchemasForModel", () => {
  const schemas = () => toolSchemasForModel();
  const byName = (name: ToolName) => {
    const found = schemas().find((s) => s.name === name);
    expect(found, `schema for ${name}`).toBeDefined();
    return found!;
  };

  it("lists every tool with its description", () => {
    expect(schemas().map((s) => s.name).sort()).toEqual([...ToolName.options].sort());
    for (const s of schemas()) expect(s.description).toBe(TOOLS[s.name].description);
  });

  it("builds a top-level object JSON schema from the shared zod input, without $schema", () => {
    expect(schemas()).toHaveLength(ToolName.options.length);
    for (const s of schemas()) {
      expect(s.input_schema, s.name).toMatchObject({ type: "object", additionalProperties: false });
      expect(s.input_schema, s.name).not.toHaveProperty("$schema");
    }
  });

  it("describes each tool's input exactly", () => {
    expect(byName("verify_customer").input_schema).toMatchObject({
      required: ["email", "orderId"],
      properties: { email: { type: "string" }, orderId: { type: "string", pattern: "^ORD-\\d{4}$" } },
    });
    expect(byName("search_policies").input_schema).toMatchObject({
      required: ["query"],
      properties: { query: { type: "string", maxLength: 500 } },
    });
    expect(byName("create_escalation_ticket").input_schema).toMatchObject({
      required: ["reason", "summary", "priority"],
      properties: { priority: { enum: ["low", "normal", "high"] } },
    });
  });

  it("never lets the model supply an idempotency key or a customer id for refunds", () => {
    const refund = byName("issue_refund").input_schema as { required: string[]; properties: Record<string, unknown> };

    expect([...refund.required].sort()).toEqual(["amountCents", "orderId", "reason"]);
    expect(Object.keys(refund.properties).sort()).toEqual(["amountCents", "orderId", "reason"]);
  });
});

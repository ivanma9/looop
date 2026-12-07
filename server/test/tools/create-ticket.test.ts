import { CreateTicketOutput } from "@looop/shared";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../../src/db/pool";
import { seedDemoData } from "../../src/db/seed";
import { createTicket } from "../../src/tools/create-ticket";
import { TOOLS } from "../../src/tools/registry";
import { runTool } from "../../src/tools/run-tool";
import { truncate } from "../helpers/db";
import { makeCtx, ticketRows } from "./helpers";

const INPUT = {
  reason: "Customer asked for a human",
  summary: "Wants a $250 refund on ORD-5002, which is over the Pro cap.",
  priority: "high",
} as const;

beforeEach(async () => {
  await truncate();
  await seedDemoData(getDb());
});
afterEach(() => vi.restoreAllMocks());
afterAll(closeDb);

describe("create_escalation_ticket", () => {
  it("inserts an open ticket for the session and customer, and returns its id", async () => {
    const out = await createTicket.run(INPUT, makeCtx({ as: "C-1001", sessionId: "sess-t1" }));

    expect(CreateTicketOutput.safeParse(out).success, "output matches the shared contract").toBe(true);
    expect(out).toEqual({ ticketId: expect.stringMatching(/^T-[0-9A-F]{6}$/), status: "open" });
    expect(await ticketRows()).toEqual([
      { id: out.ticketId, session_id: "sess-t1", customer_id: "C-1001", ...INPUT },
    ]);
  });

  it("records no customer when the session was never verified", async () => {
    await createTicket.run(INPUT, makeCtx({ sessionId: "sess-t2" }));

    expect(await ticketRows()).toMatchObject([{ session_id: "sess-t2", customer_id: null }]);
  });

  it("gives every ticket its own id", async () => {
    const ctx = makeCtx();
    const a = await createTicket.run(INPUT, ctx);
    const b = await createTicket.run(INPUT, ctx);

    expect(a).toMatchObject({ status: "open" });
    expect(b).toMatchObject({ status: "open" });
    expect(a.ticketId).not.toBe(b.ticketId);
    expect(await ticketRows()).toHaveLength(2);
  });

  it("still opens a ticket for an already-escalated session (escalation is not a refund)", async () => {
    const out = await createTicket.run(INPUT, makeCtx({ as: "C-1001", escalatedTicketId: "T-ABC123" }));

    expect(out).toMatchObject({ status: "open" });
  });
});

describe("create_escalation_ticket input validation (through runTool)", () => {
  it.each([
    ["an empty reason", { ...INPUT, reason: "" }],
    ["a whitespace-only reason", { ...INPUT, reason: "   " }],
    ["a reason of 201 characters", { ...INPUT, reason: "x".repeat(201) }],
    ["a whitespace-only summary", { ...INPUT, summary: "  \n " }],
    ["a summary of 2001 characters", { ...INPUT, summary: "x".repeat(2001) }],
    ["an unknown priority", { ...INPUT, priority: "urgent" }],
    ["a missing priority", { reason: INPUT.reason, summary: INPUT.summary }],
    ["an unexpected extra field", { ...INPUT, customerId: "C-1002" }],
  ])("rejects %s and writes nothing", async (_label, input) => {
    const run = vi.spyOn(TOOLS.create_escalation_ticket, "run");

    const result = await runTool("create_escalation_ticket", input, makeCtx());

    expect(result).toMatchObject({ ok: false, error: "invalid_input" });
    expect(run).not.toHaveBeenCalled();
    expect(await ticketRows()).toEqual([]);
  });

  it("creates the ticket through the full pipeline and stores the trimmed text", async () => {
    const result = await runTool(
      "create_escalation_ticket",
      { ...INPUT, reason: "  Customer asked for a human  " },
      makeCtx({ sessionId: "sess-t3" }),
    );

    expect(result).toMatchObject({ ok: true, attempts: 1, output: { status: "open" } });
    expect(await ticketRows()).toMatchObject([{ reason: "Customer asked for a human" }]);
  });
});

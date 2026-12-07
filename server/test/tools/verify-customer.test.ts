import { VerifyCustomerOutput } from "@looop/shared";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../../src/db/pool";
import { seedDemoData } from "../../src/db/seed";
import { TOOLS } from "../../src/tools/registry";
import { runTool } from "../../src/tools/run-tool";
import { verifyCustomer } from "../../src/tools/verify-customer";
import { truncate } from "../helpers/db";
import { DAY_MS, makeCtx } from "./helpers";

const NO_MATCH = { verified: false, reason: "no_match" };

beforeEach(async () => {
  await truncate();
  await seedDemoData(getDb());
});
afterEach(() => vi.restoreAllMocks());
afterAll(closeDb);

async function verify(email: string, orderId: string) {
  const out = await verifyCustomer.run({ email, orderId }, makeCtx());
  expect(VerifyCustomerOutput.safeParse(out).success, "output matches the shared contract").toBe(true);
  return out;
}

describe("verify_customer", () => {
  it("verifies the right email with an order the customer owns", async () => {
    expect(await verify("ava@example.com", "ORD-5001")).toMatchObject({
      verified: true,
      customerId: "C-1001",
      name: "Ava Chen",
      tier: "pro",
      contractStatus: "active",
    });
  });

  it("returns all of the customer's orders, ordered by id", async () => {
    expect(await verify("ava@example.com", "ORD-5002")).toMatchObject({
      verified: true,
      orders: [
        { id: "ORD-5001", description: expect.any(String), amountCents: 12000 },
        { id: "ORD-5002", description: expect.any(String), amountCents: 48000 },
      ],
    });
  });

  it("reports order dates as ISO 8601, relative to seed time", async () => {
    const out = await verify("ava@example.com", "ORD-5001");
    if (!out.verified) throw new Error("expected a verified customer");
    const tenDaysAgo = Date.now() - 10 * DAY_MS;
    expect(Math.abs(Date.parse(out.orders[0]!.purchasedAt) - tenDaysAgo)).toBeLessThan(60_000);
    expect(out.orders[0]!.purchasedAt).toBe(new Date(out.orders[0]!.purchasedAt).toISOString());
  });

  it("matches the email case-insensitively", async () => {
    expect(await verify("AVA@Example.COM", "ORD-5001")).toMatchObject({ verified: true, customerId: "C-1001" });
  });

  it("does not verify the right email with another customer's order", async () => {
    expect(await verify("ava@example.com", "ORD-5003")).toEqual(NO_MATCH);
  });

  it("gives unknown email, wrong order and unknown order the same reply (no account enumeration)", async () => {
    const unknownEmail = await verify("nobody@example.com", "ORD-5001");
    const wrongOrder = await verify("ava@example.com", "ORD-5003");
    const unknownOrder = await verify("ava@example.com", "ORD-9999");

    expect(unknownEmail).toEqual(NO_MATCH);
    expect(wrongOrder).toEqual(NO_MATCH);
    expect(unknownOrder).toEqual(NO_MATCH);
  });

  it("verifies identity for expired and past-due contracts: eligibility is the refund tool's job", async () => {
    expect(await verify("dev@example.com", "ORD-5006")).toMatchObject({ verified: true, contractStatus: "expired" });
    expect(await verify("emma@example.com", "ORD-5007")).toMatchObject({ verified: true, contractStatus: "past_due" });
  });

  it("treats quotes in the email as data, not SQL", async () => {
    expect(await verify("a'or'1'='1@example.com", "ORD-5001")).toEqual(NO_MATCH);
    const { rows } = await getDb().query("SELECT count(*)::int AS n FROM customers");
    expect(rows[0].n).toBe(6);
  });
});

describe("verify_customer input validation (through runTool)", () => {
  const ok = { email: "ava@example.com", orderId: "ORD-5001" };

  it.each([
    ["an empty email", { ...ok, email: "" }],
    ["a whitespace-only email", { ...ok, email: "   " }],
    ["a string that is not an email", { ...ok, email: "ava" }],
    ["an email longer than 254 characters", { ...ok, email: `${"a".repeat(250)}@example.com` }],
    ["a null email", { ...ok, email: null }],
    ["a lowercase order id", { ...ok, orderId: "ord-5001" }],
    ["an order id with five digits", { ...ok, orderId: "ORD-50011" }],
    ["a missing order id", { email: ok.email }],
    ["an unexpected extra field", { ...ok, customerId: "C-1001" }],
  ])("rejects %s without calling the tool", async (_label, input) => {
    const run = vi.spyOn(TOOLS.verify_customer, "run");

    const result = await runTool("verify_customer", input, makeCtx());

    expect(result).toMatchObject({ ok: false, error: "invalid_input" });
    expect(run).not.toHaveBeenCalled();
  });

  it("returns the verified customer through the full pipeline", async () => {
    const result = await runTool("verify_customer", ok, makeCtx());

    expect(result).toMatchObject({ ok: true, attempts: 1, output: { verified: true, customerId: "C-1001" } });
  });
});

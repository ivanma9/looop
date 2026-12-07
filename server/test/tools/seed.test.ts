import { DemoCustomer } from "@looop/shared";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { DEMO_CUSTOMERS, demoCustomersView } from "../../src/data/customers";
import { TIER_RULES } from "../../src/data/tier-rules";
import { closeDb, getDb } from "../../src/db/pool";
import { seedDemoData } from "../../src/db/seed";
import { truncate } from "../helpers/db";

const DAY_MS = 86_400_000;
const NOW = new Date("2026-12-07T12:00:00.000Z");
const isoDaysAgo = (now: Date, days: number) => new Date(now.getTime() - days * DAY_MS).toISOString();

// The plan's seed table: [orderId, amountCents, daysAgo].
const EXPECTED = [
  { id: "C-1001", name: "Ava Chen", email: "ava@example.com", tier: "pro", contractStatus: "active", orders: [["ORD-5001", 12000, 10], ["ORD-5002", 48000, 5]] },
  { id: "C-1002", name: "Ben Ortiz", email: "ben@example.com", tier: "basic", contractStatus: "active", orders: [["ORD-5003", 3500, 20], ["ORD-5004", 2900, 3]] },
  { id: "C-1003", name: "Chloe Park", email: "chloe@example.com", tier: "enterprise", contractStatus: "active", orders: [["ORD-5005", 90000, 40]] },
  { id: "C-1004", name: "Dev Patel", email: "dev@example.com", tier: "pro", contractStatus: "expired", orders: [["ORD-5006", 9900, 7]] },
  { id: "C-1005", name: "Emma Rossi", email: "emma@example.com", tier: "basic", contractStatus: "past_due", orders: [["ORD-5007", 1900, 2]] },
  { id: "C-1006", name: "Finn Walsh", email: "finn@example.com", tier: "enterprise", contractStatus: "active", orders: [["ORD-5008", 150000, 10]] },
] as const;

afterAll(closeDb);

async function rowCounts() {
  const { rows } = await getDb().query("SELECT (SELECT count(*) FROM customers)::int AS customers, (SELECT count(*) FROM orders)::int AS orders");
  return rows[0];
}

describe("TIER_RULES", () => {
  it("holds the refund cap, refund window and first-response SLA of each tier", () => {
    expect(TIER_RULES).toEqual({
      basic: { refundCapCents: 5000, refundWindowDays: 14, firstResponseSlaHours: 72 },
      pro: { refundCapCents: 20000, refundWindowDays: 30, firstResponseSlaHours: 24 },
      enterprise: { refundCapCents: 100000, refundWindowDays: 60, firstResponseSlaHours: 4 },
    });
  });
});

describe("DEMO_CUSTOMERS", () => {
  it("matches the seed table in the plan", () => {
    const actual = DEMO_CUSTOMERS.map(({ id, name, email, tier, contractStatus, orders }) => ({
      id,
      name,
      email,
      tier,
      contractStatus,
      orders: orders.map((o) => [o.id, o.amountCents, o.daysAgo]),
    }));
    expect(actual).toEqual(EXPECTED.map((c) => ({ ...c, orders: c.orders.map((o) => [...o]) })));
  });

  it("gives every customer a scenario that names one of their orders", () => {
    expect(DEMO_CUSTOMERS).toHaveLength(6);
    for (const c of DEMO_CUSTOMERS) {
      expect(c.orders.some((o) => c.scenario.includes(o.id)), `${c.id}: "${c.scenario}"`).toBe(true);
    }
  });
});

describe("seedDemoData", () => {
  beforeEach(async () => {
    await truncate();
  });

  it("inserts every customer and order, with purchased_at = now - daysAgo", async () => {
    await seedDemoData(getDb(), NOW);

    const customers = await getDb().query("SELECT id, name, email, tier, contract_status FROM customers ORDER BY id");
    expect(customers.rows.map((r) => [r.id, r.name, r.email, r.tier, r.contract_status])).toEqual(
      EXPECTED.map((c) => [c.id, c.name, c.email, c.tier, c.contractStatus]),
    );

    const orders = await getDb().query("SELECT id, customer_id, amount_cents, purchased_at FROM orders ORDER BY id");
    expect(orders.rows.map((r) => [r.id, r.customer_id, r.amount_cents, r.purchased_at.toISOString()])).toEqual(
      EXPECTED.flatMap((c) => c.orders.map(([id, cents, days]) => [id, c.id, cents, isoDaysAgo(NOW, days)])),
    );
  });

  it("is idempotent: a second run keeps one row per id and moves the dates to the new now", async () => {
    await seedDemoData(getDb(), NOW);
    const later = new Date(NOW.getTime() + 3 * DAY_MS);
    await seedDemoData(getDb(), later);

    expect(await rowCounts()).toEqual({ customers: 6, orders: 8 });
    const { rows } = await getDb().query("SELECT purchased_at FROM orders WHERE id = 'ORD-5001'");
    expect(rows[0].purchased_at.toISOString()).toBe(isoDaysAgo(later, 10));
  });

  it("restores rows that were edited since the last seed", async () => {
    await seedDemoData(getDb(), NOW);
    await getDb().query("UPDATE customers SET tier = 'basic', contract_status = 'expired' WHERE id = 'C-1001'");
    await seedDemoData(getDb(), NOW);

    const { rows } = await getDb().query("SELECT tier, contract_status FROM customers WHERE id = 'C-1001'");
    expect(rows[0]).toEqual({ tier: "pro", contract_status: "active" });
  });

  it("never deletes: refunds survive a re-seed", async () => {
    await seedDemoData(getDb(), NOW);
    expect(await rowCounts()).toEqual({ customers: 6, orders: 8 });
    await getDb().query(
      "INSERT INTO refunds (id, order_id, customer_id, amount_cents, reason, idempotency_key) VALUES ('R-00000001', 'ORD-5001', 'C-1001', 12000, 'test', 's:ORD-5001')",
    );
    await seedDemoData(getDb(), NOW);

    const { rows } = await getDb().query("SELECT id FROM refunds");
    expect(rows).toEqual([{ id: "R-00000001" }]);
  });
});

describe("demoCustomersView", () => {
  it("returns DemoCustomer rows whose order dates are relative to now", () => {
    const view = demoCustomersView(NOW);

    expect(view).toHaveLength(6);
    for (const c of view) expect(DemoCustomer.safeParse(c).success, c.email).toBe(true);
    expect(view.map((c) => c.email)).toEqual(EXPECTED.map((c) => c.email));
    expect(view[0]!.orders.map((o) => [o.id, o.amountCents, o.purchasedAt])).toEqual([
      ["ORD-5001", 12000, isoDaysAgo(NOW, 10)],
      ["ORD-5002", 48000, isoDaysAgo(NOW, 5)],
    ]);
  });

  it("describes what each customer is good for demoing", () => {
    const view = demoCustomersView(NOW);

    expect(view[0]!.scenario).toBe("Pro, active: refund within cap (ORD-5001) or over cap (ORD-5002)");
    for (const c of view) expect(c.scenario.length, c.email).toBeGreaterThan(20);
  });
});

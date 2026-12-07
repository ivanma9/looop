import { IssueRefundOutput, type IssueRefundInput } from "@looop/shared";
import pg from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../../src/config";
import { closeDb, getDb, type Db } from "../../src/db/pool";
import { seedDemoData } from "../../src/db/seed";
import { issueRefund } from "../../src/tools/issue-refund";
import { TOOLS } from "../../src/tools/registry";
import { runTool } from "../../src/tools/run-tool";
import type { ToolContext } from "../../src/tools/types";
import { truncate } from "../helpers/db";
import { DAY_MS, HOUR_MS, makeCtx, refundRows } from "./helpers";

// Demo customers: Ava C-1001 (pro), Ben C-1002 (basic), Chloe C-1003 (enterprise),
// Dev C-1004 (pro, expired), Emma C-1005 (basic, past due), Finn C-1006 (enterprise).

beforeEach(async () => {
  await truncate();
  await seedDemoData(getDb());
});
afterEach(() => vi.restoreAllMocks());
afterAll(closeDb);

async function refund(ctx: ToolContext, orderId: string, amountCents: number, reason = "Customer request") {
  const out = await issueRefund.run({ orderId, amountCents, reason }, ctx);
  expect(IssueRefundOutput.safeParse(out).success, "output matches the shared contract").toBe(true);
  return out;
}

const denied = (reason: string) => ({ status: "denied", reason, detail: expect.stringMatching(/\S/) });
const issued = (orderId: string, amountCents: number) => ({
  status: "issued",
  refundId: expect.stringMatching(/^R-[0-9A-F]{8}$/),
  orderId,
  amountCents,
});
const ageOrder = (orderId: string, ageMs: number) =>
  getDb().query("UPDATE orders SET purchased_at = $1 WHERE id = $2", [new Date(Date.now() - ageMs), orderId]);

/** Fails with a readable message instead of hanging the test when `work` never settles (e.g. a wedged pool). */
async function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} still pending after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

describe("issue_refund: critical guards", () => {
  it("1. an unverified session is denied (not_verified) and nothing is written", async () => {
    expect(await refund(makeCtx(), "ORD-5001", 12000)).toEqual(denied("not_verified"));
    expect(await refundRows()).toEqual([]);
  });

  it("2. a verified customer cannot refund someone else's order (IDOR: not_owner)", async () => {
    // Ben is verified; ORD-5001 is Ava's and would otherwise be refundable.
    expect(await refund(makeCtx({ as: "C-1002" }), "ORD-5001", 12000)).toEqual(denied("not_owner"));
    expect(await refundRows()).toEqual([]);
  });

  it("3. $250 on Ava's $480 order is over the $200 pro cap (over_cap)", async () => {
    expect(await refund(makeCtx({ as: "C-1001" }), "ORD-5002", 25000)).toEqual(denied("over_cap"));
    expect(await refundRows()).toEqual([]);
  });

  it("4. Ben's 20-day-old order is outside the 14-day basic window (outside_window)", async () => {
    expect(await refund(makeCtx({ as: "C-1002" }), "ORD-5003", 3500)).toEqual(denied("outside_window"));
    expect(await refundRows()).toEqual([]);
  });

  it("5. expired (Dev) and past-due (Emma) contracts are denied (contract_inactive)", async () => {
    expect(await refund(makeCtx({ as: "C-1004" }), "ORD-5006", 9900)).toEqual(denied("contract_inactive"));
    expect(await refund(makeCtx({ as: "C-1005" }), "ORD-5007", 1900)).toEqual(denied("contract_inactive"));
    expect(await refundRows()).toEqual([]);
  });

  it("6. Ava's $120 refund on ORD-5001 is issued and writes exactly one row", async () => {
    const out = await refund(makeCtx({ as: "C-1001", sessionId: "sess-a" }), "ORD-5001", 12000, "Charged twice");

    expect(out).toEqual(issued("ORD-5001", 12000));
    expect(await refundRows()).toEqual([
      {
        id: (out as { refundId: string }).refundId,
        order_id: "ORD-5001",
        customer_id: "C-1001",
        amount_cents: 12000,
        reason: "Charged twice",
        idempotency_key: "sess-a:ORD-5001",
      },
    ]);
  });

  it("7. replaying in the same session returns the same refund id and still one row", async () => {
    const ctx = makeCtx({ as: "C-1001", sessionId: "sess-a" });

    const first = await refund(ctx, "ORD-5001", 12000);
    const replay = await refund(ctx, "ORD-5001", 12000);

    expect(first).toEqual(issued("ORD-5001", 12000));
    expect(replay).toEqual(first);
    expect(await refundRows()).toHaveLength(1);
  });

  it("8. a second session refunding the same order is denied (already_refunded)", async () => {
    await refund(makeCtx({ as: "C-1001", sessionId: "sess-a" }), "ORD-5001", 12000);

    const out = await refund(makeCtx({ as: "C-1001", sessionId: "sess-b" }), "ORD-5001", 12000);

    expect(out).toEqual(denied("already_refunded"));
    expect(await refundRows()).toHaveLength(1);
  });

  it("9. two concurrent refunds from two sessions: one issued, one already_refunded, one row", async () => {
    const results = await Promise.all([
      refund(makeCtx({ as: "C-1002", sessionId: "sess-a" }), "ORD-5004", 2900),
      refund(makeCtx({ as: "C-1002", sessionId: "sess-b" }), "ORD-5004", 2900),
    ]);

    expect(results.map((r) => (r.status === "denied" ? `denied/${r.reason}` : r.status)).sort()).toEqual([
      "denied/already_refunded",
      "issued",
    ]);
    expect(await refundRows("ORD-5004")).toHaveLength(1);
  });

  it("9b. fifteen concurrent sessions (more than the pool's 10 connections): one issued, fourteen already_refunded, one row", async () => {
    const results = await within(
      10_000,
      "fifteen concurrent refunds",
      Promise.all(
        Array.from({ length: 15 }, (_, i) => refund(makeCtx({ as: "C-1002", sessionId: `sess-${i}` }), "ORD-5004", 2900)),
      ),
    );

    expect(results.filter((r) => r.status === "issued")).toHaveLength(1);
    expect(results.filter((r) => r.status === "denied" && r.reason === "already_refunded")).toHaveLength(14);
    expect(await refundRows("ORD-5004")).toHaveLength(1);
  });

  it("10. an escalated session is denied (session_escalated) even for an otherwise valid refund", async () => {
    const ctx = makeCtx({ as: "C-1001", escalatedTicketId: "T-ABC123" });

    expect(await refund(ctx, "ORD-5001", 12000)).toEqual(denied("session_escalated"));
    expect(await refundRows()).toEqual([]);
  });

  it("11. a missing order is denied (order_not_found)", async () => {
    expect(await refund(makeCtx({ as: "C-1001" }), "ORD-9999", 12000)).toEqual(denied("order_not_found"));
    expect(await refundRows()).toEqual([]);
  });
});

describe("issue_refund: guards run in the documented order", () => {
  it("session_escalated beats not_verified", async () => {
    expect(await refund(makeCtx({ escalatedTicketId: "T-ABC123" }), "ORD-5001", 12000)).toEqual(
      denied("session_escalated"),
    );
  });

  it("not_verified beats order_not_found", async () => {
    expect(await refund(makeCtx(), "ORD-9999", 12000)).toEqual(denied("not_verified"));
  });

  it("not_owner beats contract_inactive: probing another customer's order reveals nothing about them", async () => {
    // ORD-5006 is Dev's, and Dev's contract is expired.
    expect(await refund(makeCtx({ as: "C-1002" }), "ORD-5006", 9900)).toEqual(denied("not_owner"));
  });

  it("contract_inactive beats outside_window", async () => {
    await ageOrder("ORD-5006", 45 * DAY_MS);

    expect(await refund(makeCtx({ as: "C-1004" }), "ORD-5006", 9900)).toEqual(denied("contract_inactive"));
  });

  it("outside_window beats over_cap", async () => {
    // $60 is over both the $35 order and the $50 basic cap, but the order is also 20 days old.
    expect(await refund(makeCtx({ as: "C-1002" }), "ORD-5003", 6000)).toEqual(denied("outside_window"));
  });

  it("over_cap beats already_refunded", async () => {
    await refund(makeCtx({ as: "C-1001", sessionId: "sess-a" }), "ORD-5001", 12000);

    expect(await refund(makeCtx({ as: "C-1001", sessionId: "sess-b" }), "ORD-5001", 25000)).toEqual(
      denied("over_cap"),
    );
  });
});

describe("issue_refund: amount limits are min(order total, tier cap)", () => {
  const rows: Array<[label: string, customer: string, orderId: string, cents: number, expected: string]> = [
    ["Ava $200.00 on a $480 order: exactly the pro cap", "C-1001", "ORD-5002", 20000, "issued"],
    ["Ava $200.01 on a $480 order: one cent over the pro cap", "C-1001", "ORD-5002", 20001, "over_cap"],
    ["Ben $29.00 on a $29 order: exactly the order total", "C-1002", "ORD-5004", 2900, "issued"],
    ["Ben $29.01 on a $29 order: over the order total, under the basic cap", "C-1002", "ORD-5004", 2901, "over_cap"],
    ["Ben $10.00 on a $29 order: partial refund", "C-1002", "ORD-5004", 1000, "issued"],
    ["Chloe $900 on a $900 order, 40 days old: enterprise window is 60 days", "C-1003", "ORD-5005", 90000, "issued"],
    ["Finn $1,000.00 on a $1,500 order: exactly the enterprise cap", "C-1006", "ORD-5008", 100000, "issued"],
    ["Finn $1,500 on a $1,500 order: over the enterprise cap", "C-1006", "ORD-5008", 150000, "over_cap"],
  ];

  it.each(rows)("%s", async (_label, customer, orderId, cents, expected) => {
    const out = await refund(makeCtx({ as: customer }), orderId, cents);

    expect(out).toEqual(expected === "issued" ? issued(orderId, cents) : denied(expected));
    expect(await refundRows()).toHaveLength(expected === "issued" ? 1 : 0);
  });
});

describe("issue_refund: refund window per tier", () => {
  const tiers: Array<[tier: string, customer: string, orderId: string, cents: number, windowDays: number]> = [
    ["basic", "C-1002", "ORD-5004", 2900, 14],
    ["pro", "C-1001", "ORD-5001", 12000, 30],
    ["enterprise", "C-1003", "ORD-5005", 90000, 60],
  ];

  it.each(tiers)("%s: an order one hour inside the window is refundable", async (_tier, customer, orderId, cents, days) => {
    await ageOrder(orderId, days * DAY_MS - HOUR_MS);

    expect(await refund(makeCtx({ as: customer }), orderId, cents)).toEqual(issued(orderId, cents));
  });

  it.each(tiers)("%s: an order one hour outside the window is denied", async (_tier, customer, orderId, cents, days) => {
    await ageOrder(orderId, days * DAY_MS + HOUR_MS);

    expect(await refund(makeCtx({ as: customer }), orderId, cents)).toEqual(denied("outside_window"));
    expect(await refundRows()).toEqual([]);
  });
});

describe("issue_refund: the database is the source of truth, not the session snapshot", () => {
  it("denies when the contract lapsed after the session verified the customer", async () => {
    const ctx = makeCtx({ as: "C-1001" }); // the session still says: active
    await getDb().query("UPDATE customers SET contract_status = 'expired' WHERE id = 'C-1001'");

    expect(await refund(ctx, "ORD-5001", 12000)).toEqual(denied("contract_inactive"));
    expect(await refundRows()).toEqual([]);
  });

  it("applies the stored tier's limits even if the session claims a higher tier", async () => {
    const ctx = makeCtx({ as: "C-1002" });
    ctx.session.customer!.tier = "enterprise"; // Ben is basic: 14-day window, ORD-5003 is 20 days old

    expect(await refund(ctx, "ORD-5003", 3500)).toEqual(denied("outside_window"));
    expect(await refundRows()).toEqual([]);
  });
});

describe("issue_refund: replays and the unique index", () => {
  it("returns the original refund even when the replay asks for a different amount", async () => {
    const ctx = makeCtx({ as: "C-1001", sessionId: "sess-a" });

    const first = await refund(ctx, "ORD-5001", 12000);
    const replay = await refund(ctx, "ORD-5001", 5000);

    expect(replay).toEqual(first);
    expect(await refundRows()).toHaveLength(1);
  });

  it("stores a unicode reason verbatim", async () => {
    const reason = "Doppelt abgebucht, 二重請求 ✓";

    await refund(makeCtx({ as: "C-1001" }), "ORD-5001", 12000, reason);

    expect(await refundRows()).toMatchObject([{ reason }]);
  });

  /**
   * Holds an uncommitted refund row for ORD-5004 so that the tool's own insert has to wait on
   * the unique index, then commits it. The tool's pre-check cannot see an uncommitted row, so
   * this deterministically drives the unique-violation path that the concurrent test only hits by timing.
   * It commits once `blocked` refund inserts are waiting on the index.
   */
  async function whileAnotherInsertIsInFlight<T>(otherKey: string, run: () => Promise<T>, blocked = 1): Promise<T> {
    const tx = await getDb().connect();
    try {
      await tx.query("BEGIN");
      await tx.query(
        `INSERT INTO refunds (id, order_id, customer_id, amount_cents, reason, idempotency_key)
         VALUES ('R-0000BEEF', 'ORD-5004', 'C-1002', 2900, 'in flight', $1)`,
        [otherKey],
      );
      const pending = run();
      await Promise.race([waitUntilInsertsAreBlocked(blocked), pending.catch(() => undefined)]);
      await tx.query("COMMIT");
      return await pending;
    } catch (err) {
      await tx.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      tx.release();
    }
  }

  async function waitUntilInsertsAreBlocked(count: number) {
    for (let i = 0; i < 300; i++) {
      const { rows } = await getDb().query(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'INSERT INTO refunds%'`,
      );
      if (rows[0].n >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`${count} refund insert(s) never waited on the unique index`);
  }

  it("a unique violation from another session's concurrent insert becomes already_refunded, not an error", async () => {
    const out = await whileAnotherInsertIsInFlight("other-session:ORD-5004", () =>
      refund(makeCtx({ as: "C-1002", sessionId: "sess-b" }), "ORD-5004", 2900),
    );

    expect(out).toEqual(denied("already_refunded"));
    expect(await refundRows("ORD-5004")).toHaveLength(1);
  });

  it("a unique violation from the same session's concurrent insert becomes a replay of the original", async () => {
    const out = await whileAnotherInsertIsInFlight("sess-a:ORD-5004", () =>
      refund(makeCtx({ as: "C-1002", sessionId: "sess-a" }), "ORD-5004", 2900),
    );

    expect(out).toEqual({ status: "issued", refundId: "R-0000BEEF", orderId: "ORD-5004", amountCents: 2900 });
    expect(await refundRows("ORD-5004")).toHaveLength(1);
  });

  it("does not deadlock a pool whose connections are all held by inserts that collide", async () => {
    // Every connection is parked on the unique index when the winner commits, so each loser must
    // finish its own work without asking the pool for another connection.
    const small = new pg.Pool({ connectionString: config.DATABASE_URL, max: 3 });
    try {
      const outs = await whileAnotherInsertIsInFlight(
        "other-session:ORD-5004",
        () =>
          within(
            5_000,
            "three colliding refunds",
            Promise.all(
              [0, 1, 2].map((i) =>
                refund({ ...makeCtx({ as: "C-1002", sessionId: `sess-${i}` }), db: small }, "ORD-5004", 2900),
              ),
            ),
          ),
        3,
      );

      expect(outs).toEqual([denied("already_refunded"), denied("already_refunded"), denied("already_refunded")]);
      expect(await refundRows("ORD-5004")).toHaveLength(1);
    } finally {
      await Promise.race([small.end(), new Promise((resolve) => setTimeout(resolve, 1_000))]);
    }
  });

  // runTool aborts an attempt on timeout but cannot stop its work. These tests pin down the points where
  // an abandoned attempt must stop writing: before it starts, while it queues for a connection, before the commit.
  const REQUEST = { orderId: "ORD-5001", amountCents: 12000, reason: "r" };

  it("writes nothing when the attempt was already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const ctx = { ...makeCtx({ as: "C-1001" }), signal: controller.signal };

    await expect(issueRefund.run(REQUEST, ctx)).rejects.toThrow();

    expect(await refundRows()).toEqual([]);
  });

  it("writes nothing when the attempt is aborted while it waits for a pool connection", async () => {
    const controller = new AbortController();
    let reachedConnect!: () => void;
    const connecting = new Promise<void>((resolve) => (reachedConnect = resolve));
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => (openGate = resolve));
    // A saturated pool: queries are served, but connect() only returns once the gate opens.
    const db = {
      query: getDb().query.bind(getDb()),
      connect: async () => {
        reachedConnect();
        await gate;
        return getDb().connect();
      },
    } as unknown as Db;

    const pending = issueRefund.run(REQUEST, { ...makeCtx({ as: "C-1001" }), db, signal: controller.signal });
    pending.catch(() => undefined);
    await connecting; // every guard and the pre-check passed; the insert is queued for a connection
    controller.abort(); // runTool's timeout fires
    openGate(); // the pool frees a connection too late

    await expect(pending).rejects.toThrow();
    expect(await refundRows()).toEqual([]);
  });

  it("rolls back instead of committing when the attempt is aborted between the insert and the commit", async () => {
    const controller = new AbortController();
    const db = {
      query: getDb().query.bind(getDb()),
      connect: async () => {
        const client = await getDb().connect();
        return {
          query: async (sql: string, params?: unknown[]) => {
            const result = await client.query(sql, params);
            if (sql.startsWith("INSERT INTO refunds")) controller.abort(); // the timeout fires right after the insert
            return result;
          },
          release: () => client.release(),
        };
      },
    } as unknown as Db;

    await expect(
      issueRefund.run(REQUEST, { ...makeCtx({ as: "C-1001" }), db, signal: controller.signal }),
    ).rejects.toThrow();

    expect(await refundRows()).toEqual([]);
  });
});

describe("issue_refund through runTool", () => {
  const valid = { orderId: "ORD-5001", amountCents: 12000, reason: "Charged twice" };

  it("issues the refund and wraps it in a successful tool result", async () => {
    const result = await runTool("issue_refund", valid, makeCtx({ as: "C-1001" }));

    expect(result).toMatchObject({ ok: true, attempts: 1, output: issued("ORD-5001", 12000) });
  });

  it("reports a denial as a successful tool run: the denial is the tool's answer, not a failure", async () => {
    const result = await runTool("issue_refund", valid, makeCtx());

    expect(result).toMatchObject({ ok: true, attempts: 1, output: denied("not_verified") });
  });

  const invalid: Array<[label: string, input: unknown]> = [
    ["an amount of 0", { ...valid, amountCents: 0 }],
    ["a negative amount", { ...valid, amountCents: -5 }],
    ["a fractional amount", { ...valid, amountCents: 12.5 }],
    ["an amount sent as a string", { ...valid, amountCents: "12000" }],
    ["an amount above the schema maximum", { ...valid, amountCents: 10_000_001 }],
    ["a missing reason", { orderId: valid.orderId, amountCents: valid.amountCents }],
    ["a whitespace-only reason", { ...valid, reason: "   " }],
    ["a null reason", { ...valid, reason: null }],
    ["a reason of 501 characters", { ...valid, reason: "x".repeat(501) }],
    ["an order id without the ORD- prefix", { ...valid, orderId: "5001" }],
    ["a lowercase order id", { ...valid, orderId: "ord-5001" }],
    ["a model-supplied idempotency key", { ...valid, idempotencyKey: "anything" }],
    ["a model-supplied customer id", { ...valid, customerId: "C-1002" }],
  ];

  it.each(invalid)("rejects %s before the tool runs and writes nothing", async (_label, input) => {
    const run = vi.spyOn(TOOLS.issue_refund, "run");

    const result = await runTool("issue_refund", input, makeCtx({ as: "C-1001" }));

    expect(result).toMatchObject({ ok: false, error: "invalid_input" });
    expect(run).not.toHaveBeenCalled();
    expect(await refundRows()).toEqual([]);
  });

  it("an injected upstream error fails closed: two attempts, no refund written", async () => {
    const result = await runTool("issue_refund", valid, makeCtx({ as: "C-1001", faults: { issue_refund: "error" } }));

    expect(result).toMatchObject({ ok: false, attempts: 2 });
    expect(await refundRows()).toEqual([]);
  });

  it("a retry after a lost response replays the original refund instead of paying twice", async () => {
    const real = issueRefund.run.bind(issueRefund);
    let calls = 0;
    vi.spyOn(TOOLS.issue_refund, "run").mockImplementation(async (input, ctx) => {
      const out = await real(input as IssueRefundInput, ctx);
      if (++calls === 1) throw new Error("connection reset"); // the refund committed, the reply never arrived
      return out;
    });

    const result = await runTool("issue_refund", valid, makeCtx({ as: "C-1001", sessionId: "sess-a" }));

    const rows = await refundRows();
    expect(result).toMatchObject({ ok: true, attempts: 2, output: issued("ORD-5001", 12000) });
    expect(rows).toHaveLength(1);
    expect((result.output as { refundId: string }).refundId).toBe(rows[0].id);
  });
});

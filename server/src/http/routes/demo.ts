import type { FastifyInstance } from "fastify";
import { demoCustomersView } from "../../data/customers";
import type { Db } from "../../db/pool";
import { seedDemoData } from "../../db/seed";

export function demoRoutes(app: FastifyInstance, opts: { db: Db; clock: { now: Date }; resetsPerMinute: number }) {
  app.get("/api/demo/customers", async () => demoCustomersView(opts.clock.now));

  // Unauthenticated by design: this is a public demo, and the reset only touches fake refunds and tickets.
  // The rate limit is the only guard; put it behind auth before this holds real data.
  app.post(
    "/api/demo/reset",
    { config: { rateLimit: { max: opts.resetsPerMinute, timeWindow: "1 minute" } } },
    async () => {
      await opts.db.query("TRUNCATE refunds, tickets");
      // The tickets are gone, so sessions must forget them (and the abuse counters and notes tied to the old run).
      await opts.db.query(
        `UPDATE sessions SET state = (state - 'retractedAnswer' - 'uncheckedAnswer' - 'verifyNoMatch' - 'interruptedAnswer') || '{"escalatedTicketId": null}'::jsonb`,
      );
      opts.clock.now = new Date();
      await seedDemoData(opts.db, opts.clock.now);
      return { ok: true };
    },
  );
}

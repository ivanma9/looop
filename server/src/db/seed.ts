import { fileURLToPath } from "node:url";
import { DEMO_CUSTOMERS, purchasedAt } from "../data/customers";
import { closeDb, getDb, type Db } from "./pool";

/**
 * Upserts the demo customers and orders by id and never deletes, so it is safe to run on every
 * start. Order dates are relative to `now`, so re-seeding refreshes them.
 */
export async function seedDemoData(db: Db, now = new Date()): Promise<void> {
  for (const c of DEMO_CUSTOMERS) {
    await db.query(
      `INSERT INTO customers (id, name, email, tier, contract_status) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name, email = EXCLUDED.email, tier = EXCLUDED.tier, contract_status = EXCLUDED.contract_status`,
      [c.id, c.name, c.email, c.tier, c.contractStatus],
    );
    for (const o of c.orders) {
      await db.query(
        `INSERT INTO orders (id, customer_id, description, amount_cents, purchased_at) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO UPDATE SET
           customer_id = EXCLUDED.customer_id, description = EXCLUDED.description,
           amount_cents = EXCLUDED.amount_cents, purchased_at = EXCLUDED.purchased_at`,
        [o.id, c.id, o.description, o.amountCents, purchasedAt(now, o.daysAgo)],
      );
    }
  }
}

// CLI: `npm run db:seed`
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  seedDemoData(getDb())
    .then(() => console.log(`seeded ${DEMO_CUSTOMERS.length} demo customers`))
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(closeDb);
}

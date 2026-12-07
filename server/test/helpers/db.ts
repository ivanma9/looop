import { getDb } from "../../src/db/pool";

/** Tables holding per-test state. `chunks` is left alone (RAG tests ingest their own). */
export const STATE_TABLES = ["refunds", "tickets", "sessions", "orders", "customers"] as const;

export async function truncate(tables: readonly string[] = STATE_TABLES): Promise<void> {
  await getDb().query(`TRUNCATE ${tables.join(", ")} CASCADE`);
}

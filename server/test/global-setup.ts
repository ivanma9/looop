import pg from "pg";
import { migrate } from "../src/db/migrate";

const TEST_DATABASE_URL = "postgres://postgres:postgres@localhost:5433/support_test";

/** Applies the schema to the test database once per `vitest run`. Needs `docker compose up -d`. */
export default async function setup(): Promise<void> {
  const pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  try {
    await migrate(pool);
  } finally {
    await pool.end();
  }
}

import pg from "pg";
import { config } from "../config";

export type Db = pg.Pool;

let pool: pg.Pool | undefined;

export function getDb(): Db {
  // A connection wait longer than 5 s means something is wedged: fail fast instead of hanging a turn.
  pool ??= new pg.Pool({ connectionString: config.DATABASE_URL, max: 10, connectionTimeoutMillis: 5000 });
  return pool;
}

export async function closeDb(): Promise<void> {
  await pool?.end();
  pool = undefined;
}

/** pgvector literal for a query parameter: `$1::vector`. */
export function toVector(values: number[]): string {
  return `[${values.join(",")}]`;
}

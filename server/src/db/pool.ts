import pg from "pg";
import { config } from "../config";

export type Db = pg.Pool;

let pool: pg.Pool | undefined;

export function getDb(): Db {
  pool ??= new pg.Pool({ connectionString: config.DATABASE_URL, max: 10 });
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

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { closeDb, getDb, type Db } from "./pool";

export async function migrate(db: Db): Promise<void> {
  const sql = await readFile(new URL("./schema.sql", import.meta.url), "utf8");
  await db.query(sql);
}

// CLI: `npm run db:migrate`
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  migrate(getDb())
    .then(() => console.log("schema applied"))
    .finally(closeDb);
}

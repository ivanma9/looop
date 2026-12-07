import { config } from "./config";
import { closeDb, getDb } from "./db/pool";
import { migrate } from "./db/migrate";
import { seedDemoData } from "./db/seed";
import { buildApp } from "./http/app";
import { createGroundingChecker, createModelClient } from "./llm";
import { getEmbedder } from "./rag/embedder";
import { ingestPolicies } from "./rag/ingest";
import { createRetriever } from "./rag/retriever";

async function main() {
  const db = getDb();
  await migrate(db);
  const now = new Date();
  await seedDemoData(db, now);
  const embedder = getEmbedder();
  console.log("ingested policies", await ingestPolicies(db, embedder));
  await embedder.embed(["warm up"]); // load the model now, not during the first customer's turn

  const model = createModelClient();
  const app = await buildApp({
    db,
    model,
    grounding: createGroundingChecker(),
    retriever: createRetriever(db, embedder),
    seededAt: now,
  });

  const stop = async () => {
    await app.close();
    await closeDb();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  await app.listen({ port: config.PORT, host: "0.0.0.0" });
  console.log(`support agent on :${config.PORT} (model: ${model.model}${model.mocked ? ", mocked" : ""}, latency: ${config.LATENCY_PROFILE})`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

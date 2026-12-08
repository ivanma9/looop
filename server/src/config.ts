import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { z } from "zod";

const SERVER_DIR = fileURLToPath(new URL("..", import.meta.url));
const ROOT_ENV = fileURLToPath(new URL("../../.env", import.meta.url));

// Load the repo-root .env without overriding variables that are already set (tests set their own).
if (existsSync(ROOT_ENV)) {
  for (const [key, value] of Object.entries(parseEnv(readFileSync(ROOT_ENV, "utf8")))) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

const optionalSecret = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() ? v.trim() : undefined));

const Env = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(8787),
  DATABASE_URL: z.string().default("postgres://postgres:postgres@localhost:5433/support"),
  WEB_ORIGIN: z.string().default("http://localhost:3000"),
  ANTHROPIC_API_KEY: optionalSecret,
  CLAUDE_MODEL: z.string().default("claude-sonnet-5-5"),
  CLAUDE_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
  OPENAI_API_KEY: optionalSecret,
  REALTIME_MODEL: z.string().default("gpt-realtime-2.1"),
  LATENCY_PROFILE: z.enum(["realistic", "off"]).default("realistic"),
  DAILY_TOKEN_BUDGET: z.coerce.number().int().positive().default(2_000_000),
  /** Reverse-proxy hops to trust for the client IP (X-Forwarded-For); 0 = off. */
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  MODEL_CACHE_DIR: z.string().default(`${SERVER_DIR}.cache/models`),
});

export const config = Env.parse(process.env);
export type Config = typeof config;

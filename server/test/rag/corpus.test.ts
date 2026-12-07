import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TIER_RULES } from "../../src/data/tier-rules";
import { chunkDocument } from "../../src/rag/chunker";

const DIR = new URL("../../src/data/policies/", import.meta.url);
const files = readdirSync(DIR).filter((f) => f.endsWith(".md"));
const chunks = files.flatMap((f) => chunkDocument(f.slice(0, -3), readFileSync(new URL(f, DIR), "utf8")));
const content = (id: string) => chunks.find((c) => c.id === id)?.content ?? "";
const dollars = (cents: number) => `$${(cents / 100).toLocaleString("en-US")}`;
const plan = (tier: string) => tier[0]!.toUpperCase() + tier.slice(1);
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

describe("policy corpus", () => {
  it("has 8-10 documents that chunk cleanly, with unique ids and no leftover tag comments", () => {
    expect(files.length).toBeGreaterThanOrEqual(8);
    expect(files.length).toBeLessThanOrEqual(10);
    expect(new Set(chunks.map((c) => c.id)).size).toBe(chunks.length);
    expect(new Set(chunks.map((c) => c.docType))).toEqual(new Set(["policy", "troubleshooting"]));
    expect(chunks.filter((c) => c.content.includes("<!--"))).toEqual([]);
  });

  it("has an enterprise-only section, a markdown table and a section long enough to be split", () => {
    expect(chunks.some((c) => c.tiers.length === 1 && c.tiers[0] === "enterprise")).toBe(true);
    expect(chunks.some((c) => /^\|.*\|$/m.test(c.content))).toBe(true);
    expect(chunks.some((c) => c.id.endsWith("-1"))).toBe(true);
  });

  // tier-rules.ts is the source of truth the tools enforce; the docs must quote the same numbers.
  it.each(Object.entries(TIER_RULES))("%s refund window and cap agree with the tier rules", (tier, rules) => {
    const window = `${rules.refundWindowDays} days`;
    const cap = dollars(rules.refundCapCents);
    const section = content(`refund-policy#refunds-${tier}-0`);
    expect(section).toContain(window);
    expect(section).toContain(`${cap} `);
    expect(content("refund-policy#refund-limits-at-a-glance-0")).toMatch(
      new RegExp(`\\| ${plan(tier)}\\s+\\| ${window} from purchase\\s+\\| ${escapeRegExp(cap)}\\s+\\|`),
    );
  });

  it.each(Object.entries(TIER_RULES))("%s first-response SLA agrees with the tier rules", (tier, rules) => {
    expect(content("support-slas#first-response-times-0")).toMatch(
      new RegExp(`\\| ${plan(tier)}\\s+\\| ${rules.firstResponseSlaHours} hours\\s+\\|`),
    );
  });

  it("states the refund eligibility rules", () => {
    const rules = content("refund-policy#refunds-0") + content("refund-policy#who-is-eligible-for-a-refund-0");
    expect(rules).toMatch(/contract is active/);
    expect(rules).toMatch(/can be refunded once/);
    expect(content("refund-policy#requests-above-the-refund-cap-0")).toMatch(/escalated to a human/);
  });
});

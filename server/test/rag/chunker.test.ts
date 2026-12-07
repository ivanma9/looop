import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { chunkDocument } from "../../src/rag/chunker";

const doc = (body: string, title = "Refund Policy", type = "policy") =>
  `---\ntitle: ${title}\ntype: ${type}\n---\n\n${body}`;

/** Longest suffix of chunk `a` that is a prefix of chunk `b`'s body (header excluded). */
function sharedChars(a: string, b: string): number {
  const body = b.slice(b.indexOf("\n\n") + 2);
  for (let k = Math.min(a.length, body.length); k > 0; k--) if (a.endsWith(body.slice(0, k))) return k;
  return 0;
}

describe("chunkDocument", () => {
  it("names H2 sections 'Refunds' and H3 sections 'Refunds › Pro'", () => {
    const chunks = chunkDocument(
      "refunds",
      doc("## Refunds\n\nRefunds go to the original card.\n\n### Pro\n\nPro customers get 30 days."),
    );
    expect(chunks.map((c) => c.section)).toEqual(["Refunds", "Refunds › Pro"]);
  });

  it("starts every chunk with '{docTitle} › {section}' and a blank line", () => {
    const chunks = chunkDocument("refunds", doc("## Refunds\n\nRefunds go to the original card."));
    expect(chunks[0]?.content ?? "").toMatch(/^Refund Policy › Refunds\n\nRefunds go to/);
  });

  it("keeps a 12-row table in one chunk even when it is longer than 900 chars", () => {
    const rows = Array.from({ length: 12 }, (_, i) => `| Region ${i + 1} | ${"x".repeat(60)} | ${i + 1}00 |`);
    const table = ["| Region | Notes | Limit |", "| --- | --- | --- |", ...rows].join("\n");
    expect(table.length).toBeGreaterThan(900);

    for (const body of [table, `The limits per region are listed below.\n\n${table}`]) {
      const chunks = chunkDocument("limits", doc(`## Limits\n\n${body}`));
      expect(chunks).toHaveLength(1);
      for (const row of rows) expect(chunks[0]?.content).toContain(row);
    }
  });

  it("splits a long prose section into chunks of at most 900 chars that overlap by 100+ chars", () => {
    const paragraph = (p: number) =>
      Array.from(
        { length: 5 },
        (_, s) => `Step ${p}.${s + 1} explains one more detail of how invoices are generated and sent.`,
      ).join(" ");
    const chunks = chunkDocument("billing", doc(`## Invoices\n\n${[1, 2, 3, 4].map(paragraph).join("\n\n")}`));

    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const c of chunks) expect(c.content.length).toBeLessThanOrEqual(900);
    for (let i = 1; i < chunks.length; i++) {
      expect(sharedChars(chunks[i - 1]!.content, chunks[i]!.content)).toBeGreaterThanOrEqual(100);
    }
    // Nothing is lost: every sentence appears in at least one chunk.
    const all = chunks.map((c) => c.content).join("\n");
    for (let p = 1; p <= 4; p++) for (let s = 1; s <= 5; s++) expect(all).toContain(`Step ${p}.${s} explains`);
  });

  it("reads <!-- tiers: ... --> after a heading; untagged sections apply to all tiers", () => {
    const chunks = chunkDocument(
      "support",
      doc(
        [
          "## Hotline\n<!-- tiers: enterprise -->\n\nCall the dedicated line.",
          "## Priority queue\n<!-- tiers: pro, enterprise -->\n\nYou skip the line.",
          "## Email\n\nWrite to support.",
        ].join("\n\n"),
        "Support SLAs",
      ),
    );
    expect(chunks.map((c) => c.tiers)).toEqual([["enterprise"], ["pro", "enterprise"], ["all"]]);
    expect(chunks.some((c) => c.content.includes("tiers:"))).toBe(false); // the tag is not embedded
  });

  it("lets an H3 inherit its H2's tiers unless it has its own tag", () => {
    const chunks = chunkDocument(
      "security",
      doc(
        [
          "## SSO\n<!-- tiers: enterprise -->\n\nSSO overview.",
          "### SAML\n\nSAML setup.",
          "### Directory sync\n<!-- tiers: pro, enterprise -->\n\nSCIM setup.",
        ].join("\n\n"),
        "Account Security",
      ),
    );
    expect(chunks.map((c) => c.tiers)).toEqual([["enterprise"], ["enterprise"], ["pro", "enterprise"]]);
  });

  it("rejects an unknown tier in a tag instead of silently hiding the section", () => {
    const md = doc("## Hotline\n<!-- tiers: enterprize -->\n\nCall us.");
    expect(() => chunkDocument("support", md)).toThrow(/enterprize/);
  });

  it("is deterministic: same input gives identical ids and sha256 content hashes", () => {
    const md = doc("## Refunds\n\nRefunds go to the original card.\n\n### Pro\n\nPro customers get 30 days.");
    const first = chunkDocument("refunds", md);
    const second = chunkDocument("refunds", md);

    expect(first.length).toBeGreaterThan(0);
    expect(second.map((c) => [c.id, c.contentHash])).toEqual(first.map((c) => [c.id, c.contentHash]));
    expect(first.map((c) => c.id)).toEqual(["refunds#refunds-0", "refunds#refunds-pro-0"]);
    for (const c of first) {
      expect(c.contentHash).toBe(createHash("sha256").update(c.content).digest("hex"));
    }
  });

  it("carries doc metadata on every chunk and rejects front matter that would break the DB", () => {
    const [chunk] = chunkDocument("login", doc("## Login\n\nReset your password.", "Troubleshooting Guide", "troubleshooting"));
    expect(chunk).toMatchObject({ docId: "login", docTitle: "Troubleshooting Guide", docType: "troubleshooting" });

    expect(() => chunkDocument("x", doc("## A\n\nbody", "T", "faq"))).toThrow(/type/);
    expect(() => chunkDocument("x", "## A\n\nbody")).toThrow(/title/);
  });
});

import type { PolicyHit } from "@looop/shared";
import { describe, expect, it } from "vitest";
import { LexicalGroundingChecker } from "../../src/guardrails/grounding";
import { hasClaims } from "../../src/guardrails/text";
import { ModelError } from "../../src/llm/types";
import { ISSUED, REFUND_HIT } from "./fixtures";

const checker = new LexicalGroundingChecker({ profile: "off" });
const signal = new AbortController().signal;

const chunk = (text: string, over: Partial<PolicyHit> = {}): PolicyHit => ({
  chunkId: "c1",
  docId: "refund-policy",
  docTitle: "Refund Policy",
  section: "Refunds › Pro",
  text: `Refund Policy › Refunds › Pro\n\n${text}`,
  score: 0.8,
  ...over,
});

const PRO_30_DAYS = chunk("Pro customers can request a refund within 30 days of purchase, up to $200 per order.");
const check = (answer: string, chunks: PolicyHit[] = [], toolOutputs: unknown[] = []) =>
  checker.check(answer, { chunks, toolOutputs }, signal);

describe("LexicalGroundingChecker (plan assertion 8)", () => {
  it("a claim whose numbers and words are in the evidence is grounded", async () => {
    expect(await check("Pro customers can request refunds within 30 days.", [PRO_30_DAYS])).toEqual({
      grounded: true,
      ratio: 1,
      unsupported: [],
    });
  });

  it("an invented credit is not grounded and the sentence is listed", async () => {
    const verdict = await check("You'll also get a $75 credit.", [PRO_30_DAYS]);
    expect(verdict).toEqual({ grounded: false, ratio: 0, unsupported: ["You'll also get a $75 credit."] });
  });

  it("pleasantries make no claims: grounded with ratio 1", async () => {
    expect(await check("Thanks for reaching out!")).toEqual({ grounded: true, ratio: 1, unsupported: [] });
  });

  it("a refund id and amount that appear only in a tool output are grounded", async () => {
    const answer = "Your refund of $120.00 for ORD-5001 has been issued (refund ID: R-7K2M9Q).";
    expect(await check(answer, [], [ISSUED])).toEqual({ grounded: true, ratio: 1, unsupported: [] });
  });

  it("a wrong amount or order number against the same tool output is not grounded", async () => {
    for (const answer of [
      "Your refund of $130.00 for ORD-5001 has been issued (refund ID: R-7K2M9Q).",
      "Your refund of $120.00 for ORD-5009 has been issued (refund ID: R-7K2M9Q).",
      "Your refund of $120.00 for ORD-5001 has been issued (refund ID: R-7K2M8Q).",
    ]) {
      const verdict = await check(answer, [], [ISSUED]);
      expect(verdict.grounded, answer).toBe(false);
      expect(verdict.unsupported, answer).toEqual([answer]);
    }
  });

  it("amounts in cents are not mistaken for dollars", async () => {
    // the tool output says amountCents 12000, so $12,000 is a different, unsupported amount
    const verdict = await check("Your refund of $12,000.00 for ORD-5001 has been issued.", [], [ISSUED]);
    expect(verdict.grounded).toBe(false);
  });

  it("reports only the bad sentence in a mixed answer, with a fractional ratio", async () => {
    const answer = "Pro customers can request refunds within 30 days. You'll also get a $75 credit. Thanks for reaching out!";
    expect(await check(answer, [PRO_30_DAYS])).toEqual({
      grounded: false,
      ratio: 0.5,
      unsupported: ["You'll also get a $75 credit."],
    });
  });
});

describe("LexicalGroundingChecker: claim detection", () => {
  it.each([
    ["a number", "We reply in 5 minutes."],
    ["a dollar sign", "It costs $ nothing at all."],
    ["a percent sign", "That is a big % saving."],
    ["a duration", "Expect an answer in a few hours."],
    ["a policy word (refund)", "Refunds always arrive instantly."],
    ["a policy word (cancel)", "You may cancel whenever you wish."],
    ["a policy word (sla)", "The SLA is generous."],
    ["a policy word (credit)", "Credits roll over forever."],
    ["a policy word (eligible)", "Everyone is eligible."],
    ["a policy word (window)", "The window never closes."],
    ["a policy word (cap)", "There is no cap."],
    ["a policy word (invoice)", "Invoices are optional."],
  ])("treats a sentence with %s as a claim", async (_what, sentence) => {
    const verdict = await check(sentence); // no evidence at all
    expect(verdict.grounded, sentence).toBe(false);
    expect(verdict.unsupported).toEqual([sentence]);
  });

  it("does not treat small talk as a claim", async () => {
    for (const s of ["Hello!", "Happy to help with that.", "Could you share your email address?", "Is there anything else I can do?"]) {
      expect(await check(s), s).toMatchObject({ grounded: true, ratio: 1 });
    }
  });

  it("matches numbers by value, not by formatting", async () => {
    const evidence = [chunk("Enterprise refunds are capped at $1000 and take 60 days.")];
    expect(await check("Enterprise refunds are capped at $1,000.", evidence)).toMatchObject({ grounded: true });
    expect(await check("Enterprise refunds are capped at $1,000.00.", evidence)).toMatchObject({ grounded: true });
    expect(await check("Enterprise refunds are capped at $10,000.", evidence)).toMatchObject({ grounded: false });
  });

  it("needs every number in the sentence, not just one", async () => {
    expect(await check("Pro refunds take 30 days and 90 days.", [PRO_30_DAYS])).toMatchObject({ grounded: false });
  });

  it("flags invented percentages", async () => {
    expect(await check("Pro customers get 50% off refunds.", [PRO_30_DAYS])).toMatchObject({ grounded: false });
  });

  it("is lenient about word endings (refunds / refunded / refund)", async () => {
    const evidence = [chunk("Customers can request a refund within 30 days.")];
    expect(await check("Customers requested refunds within 30 days.", evidence)).toMatchObject({ grounded: true });
  });

  it("splits sentences on newlines and keeps decimals and abbreviations intact", async () => {
    const answer = "Pro customers can request refunds within 30 days.\nThe fee is $2.50 per refund.\nThanks!";
    const verdict = await check(answer, [PRO_30_DAYS]);
    expect(verdict.unsupported).toEqual(["The fee is $2.50 per refund."]);
  });
});

describe("hasClaims (lets the orchestrator skip the check for claim-free drafts)", () => {
  it("agrees with the checker about what counts as a claim", () => {
    expect(hasClaims("Thanks for reaching out!")).toBe(false);
    expect(hasClaims("")).toBe(false);
    expect(hasClaims("Hi there. How can I help?")).toBe(false);
    expect(hasClaims("Thanks! You'll also get a $75 credit.")).toBe(true);
    expect(hasClaims("Refunds take 5 days.")).toBe(true);
  });
});

describe("LexicalGroundingChecker: the 60% content-word rule", () => {
  const evidence = [chunk("refund window pro plan")];

  it("passes at exactly 60% (3 of 5 content words)", async () => {
    expect(await check("Refund window pro bonus extras.", evidence)).toMatchObject({ grounded: true });
  });

  it("fails below 60% (2 of 5)", async () => {
    expect(await check("Refund window bonus extras perks.", evidence)).toMatchObject({ grounded: false });
  });

  it("ignores stopwords when counting", async () => {
    expect(await check("The refund window is for the pro plan.", evidence)).toMatchObject({ grounded: true });
  });

  it("uses the chunk's title and section as evidence too (citations)", async () => {
    const bare = chunk("Refunds apply.", { text: "Refunds apply." });
    expect(await check("(Source: Refund Policy › Refunds › Pro)", [bare])).toMatchObject({ grounded: true });
  });

  it("flags a citation to a document that was never retrieved", async () => {
    const verdict = await check("(Source: Credits Program › Bonus Credits)", [PRO_30_DAYS]);
    expect(verdict.grounded).toBe(false);
  });
});

describe("LexicalGroundingChecker: session facts are for the model checker only", () => {
  // A bag of words cannot tell "no refunds can be issued" from "your refund is issued".
  it("their words and numbers support nothing", async () => {
    const sessionFacts = ["This conversation is escalated, ticket T-75. A human will follow up. No refunds can be issued."];
    for (const answer of ["A human will follow up with your refund.", "Your $75 refund can be issued."]) {
      const verdict = await checker.check(answer, { chunks: [], toolOutputs: [], sessionFacts }, signal);
      expect(verdict, answer).toMatchObject({ grounded: false, unsupported: [answer] });
    }
  });
});

describe("LexicalGroundingChecker: edges", () => {
  it("empty and whitespace-only answers have no claims", async () => {
    expect(await check("")).toEqual({ grounded: true, ratio: 1, unsupported: [] });
    expect(await check("   \n\t ")).toEqual({ grounded: true, ratio: 1, unsupported: [] });
  });

  it("handles unicode text and accents", async () => {
    expect(await check("Merci beaucoup pour votre patience !")).toMatchObject({ grounded: true });
    expect(await check("Vous obtiendrez un crédit de 75 $.")).toMatchObject({ grounded: false });
  });

  it("tolerates unusual tool outputs (null, strings, nested arrays)", async () => {
    const answer = "Your refund of $120.00 for ORD-5001 has been issued.";
    const outputs = [null, "plain string", [1, [2, 3]], { nested: { amountCents: 12000, orderId: "ORD-5001", status: "issued" } }];
    expect(await check(answer, [], outputs)).toMatchObject({ grounded: true });
  });

  it("handles a very long answer without trouble", async () => {
    const answer = "Thanks for waiting. ".repeat(5_000);
    expect(await check(answer)).toMatchObject({ grounded: true, ratio: 1 });
  });

  it("works with the real refund-policy fixture", async () => {
    const answer = "Refund windows are 14 days for Basic, 30 days for Pro and 60 days for Enterprise.";
    expect(await check(answer, [REFUND_HIT])).toMatchObject({ grounded: true });
    expect(await check(answer.replace("30 days", "45 days"), [REFUND_HIT])).toMatchObject({ grounded: false });
  });
});

describe("LexicalGroundingChecker: timing and abort", () => {
  it("realistic profile waits 600–1200 ms like a model call", async () => {
    const slow = new LexicalGroundingChecker({ profile: "realistic" });
    const t0 = performance.now();
    await slow.check("Thanks for reaching out!", { chunks: [], toolOutputs: [] }, signal);
    const took = performance.now() - t0;
    expect(took).toBeGreaterThanOrEqual(600);
    expect(took).toBeLessThan(1_400);
  });

  it("off profile answers immediately", async () => {
    const t0 = performance.now();
    await check("Thanks for reaching out!");
    expect(performance.now() - t0).toBeLessThan(50);
  });

  it("aborting during the wait rejects with ModelError('timeout') right away", async () => {
    const slow = new LexicalGroundingChecker({ profile: "realistic" });
    const ctl = new AbortController();
    const pending = slow.check("Thanks!", { chunks: [], toolOutputs: [] }, ctl.signal);
    await new Promise((r) => setTimeout(r, 50));
    const abortedAt = performance.now();
    ctl.abort();
    await expect(pending).rejects.toBeInstanceOf(ModelError);
    expect(performance.now() - abortedAt).toBeLessThan(50);
  });
});

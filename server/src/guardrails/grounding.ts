import { latencyProfile, pick, type LatencyProfile, type ProfileName } from "../llm/latency";
import type { Evidence, GroundingChecker, GroundingVerdict } from "../llm/types";
import { wait } from "../llm/wait";
import { contentWords, isClaim, numbersIn, splitSentences } from "./text";

/** Share of a claim's content words that must appear in the evidence. */
const MIN_WORD_SUPPORT = 0.6;

/**
 * Checks each claim sentence of an answer against the retrieved text and tool outputs the model was sent (this turn and earlier ones in the window):
 * every number must appear in the evidence, and so must at least 60% of the content words.
 * Lexical, so it catches invented figures and off-topic claims, not subtle contradictions.
 * Session facts are deliberately not evidence here: as a bag of words, "no refunds can be issued" would back "your refund is issued".
 */
export class LexicalGroundingChecker implements GroundingChecker {
  private readonly profile: LatencyProfile;

  constructor(opts: { profile?: ProfileName } = {}) {
    this.profile = latencyProfile(opts.profile);
  }

  async check(answer: string, evidence: Evidence, signal: AbortSignal): Promise<GroundingVerdict> {
    await wait(pick(this.profile.groundingMs), signal); // stands in for the model call
    const text = evidenceText(evidence);
    const numbers = new Set(numbersIn(text));
    const words = new Set(contentWords(text));
    const claims = splitSentences(answer).filter(isClaim);
    const unsupported = claims.filter((claim) => !isSupported(claim, numbers, words));
    return {
      grounded: unsupported.length === 0,
      ratio: claims.length ? (claims.length - unsupported.length) / claims.length : 1,
      unsupported,
    };
  }
}

function isSupported(claim: string, numbers: Set<string>, words: Set<string>): boolean {
  if (!numbersIn(claim).every((n) => numbers.has(n))) return false;
  const mine = contentWords(claim);
  return mine.length === 0 || mine.filter((w) => words.has(w)).length / mine.length >= MIN_WORD_SUPPORT;
}

// Titles and sections count as evidence so a "(Source: Doc › Section)" line checks out.
// Left out as bags of words: an earlier turn's refund or ticket would back "I've just refunded it" as well as "it was refunded",
// and a failure record would "support" the very action that failed ("refund", "issued"). The Claude checker still gets both.
function evidenceText({ chunks, toolOutputs }: Evidence): string {
  const outputs = toolOutputs.filter((o) => {
    const r = o as { earlierTurn?: unknown; status?: unknown } | null;
    return !r?.earlierTurn && r?.status !== "failed" && r?.status !== "unconfirmed";
  });
  return [...chunks.map((c) => `${c.docTitle} › ${c.section}\n${c.text}`), ...outputs.map(toText)].join("\n");
}

/** Tool outputs carry money as `…Cents` integers; render them as dollars so "$120.00" matches 12000. */
function toText(value: unknown): string {
  let json: string;
  try {
    json = JSON.stringify(value) ?? "";
  } catch {
    json = String(value);
  }
  return json.replace(/("\w*[Cc]ents"\s*:\s*)(\d+)/g, (_match, key: string, cents: string) => `${key}${Number(cents) / 100}`);
}

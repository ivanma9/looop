/** Lexical helpers shared by the grounding checker and the mock model's quoting. */

// Apostrophes are stripped before tokenizing, so contractions appear without them.
// Negations (not, never, cannot) and strong quantifiers (always, unlimited) are deliberately absent:
// an answer that says them should have to find them in the evidence.
const STOPWORDS = new Set(
  `about above after again all also and any are because been before being below between both but can could did does doing done
  down during each few for from further get gets getting give got had has have having her here hers him his how into its itself
  just let lets like make many may might more most much must need needs once only other our ours out over own per please same
  shall she should some source such take than thanks thank that the their theirs them then there these they this those through
  too under until very via want wants was were what when where which while who whom whose why will with within without would
  yet you your yours sorry hello hey okay welcome know tell see use help say try
  ill ive youll youre youve dont doesnt didnt cant couldnt wont wouldnt isnt arent wasnt werent hasnt havent shouldnt thats
  theres heres whats theyre theyll theyve weve`.split(/\s+/),
);

function stem(word: string): string {
  let s = word;
  if (s.length > 4 && s.endsWith("ies")) s = `${s.slice(0, -3)}y`;
  else if (s.length > 5 && s.endsWith("ing")) s = s.slice(0, -3);
  else if (s.length > 4 && s.endsWith("ed")) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith("s") && !s.endsWith("ss")) s = s.slice(0, -1);
  return s.length > 3 && s.endsWith("e") ? s.slice(0, -1) : s;
}

/** Lowercased, lightly stemmed words of 3+ letters, minus stopwords. camelCase and snake_case keys split into words. */
export function contentWords(text: string): string[] {
  const words =
    text
      .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
      .toLowerCase()
      .replace(/['’]/g, "")
      .match(/\p{L}+/gu) ?? [];
  return words.filter((w) => w.length >= 3 && !STOPWORDS.has(w)).map(stem);
}

/** Numbers by value: "$1,000", "1000" and "1000.00" are all "1000". */
export function numbersIn(text: string): string[] {
  return (text.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => String(Number(n.replace(/,/g, ""))));
}

export function splitSentences(text: string): string[] {
  return text
    .split(/\n+|(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

const POLICY_WORD = /\b(?:refund\w*|cancel\w*|slas?|credits?|eligib\w*|windows?|caps?|invoic\w*)\b/i;
const DURATION = /\b(?:days?|hours?|hrs?)\b/i;

/** A sentence that asserts something checkable: a number, $, %, a duration or a policy word. */
export const isClaim = (sentence: string): boolean =>
  /[\d$%]/.test(sentence) || DURATION.test(sentence) || POLICY_WORD.test(sentence);

export const hasClaims = (text: string): boolean => splitSentences(text).some(isClaim);

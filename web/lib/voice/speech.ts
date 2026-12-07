/** End offset of every whitespace-delimited word. */
function wordEnds(text: string): number[] {
  return [...text.matchAll(/\S+/g)].map((match) => match.index + match[0].length);
}

export const countWords = (text: string): number => wordEnds(text).length;

/** The first `words` words of `text`, keeping the original punctuation and spacing. */
export function spokenPrefix(text: string, words: number): string {
  if (words <= 0) return "";
  const ends = wordEnds(text);
  return text.slice(0, ends[Math.min(words, ends.length) - 1] ?? 0);
}

/** Words whose first syllable has been spoken after `elapsedMs`; the first word starts at once. */
export function wordsHeard(elapsedMs: number, wordsPerSecond: number, total: number): number {
  return Math.min(total, Math.floor((elapsedMs / 1000) * wordsPerSecond) + 1);
}

export const speechDurationMs = (totalWords: number, wordsPerSecond: number): number => (totalWords / wordsPerSecond) * 1000;

/** Synthetic loudness: one swell per word with a dip between words, jittered like a real voice. */
export function speechLevel(elapsedMs: number, wordsPerSecond: number, jitter: number): number {
  const phase = ((elapsedMs / 1000) * wordsPerSecond) % 1;
  const swell = Math.sin(Math.PI * phase) ** 0.6;
  return Math.min(1, Math.max(0.04, swell * (0.55 + 0.45 * jitter)));
}

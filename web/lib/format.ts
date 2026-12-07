const tokens = new Intl.NumberFormat("en-US");

export function formatMs(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  return ms < 10_000 ? `${(ms / 1_000).toFixed(1)} s` : `${Math.round(ms / 1_000)} s`;
}

/** Model calls cost fractions of a cent, so small amounts keep four decimals instead of rounding to $0.00. */
export function formatUsd(usd: number): string {
  if (usd === 0) return "$0.00";
  if (usd < 0.0001) return "<$0.0001";
  return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

export function formatCents(cents: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: cents % 100 === 0 ? 0 : 2,
  }).format(cents / 100);
}

// Fixed locale: server-rendered and browser-rendered text must match.
export const formatTokens = (count: number): string => tokens.format(count);

export const formatPercent = (ratio: number): string => `${Math.round(ratio * 100)}%`;

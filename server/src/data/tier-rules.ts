import type { Tier } from "@looop/shared";

/** One source of truth for tier limits. The policy docs in `data/policies` quote the same numbers. */
export const TIER_RULES: Record<
  Tier,
  { refundCapCents: number; refundWindowDays: number; firstResponseSlaHours: number }
> = {
  basic: { refundCapCents: 5_000, refundWindowDays: 14, firstResponseSlaHours: 72 },
  pro: { refundCapCents: 20_000, refundWindowDays: 30, firstResponseSlaHours: 24 },
  enterprise: { refundCapCents: 100_000, refundWindowDays: 60, firstResponseSlaHours: 4 },
};

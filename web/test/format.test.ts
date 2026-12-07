import { describe, expect, it } from "vitest";
import { formatCents, formatMs, formatPercent, formatTokens, formatUsd } from "../lib/format";

describe("format", () => {
  it("shows milliseconds under a second and seconds above", () => {
    expect(formatMs(640)).toBe("640 ms");
    expect(formatMs(999)).toBe("999 ms");
    expect(formatMs(1_000)).toBe("1.0 s");
    expect(formatMs(2_449)).toBe("2.4 s");
    expect(formatMs(12_400)).toBe("12 s");
  });

  it("keeps sub-cent costs readable instead of rounding them to zero", () => {
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(0.0021)).toBe("$0.0021");
    expect(formatUsd(0.5)).toBe("$0.50");
    expect(formatUsd(24)).toBe("$24.00");
    expect(formatUsd(0.00001)).toBe("<$0.0001");
  });

  it("formats order amounts, dropping empty cents", () => {
    expect(formatCents(12_000)).toBe("$120");
    expect(formatCents(1_999)).toBe("$19.99");
  });

  it("formats token counts and ratios with a fixed locale so server and browser agree", () => {
    expect(formatTokens(1_234_567)).toBe("1,234,567");
    expect(formatPercent(0.826)).toBe("83%");
  });
});

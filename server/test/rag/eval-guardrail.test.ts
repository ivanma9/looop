import { describe, expect, it } from "vitest";
import { pickThreshold, type Scored } from "../../scripts/eval-guardrail";

const inScope = (...scores: number[]): Scored[] => scores.map((score) => ({ label: "in_scope", score }));
const outOfScope = (...scores: number[]): Scored[] => scores.map((score) => ({ label: "out_of_scope", score }));

describe("pickThreshold", () => {
  it("puts the threshold in the middle of the gap when the classes separate cleanly", () => {
    const result = pickThreshold([...inScope(0.62, 0.5), ...outOfScope(0.31, 0.2)]);
    expect(result).toMatchObject({ precision: 1, recall: 1, f1: 1 });
    expect(result.threshold).toBeCloseTo(0.405, 6);
  });

  it("maximises F1 when the classes overlap", () => {
    // Accepting everything >= 0.325 catches all 4 in-scope queries for 1 false accept: P 0.8, R 1.
    const result = pickThreshold([...inScope(0.9, 0.8, 0.45, 0.35), ...outOfScope(0.5, 0.3, 0.2, 0.1)]);
    expect(result.threshold).toBeCloseTo(0.325, 6);
    expect(result.precision).toBeCloseTo(0.8, 6);
    expect(result.recall).toBeCloseTo(1, 6);
    expect(result.f1).toBeCloseTo(0.8889, 3);
  });

  it("refuses to calibrate on fewer than two distinct scores", () => {
    expect(() => pickThreshold([...inScope(0.5), ...outOfScope(0.5)])).toThrow(/two distinct/);
  });
});

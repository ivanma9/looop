import { describe, expect, it } from "vitest";
import { wait } from "../../src/llm/wait";
import { ModelError } from "../../src/llm/types";

describe("wait", () => {
  it("never returns before the deadline, even when the timer fires early", async () => {
    const signal = new AbortController().signal;
    for (let i = 0; i < 15; i++) {
      const t0 = performance.now();
      await wait(20, signal);
      expect(performance.now() - t0).toBeGreaterThanOrEqual(20);
    }
  });

  it("resolves at once for zero and negative delays", async () => {
    const signal = new AbortController().signal;
    const t0 = performance.now();
    await wait(0, signal);
    await wait(-50, signal);
    expect(performance.now() - t0).toBeLessThan(25);
  });

  it("turns an abort into ModelError('timeout') right away", async () => {
    const ctl = new AbortController();
    const pending = wait(5_000, ctl.signal);
    const t0 = performance.now();
    ctl.abort();
    await expect(pending).rejects.toMatchObject({ name: "ModelError", kind: "timeout" });
    expect(performance.now() - t0).toBeLessThan(50);
  });

  it("rejects up front when the signal is already aborted, even for a zero delay", async () => {
    const ctl = new AbortController();
    ctl.abort();
    await expect(wait(0, ctl.signal)).rejects.toBeInstanceOf(ModelError);
    await expect(wait(100, ctl.signal)).rejects.toBeInstanceOf(ModelError);
  });
});

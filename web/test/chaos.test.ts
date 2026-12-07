import type { ChaosConfig } from "@looop/shared";
import { describe, expect, it, vi } from "vitest";
import { createChaosSaver, NO_CHAOS } from "../lib/chaos";

const refundFails: ChaosConfig = { tools: { issue_refund: "error" }, llm: null, hallucinate: false };
const slowPolicy: ChaosConfig = { tools: { search_policies: "slow" }, llm: null, hallucinate: false };

function deferred() {
  let resolve: () => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup() {
  const saves: { config: ChaosConfig; done: ReturnType<typeof deferred> }[] = [];
  const shown: ChaosConfig[] = [];
  const onError = vi.fn();
  const saver = createChaosSaver({
    initial: NO_CHAOS,
    save: (config) => {
      const done = deferred();
      saves.push({ config, done });
      return done.promise;
    },
    onChange: (config) => shown.push(config),
    onError,
  });
  return { saver, saves, shown, onError };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("createChaosSaver", () => {
  it("shows a choice at once and saves it", async () => {
    const { saver, saves, shown } = setup();

    saver.update(refundFails);
    await settle();

    expect(shown).toEqual([refundFails]);
    expect(saves.map((s) => s.config)).toEqual([refundFails]);
  });

  it("puts back the last saved choice and says so when the save fails", async () => {
    const { saver, saves, shown, onError } = setup();

    saver.update(refundFails);
    await settle();
    saves[0].done.reject(new Error("500"));
    await settle();

    expect(shown).toEqual([refundFails, NO_CHAOS]);
    expect(onError).toHaveBeenCalledOnce();
  });

  it("does not undo a later choice when an earlier save fails", async () => {
    const { saver, saves, shown, onError } = setup();

    saver.update(refundFails);
    saver.update(slowPolicy);
    await settle();
    saves[0].done.reject(new Error("500"));
    await settle();
    saves[1].done.resolve();
    await settle();

    expect(shown.at(-1)).toEqual(slowPolicy);
    expect(onError).toHaveBeenCalledOnce();
  });

  it("falls back to what the server really has when the later save fails too", async () => {
    const { saver, saves, shown } = setup();

    saver.update(refundFails);
    saver.update(slowPolicy);
    await settle();
    saves[0].done.resolve();
    await settle();
    saves[1].done.reject(new Error("500"));
    await settle();

    expect(shown.at(-1)).toEqual(refundFails);
  });

  it("saves one at a time, in order", async () => {
    const { saver, saves } = setup();

    saver.update(refundFails);
    saver.update(slowPolicy);
    await settle();
    expect(saves).toHaveLength(1);

    saves[0].done.resolve();
    await settle();
    expect(saves.map((s) => s.config)).toEqual([refundFails, slowPolicy]);
  });
});

import type { ChaosConfig } from "@looop/shared";

export const NO_CHAOS: ChaosConfig = { tools: {}, llm: null, hallucinate: false };

/** How many faults are armed, for the badge on the menu button. */
export function countActiveFaults(config: ChaosConfig): number {
  const tools = Object.values(config.tools).filter(Boolean).length;
  return tools + (config.llm ? 1 : 0) + (config.hallucinate ? 1 : 0);
}

/**
 * Saves fault-injection choices one at a time, so the server always ends up with the last one.
 * A failed save puts back the last *saved* choice, but only if the customer has not chosen again since:
 * otherwise the rollback would overwrite a newer choice that is about to be saved.
 */
export function createChaosSaver(options: {
  initial: ChaosConfig;
  save: (config: ChaosConfig) => Promise<unknown>;
  onChange: (config: ChaosConfig) => void;
  onError: () => void;
}) {
  const { save, onChange, onError } = options;
  let confirmed = options.initial;
  let latest = 0;
  let queue: Promise<unknown> = Promise.resolve();

  return {
    update(next: ChaosConfig) {
      const mine = ++latest;
      onChange(next);
      queue = queue.then(() =>
        save(next).then(
          () => {
            confirmed = next;
          },
          () => {
            if (mine === latest) onChange(confirmed);
            onError();
          },
        ),
      );
    },
    /** A different session was opened: its config is the new baseline, and choices still in flight are void. */
    reset(config: ChaosConfig) {
      confirmed = config;
      latest++;
    },
  };
}

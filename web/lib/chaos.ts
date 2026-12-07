import type { ChaosConfig } from "@looop/shared";

export const NO_CHAOS: ChaosConfig = { tools: {}, llm: null, hallucinate: false };

/** How many faults are armed, for the badge on the menu button. */
export function countActiveFaults(config: ChaosConfig): number {
  const tools = Object.values(config.tools).filter(Boolean).length;
  return tools + (config.llm ? 1 : 0) + (config.hallucinate ? 1 : 0);
}

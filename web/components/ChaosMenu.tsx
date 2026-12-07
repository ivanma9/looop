"use client";

import { useId } from "react";
import type { ChaosConfig, ToolFault, ToolName } from "@looop/shared";
import { countActiveFaults, NO_CHAOS } from "@/lib/chaos";

const TOOLS: { tool: ToolName; label: string }[] = [
  { tool: "verify_customer", label: "Account check" },
  { tool: "search_policies", label: "Policy search" },
  { tool: "issue_refund", label: "Refund" },
  { tool: "create_escalation_ticket", label: "Ticket creation" },
];

const TOOL_FAULTS: { value: ToolFault | ""; label: string }[] = [
  { value: "", label: "Works normally" },
  { value: "error", label: "Fails with an error" },
  { value: "timeout", label: "Times out" },
  { value: "slow", label: "Responds slowly (+3 s)" },
];

const LLM_FAULTS: { value: NonNullable<ChaosConfig["llm"]> | ""; label: string }[] = [
  { value: "", label: "Works normally" },
  { value: "timeout", label: "Times out" },
  { value: "rate_limit", label: "Rate limited" },
];

const rowClass = "grid gap-1.5 sm:grid-cols-[1fr_11.5rem] sm:items-center sm:gap-3";
const selectClass = "h-9 w-full rounded-[10px] border border-line bg-surface px-2.5 text-[14px]";

/** Breaks the agent's dependencies on purpose so recovery can be watched. Applies from the next message. */
export function ChaosMenu({ config, onChange }: { config: ChaosConfig; onChange: (next: ChaosConfig) => void }) {
  const id = useId();
  const active = countActiveFaults(config);

  return (
    <div className="space-y-3.5">
      <div>
        <p className="font-medium">Fault injection</p>
        <p className="text-[13.5px] text-ink-2">Break something on purpose to see how the agent copes. Changes apply from your next message.</p>
      </div>

      <div className="space-y-2.5">
        {TOOLS.map(({ tool, label }) => (
          <div key={tool} className={rowClass}>
            <label htmlFor={`${id}-${tool}`} className="text-[14px] leading-tight">
              {label}
              <span className="block font-mono text-[12.5px] text-ink-3">{tool}</span>
            </label>
            <select
              id={`${id}-${tool}`}
              value={config.tools[tool] ?? ""}
              onChange={(event) => onChange({ ...config, tools: { ...config.tools, [tool]: event.target.value || undefined } })}
              className={selectClass}
            >
              {TOOL_FAULTS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
        ))}

        <div className={rowClass}>
          <label htmlFor={`${id}-llm`} className="text-[14px] leading-tight">
            Model calls
            <span className="block text-[12.5px] text-ink-3">Claude</span>
          </label>
          <select
            id={`${id}-llm`}
            value={config.llm ?? ""}
            onChange={(event) => onChange({ ...config, llm: (event.target.value || null) as ChaosConfig["llm"] })}
            className={selectClass}
          >
            {LLM_FAULTS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      <label className="flex items-start gap-3 rounded-[10px] bg-sunken px-3 py-2.5 text-[14px]">
        <input
          type="checkbox"
          checked={config.hallucinate}
          onChange={(event) => onChange({ ...config, hallucinate: event.target.checked })}
          className="mt-1 size-4 accent-[var(--accent-fill)]"
        />
        <span>
          Inject a hallucination
          <span className="block text-[13.5px] text-ink-2">Adds an unsupported claim to the draft so the grounding check has to catch it.</span>
        </span>
      </label>

      <button
        type="button"
        disabled={active === 0}
        onClick={() => onChange(NO_CHAOS)}
        className="h-9 rounded-[10px] border border-line px-3 text-[14px] text-ink-2 hover:border-line-strong hover:text-ink disabled:opacity-50"
      >
        Reset all faults
      </button>
    </div>
  );
}

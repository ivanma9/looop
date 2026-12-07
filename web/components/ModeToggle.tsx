"use client";

import type { Mode } from "@looop/shared";
import { Icon } from "./icons";

const OPTIONS: { mode: Mode; label: string; icon: "chat" | "mic" }[] = [
  { mode: "text", label: "Text", icon: "chat" },
  { mode: "voice", label: "Voice", icon: "mic" },
];

/** Text and voice are one conversation: switching keeps the thread, the verified customer and the agent's memory. */
export function ModeToggle({ mode, onChange, disabled }: { mode: Mode; onChange: (mode: Mode) => void; disabled?: boolean }) {
  return (
    <div role="group" aria-label="Conversation mode" className="flex rounded-[12px] bg-sunken p-1">
      {OPTIONS.map((option) => (
        <button
          key={option.mode}
          type="button"
          aria-pressed={mode === option.mode}
          disabled={disabled}
          onClick={() => onChange(option.mode)}
          className="inline-flex h-8 items-center gap-1.5 rounded-[9px] px-2.5 text-[14px] font-medium text-ink-2 aria-pressed:bg-surface aria-pressed:text-ink aria-pressed:shadow-sm disabled:opacity-50 sm:px-3"
        >
          <Icon name={option.icon} size={16} />
          <span className="sr-only sm:not-sr-only">{option.label}</span>
        </button>
      ))}
    </div>
  );
}

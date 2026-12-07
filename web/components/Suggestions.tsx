"use client";

import { SUGGESTIONS } from "@/lib/suggestions";

export function Suggestions({ onPick, disabled, label }: { onPick: (text: string) => void; disabled?: boolean; label: string }) {
  return (
    <ul aria-label={label} className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none] sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0 [&::-webkit-scrollbar]:hidden">
      {SUGGESTIONS.map((suggestion) => (
        <li key={suggestion.label} className="shrink-0">
          <button
            type="button"
            disabled={disabled}
            onClick={() => onPick(suggestion.text)}
            title={suggestion.text}
            className="h-8 whitespace-nowrap rounded-full border border-line bg-surface px-3 text-[13.5px] text-ink-2 hover:border-line-strong hover:text-ink disabled:opacity-50"
          >
            {suggestion.label}
          </button>
        </li>
      ))}
    </ul>
  );
}

"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Icon, type IconName } from "./icons";

/** A header button that opens a small non-modal panel. Closes on Escape or a click outside. */
export function Popover({
  label,
  icon,
  badge,
  panelLabel,
  children,
}: {
  label: string;
  icon: IconName;
  /** Small count shown on the button, e.g. how many faults are armed. */
  badge?: number;
  panelLabel: string;
  children: (close: () => void) => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div ref={root} className="relative">
      <button
        ref={trigger}
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
        className="relative inline-flex h-9 items-center gap-2 rounded-[10px] px-2.5 text-[14px] font-medium text-ink-2 hover:bg-sunken hover:text-ink aria-expanded:bg-sunken aria-expanded:text-ink"
      >
        <Icon name={icon} />
        <span className="hidden sm:inline">{label}</span>
        {badge ? (
          <span className="grid h-[18px] min-w-[18px] place-items-center rounded-full bg-warn-soft px-1 text-[12px] font-semibold text-warn">
            {badge}
            <span className="sr-only"> active</span>
          </span>
        ) : null}
      </button>
      {open && (
        <div
          id={panelId}
          role="dialog"
          aria-label={panelLabel}
          className="enter scroll-area fixed inset-x-3 top-[3.75rem] z-40 max-h-[min(34rem,calc(100dvh-5rem))] overflow-y-auto rounded-[14px] border border-line bg-surface p-3 shadow-pop sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-2 sm:w-[27rem]"
        >
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}

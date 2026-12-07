"use client";

import { Icon } from "./icons";

/** Shown when the support server cannot be reached. Deliberate, not broken: it says where it looked and retries by itself. */
export function ServerUnreachable({ apiBase, message, onRetry }: { apiBase: string; message: string; onRetry: () => void }) {
  return (
    <div className="grid min-h-0 flex-1 place-items-center px-6 py-10">
      <div className="max-w-[28rem] space-y-4">
        <Icon name="plug" size={30} className="text-ink-3" />
        <h2 className="text-[22px] font-semibold leading-tight">Can&apos;t reach the support server</h2>
        <p className="text-ink-2">
          The console looked for the agent at <code className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[13.5px]">{apiBase}</code> and got no answer. Start the stack with{" "}
          <code className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[13.5px]">npm run dev</code> from the repo root. This page keeps trying every few seconds.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" onClick={onRetry} className="inline-flex h-10 items-center gap-2 rounded-[12px] bg-accent-fill px-4 text-[14.5px] font-medium text-on-accent hover:brightness-110">
            <Icon name="refresh" size={17} />
            Try again now
          </button>
          <span className="text-[13px] text-ink-3">{message}</span>
        </div>
      </div>
    </div>
  );
}

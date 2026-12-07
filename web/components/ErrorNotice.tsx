"use client";

import { useEffect, useState } from "react";
import type { Notice, NoticeCode } from "@/lib/turn-reducer";
import { Icon } from "./icons";

const COPY: Record<NoticeCode, { title: string; body: string }> = {
  rate_limited: { title: "Too many requests", body: "The server is limiting how fast this session can send messages." },
  llm_timeout: { title: "The model took too long", body: "No answer arrived in time, so your message went unanswered." },
  llm_unavailable: { title: "The model is unavailable", body: "The model service did not respond." },
  tool_failed: { title: "A tool failed", body: "A step failed after two attempts, so the agent could not finish the request." },
  budget_exhausted: { title: "Today's demo budget is used up", body: "The daily token budget is spent. Try again tomorrow." },
  step_limit: { title: "The agent hit its step limit", body: "It took too many steps without finishing, so it stopped." },
  turn_limit: { title: "That turn got too long", body: "This conversation turn got too long. Try a shorter question." },
  internal: { title: "Something went wrong on the server", body: "The request failed unexpectedly." },
  connection_lost: { title: "Connection lost", body: "The reply stopped part-way. Treat anything above as unfinished." },
  session_missing: { title: "This session is gone", body: "The server no longer has this conversation, probably because it restarted." },
  voice_unavailable: { title: "Voice is unavailable", body: "Switched back to text." },
};

/** Ticks while a rate-limit wait is running, on this browser's clock (see runTurn). */
function useRemainingMs(retryAt: number | null, initialMs: number): number {
  const [now, setNow] = useState<number | null>(null);

  useEffect(() => {
    if (retryAt === null) return;
    const tick = () => setNow(Date.now());
    const first = setTimeout(tick, 0);
    const interval = setInterval(tick, 250);
    return () => {
      clearTimeout(first);
      clearInterval(interval);
    };
  }, [retryAt]);

  if (retryAt === null) return 0;
  // Until the first tick lands, show the full wait instead of flashing an enabled button.
  return now === null ? initialMs : Math.max(0, retryAt - now);
}

export function ErrorNotice({
  notice,
  busy,
  onRetry,
  onDismiss,
  onNewSession,
}: {
  notice: Notice;
  /** A turn is running: a retry now would start a second one. */
  busy: boolean;
  onRetry: () => void;
  onDismiss: () => void;
  onNewSession: () => void;
}) {
  const copy = COPY[notice.code];
  const remainingMs = useRemainingMs(notice.retryAt, notice.retryAfterMs ?? 0);
  const waiting = remainingMs > 0;
  const seconds = Math.ceil(remainingMs / 1000);
  const detail = notice.message && notice.message !== copy.body ? notice.message : null;

  return (
    <section className="enter rounded-[14px] border border-danger/40 bg-danger-soft px-4 py-3 text-[14.5px]">
      <div className="flex items-start gap-3">
        <Icon name="alert" size={18} className="mt-0.5 shrink-0 text-danger" />
        <div className="min-w-0 flex-1">
          {/* Only the message is announced, once. The countdown below ticks outside any live region. */}
          <div role="alert">
            <p className="font-medium text-danger">{copy.title}</p>
            <p className="text-ink-2">{copy.body}</p>
            {detail && <p className="mt-0.5 text-[13.5px] text-ink-3">Details: {detail}</p>}
          </div>
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            {notice.code === "session_missing" ? (
              <button type="button" onClick={onNewSession} className="inline-flex h-9 items-center gap-2 rounded-[10px] bg-accent-fill px-3.5 text-[14px] font-medium text-on-accent hover:brightness-110">
                <Icon name="plus" size={16} />
                Start a new session
              </button>
            ) : (
              notice.retryable && (
                <button
                  type="button"
                  onClick={onRetry}
                  disabled={waiting || busy}
                  className="inline-flex h-9 items-center gap-2 rounded-[10px] bg-accent-fill px-3.5 text-[14px] font-medium text-on-accent hover:brightness-110 disabled:bg-sunken disabled:text-ink-3 disabled:hover:brightness-100"
                >
                  <Icon name="refresh" size={16} />
                  Retry
                </button>
              )
            )}
            {waiting && <span className="text-[13.5px] tabular-nums text-ink-2">Retry available in {seconds}s</span>}
          </div>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss this notice"
          className="grid size-8 shrink-0 place-items-center rounded-[10px] text-ink-2 hover:bg-danger/10"
        >
          <Icon name="x" size={16} />
        </button>
      </div>
    </section>
  );
}

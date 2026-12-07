"use client";

import { Fragment, useEffect, useMemo, useRef } from "react";
import type { ConsoleState } from "@/lib/turn-reducer";
import { ErrorNotice } from "./ErrorNotice";
import { Icon, Spinner } from "./icons";
import { LiveAgentLine, LiveUserBubble, MessageBubble } from "./MessageBubble";
import { StepIndicators } from "./StepIndicators";

/** The conversation: messages, each turn's steps, live voice captions, the escalation banner and any error. */
export function Chat({
  state,
  empty,
  onRetry,
  onStop,
  onDismissNotice,
  onNewSession,
}: {
  state: ConsoleState;
  /** Shown while the thread is empty. */
  empty: React.ReactNode;
  onRetry: () => void;
  onStop: () => void;
  onDismissNotice: () => void;
  onNewSession: () => void;
}) {
  const { messages, turns, voice, escalation, notice, busy, slow } = state;
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const lastUserId = useRef<string | null>(null);

  const turnById = useMemo(() => new Map(turns.map((turn) => [turn.id, turn])), [turns]);
  const activeTurn = turns.findLast((turn) => turn.status === "running");
  // Only the running turn counts: an old answer that is still waiting must not hide the "working" line of a new one.
  const preparing =
    activeTurn !== undefined &&
    messages.some((m) => m.turnId === activeTurn.id && m.role === "assistant" && (m.withheld || m.status === "draft" || m.status === "checking"));
  const working = busy && !preparing && !activeTurn?.steps.some((step) => step.status === "running");

  // Follow the conversation unless the reader scrolled up; a message they just sent always brings them back.
  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    if (messages.length === 0) {
      // A fresh conversation starts at the top, where the customer picker begins.
      element.scrollTop = 0;
      pinned.current = true;
      lastUserId.current = null;
      return;
    }
    // Re-pin only for a message the customer just sent, not whenever the last bubble happens to be theirs.
    const newestUserId = messages.findLast((m) => m.role === "user")?.key ?? null;
    if (newestUserId !== lastUserId.current) {
      lastUserId.current = newestUserId;
      pinned.current = true;
    }
    if (pinned.current) element.scrollTop = element.scrollHeight;
  });

  return (
    <div
      ref={scroller}
      onScroll={(event) => {
        const el = event.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      }}
      className="scroll-area min-h-0 flex-1 overflow-y-auto"
    >
      <div role="log" aria-label="Conversation" aria-live="off" className="mx-auto flex w-full max-w-[46rem] flex-col gap-5 px-4 py-6 sm:px-6">
        {escalation && (
          <section aria-label="Escalated to a human" className="sticky top-0 z-10 rounded-[14px] border border-warn/40 bg-warn-soft px-4 py-2.5 text-[14.5px] sm:py-3">
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1 font-medium text-warn">
              <Icon name="ticket" size={18} />
              Escalated to a human
              <span className="rounded-md bg-surface/70 px-1.5 py-0.5 font-mono text-[13.5px]">{escalation.ticketId}</span>
            </p>
            <p className="mt-1 hidden text-ink-2 sm:block">
              {escalation.reason ? `${capitalize(escalation.reason.replace(/[.\s]+$/, ""))}. ` : ""}You can keep chatting here; a person will pick this up and the agent will not take any more account actions.
            </p>
          </section>
        )}

        {messages.length === 0 && !voice.user ? empty : null}

        {messages.map((message) => {
          const turn = message.role === "user" && message.turnId ? turnById.get(message.turnId) : undefined;
          return (
            <Fragment key={message.key}>
              <MessageBubble message={message} liveText={voice.agent?.messageId === message.id ? voice.agent.text : null} />
              {turn && <StepIndicators turn={turn} />}
            </Fragment>
          );
        })}

        {voice.user && <LiveUserBubble text={voice.user} />}
        {voice.agent && voice.agent.messageId === null && <LiveAgentLine text={voice.agent.text} />}

        {working && (
          <p className="flex items-center gap-2 text-[14.5px] text-ink-2">
            <Spinner size={16} className="text-accent" />
            {activeTurn?.statusLabel ?? "Working on it…"}
          </p>
        )}

        {busy && slow && (
          <p role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[14.5px] text-ink-2">
            Taking longer than usual…
            <button type="button" onClick={onStop} className="h-8 rounded-[10px] border border-line px-3 text-[13.5px] font-medium hover:border-line-strong hover:text-ink">
              Stop
            </button>
          </p>
        )}

        {notice && <ErrorNotice notice={notice} busy={busy} onRetry={onRetry} onDismiss={onDismissNotice} onNewSession={onNewSession} />}
      </div>
    </div>
  );
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

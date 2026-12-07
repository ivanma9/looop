"use client";

import { useId } from "react";
import { MAX_MESSAGE_LENGTH } from "@/lib/limits";
import type { VoiceController } from "@/lib/use-voice";
import { Icon } from "./icons";
import { Suggestions } from "./Suggestions";
import { Waveform, type WaveTone } from "./Waveform";

const STATE_ANNOUNCEMENT: Record<VoiceController["state"], string> = {
  idle: "",
  user_speaking: "Listening.",
  thinking: "The agent is thinking.",
  agent_speaking: "The agent is speaking.",
};

/** What the big button does in each state, so its name never promises something else. */
const CUT_IN: Record<Exclude<VoiceController["state"], "idle">, { label: string; caption: string }> = {
  user_speaking: { label: "Stop talking", caption: "Stop" },
  thinking: { label: "Cancel the answer", caption: "Cancel" },
  agent_speaking: { label: "Interrupt the agent", caption: "Interrupt" },
};

/** The voice stage: waveform, what the agent is doing, one big button, and a way to say something without a microphone. */
export function VoicePanel({
  voice,
  draft,
  onDraftChange,
  onSay,
  inputRef,
  activity,
  onBackToText,
}: {
  voice: VoiceController;
  draft: string;
  onDraftChange: (value: string) => void;
  onSay: (text: string) => void;
  inputRef: React.Ref<HTMLInputElement>;
  /** What the agent is doing right now (a step label), shown while it thinks. */
  activity: string | null;
  onBackToText: () => void;
}) {
  const inputId = useId();
  const ready = voice.status === "ready";
  const live = voice.kind === "realtime";
  const tone: WaveTone = voice.state === "user_speaking" ? "user" : voice.state === "agent_speaking" ? "agent" : "idle";
  const canCutIn = voice.state !== "idle";
  const action = voice.state !== "idle" ? CUT_IN[voice.state] : live ? { label: "Microphone is live", caption: "Live" } : { label: "Say it", caption: "Say it" };

  const headline =
    voice.status === "starting"
      ? "Starting voice…"
      : voice.state === "user_speaking"
        ? "Listening…"
        : voice.state === "thinking"
          ? (activity ?? "Thinking…")
          : voice.state === "agent_speaking"
            ? "Speaking. Interrupt any time."
            : live
              ? "Your microphone is live. Just talk."
              : "Pick a line below or type one, then say it.";

  if (voice.status === "failed") {
    return (
      <div role="alert" className="space-y-3 rounded-[16px] border border-danger/40 bg-danger-soft p-4 text-[14.5px]">
        <p className="font-medium text-danger">Voice could not start</p>
        <p className="text-ink-2">{voice.error}</p>
        <button type="button" onClick={onBackToText} className="h-9 rounded-[10px] border border-line bg-surface px-3.5 text-[14px] font-medium hover:border-line-strong">
          Switch to text
        </button>
      </div>
    );
  }

  const say = () => {
    if (draft.trim()) onSay(draft);
    else if (inputRef && "current" in inputRef) inputRef.current?.focus();
  };

  return (
    <section aria-label="Voice" className="space-y-3">
      <div className="rounded-[18px] border border-line bg-surface px-4 pb-3 pt-3">
        <p role="status" className="sr-only">
          {STATE_ANNOUNCEMENT[voice.state]}
        </p>
        <Waveform levelRef={voice.levelRef} tone={tone} />
        <p className="mt-1 text-center text-[14.5px] text-ink-2">{headline}</p>
      </div>

      <div className="flex items-center gap-3">
        <div className="flex w-[4.5rem] shrink-0 flex-col items-center gap-1">
          <button
            type="button"
            disabled={!ready || (live && !canCutIn)}
            onClick={canCutIn ? voice.interrupt : say}
            aria-label={action.label}
            className={`grid size-14 place-items-center rounded-full ${
              canCutIn ? "border border-danger/50 bg-danger-soft text-danger" : "bg-accent-fill text-on-accent hover:brightness-110"
            } disabled:bg-sunken disabled:text-ink-3`}
          >
            <Icon name={canCutIn ? "stop" : "mic"} size={24} />
          </button>
          <span className="text-[12.5px] text-ink-2" aria-hidden="true">
            {action.caption}
          </span>
        </div>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            say();
          }}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-[14px] border border-line bg-surface p-1.5 pl-3 focus-within:border-accent"
        >
          <label htmlFor={inputId} className="sr-only">
            {live ? "Type a line for the voice agent" : "Type what you would say"}
          </label>
          <input
            id={inputId}
            ref={inputRef}
            value={draft}
            onChange={(event) => onDraftChange(event.target.value)}
            disabled={!ready}
            maxLength={MAX_MESSAGE_LENGTH}
            placeholder={live ? "Or type a line" : "Type what you would say"}
            className="min-w-0 flex-1 bg-transparent py-1.5 text-[15.5px] outline-none placeholder:text-ink-3"
          />
          <button
            type="submit"
            disabled={!ready || !draft.trim()}
            className="h-9 shrink-0 rounded-[10px] bg-accent-fill px-3.5 text-[14px] font-medium text-on-accent hover:brightness-110 disabled:bg-sunken disabled:text-ink-3 disabled:hover:brightness-100"
          >
            Say it
          </button>
        </form>
      </div>

      <Suggestions label="Suggested lines to say" onPick={onSay} disabled={!ready} />

      <p className="text-[12.5px] leading-snug text-ink-3">
        {live ? (
          "Voice runs on OpenAI Realtime. Account and policy questions go to the same agent as text."
        ) : (
          <>
            Simulated voice: speech is scripted.
            <span className="hidden sm:inline"> The agent and its answers are real, but nothing you say out loud is heard until an OpenAI key is set.</span>
          </>
        )}
      </p>
    </section>
  );
}

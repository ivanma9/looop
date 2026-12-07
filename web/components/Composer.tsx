"use client";

import { useId } from "react";
import { MAX_MESSAGE_LENGTH } from "@/lib/limits";
import { Icon } from "./icons";
import { Suggestions } from "./Suggestions";

export function Composer({
  value,
  onChange,
  onSend,
  onStop,
  busy,
  inputRef,
}: {
  value: string;
  onChange: (value: string) => void;
  onSend: (text: string) => void;
  /** Abandons the turn that is running. */
  onStop: () => void;
  busy: boolean;
  inputRef: React.Ref<HTMLTextAreaElement>;
}) {
  const id = useId();
  const canSend = value.trim().length > 0 && !busy;

  const send = () => {
    if (canSend) onSend(value);
  };

  return (
    <div className="space-y-2.5">
      <Suggestions label="Suggested messages" onPick={onSend} disabled={busy} />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
        className="flex items-end gap-2 rounded-[16px] border border-line bg-surface p-2 focus-within:border-accent"
      >
        <label htmlFor={id} className="sr-only">
          Message to the support agent
        </label>
        <textarea
          id={id}
          ref={inputRef}
          value={value}
          rows={1}
          maxLength={MAX_MESSAGE_LENGTH}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              send();
            }
          }}
          placeholder={busy ? "The agent is working on your last message…" : "Ask about a refund, a plan limit, or an outage"}
          className="field-sizing-content max-h-40 min-h-9 flex-1 resize-none bg-transparent px-2 py-1.5 text-[15.5px] leading-[1.5] outline-none placeholder:text-ink-3"
        />
        {busy ? (
          <button
            type="button"
            onClick={onStop}
            aria-label="Stop the agent"
            className="grid size-10 shrink-0 place-items-center rounded-[12px] border border-danger/50 bg-danger-soft text-danger hover:brightness-95"
          >
            <Icon name="stop" size={19} />
          </button>
        ) : (
          <button
            type="submit"
            disabled={!canSend}
            aria-label="Send message"
            className="grid size-10 shrink-0 place-items-center rounded-[12px] bg-accent-fill text-on-accent hover:brightness-110 disabled:bg-sunken disabled:text-ink-3 disabled:hover:brightness-100"
          >
            <Icon name="send" size={19} />
          </button>
        )}
      </form>
    </div>
  );
}

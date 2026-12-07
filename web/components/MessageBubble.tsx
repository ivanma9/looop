"use client";

import { memo } from "react";
import { formatPercent } from "@/lib/format";
import { retractionLabel, type ChatMessage } from "@/lib/turn-reducer";
import { Icon, Spinner } from "./icons";

/** One message in the thread. `liveText` replaces the text while a voice agent is still speaking it. */
export const MessageBubble = memo(function MessageBubble({ message, liveText }: { message: ChatMessage; liveText: string | null }) {
  return message.role === "user" ? <UserBubble message={message} /> : <AgentReply message={message} liveText={liveText} />;
});

function UserBubble({ message }: { message: ChatMessage }) {
  return (
    <div className="enter flex flex-col items-end gap-1">
      <p
        data-pending={message.pending}
        className="max-w-[min(34rem,90%)] whitespace-pre-wrap break-words rounded-[18px] rounded-br-[6px] bg-accent-soft px-4 py-2.5 text-[15.5px] leading-[1.55] data-[pending=true]:opacity-70"
      >
        {message.mode === "voice" && (
          <>
            <Icon name="mic" size={15} className="mr-1.5 inline -translate-y-px text-accent" />
            <span className="sr-only">Spoken: </span>
          </>
        )}
        {message.text}
      </p>
      {message.status === "failed" && (
        <p className="flex items-center gap-1 text-[13px] text-danger">
          <Icon name="alert" size={13} />
          Not sent
        </p>
      )}
    </div>
  );
}

/** What the customer is saying right now, word by word (voice mode). */
export function LiveUserBubble({ text }: { text: string }) {
  return (
    <div className="flex justify-end">
      <p className="caret max-w-[min(34rem,90%)] whitespace-pre-wrap break-words rounded-[18px] rounded-br-[6px] bg-accent-soft/70 px-4 py-2.5 text-[15.5px] leading-[1.55] text-ink-2">
        <Icon name="mic" size={15} className="mr-1.5 inline -translate-y-px text-accent" />
        <span className="sr-only">Listening: </span>
        {text}
      </p>
    </div>
  );
}

/** Spoken filler such as "One moment, let me check." It never reaches the session history. */
export function LiveAgentLine({ text }: { text: string }) {
  return (
    <p className="caret reply max-w-[40rem] text-[15.5px] italic leading-[1.6] text-ink-2" data-status="draft">
      {text}
    </p>
  );
}

function AgentReply({ message, liveText }: { message: ChatMessage; liveText: string | null }) {
  const speaking = liveText !== null;
  const text = speaking ? liveText : message.text;
  const streaming = message.status === "draft" && !message.withheld;

  return (
    <article className="reply enter max-w-[40rem]" data-status={message.status} data-fresh={message.fresh} aria-label="Agent reply">
      {message.withheld ? (
        <p className="flex items-center gap-2 text-[14.5px] text-ink-3">
          <Spinner size={14} className="text-accent" />
          Getting the spoken answer ready
        </p>
      ) : (
        <>
          {text && (
            <p className={`whitespace-pre-wrap break-words text-[15.5px] leading-[1.6] ${streaming || speaking ? "caret" : ""}`}>{text}</p>
          )}
          {!speaking && <ReplyFooter message={message} />}
        </>
      )}
    </article>
  );
}

function ReplyFooter({ message }: { message: ChatMessage }) {
  switch (message.status) {
    case "draft":
      return <Note>Draft, not checked yet</Note>;

    case "checking":
      return (
        <div className="mt-2">
          <p className="flex items-center gap-2 text-[13.5px] font-medium text-accent">
            <Spinner size={14} />
            Checking against policy…
          </p>
          <div className="sweep mt-2 w-44" aria-hidden="true" />
        </div>
      );

    case "final":
      return <FinalFooter message={message} />;

    case "retracted":
      return (
        <div className="mt-2 space-y-2">
          <p className="flex items-center gap-1.5 text-[13.5px] font-medium text-danger">
            <Icon name="alert" size={15} />
            {retractionLabel(message.retraction?.reason)}
          </p>
          {message.retraction && (
            <details className="text-[13.5px] text-ink-2">
              <summary className="-mx-1 w-fit rounded px-1 hover:bg-sunken">What was pulled, and why</summary>
              <div className="mt-1.5 space-y-1.5">
                <p>{message.retraction.reason === "check_unavailable" ? "The check could not run, so the draft was held back." : message.retraction.reason}</p>
                <p className="whitespace-pre-wrap break-words text-ink-3 line-through decoration-danger/60">{message.retraction.draft}</p>
              </div>
            </details>
          )}
        </div>
      );

    case "interrupted":
      return (
        <Note>
          <Icon name="stop" size={13} className="mr-1 inline -translate-y-px" />
          {message.text ? "Interrupted by the customer" : "Interrupted before it was spoken"}
        </Note>
      );

    case "failed":
      return (
        <p className="mt-2 flex items-center gap-1.5 text-[13.5px] text-danger">
          <Icon name="alert" size={15} />
          Not verified. The reply was cut off, so treat it as unchecked.
        </p>
      );
  }
}

function FinalFooter({ message }: { message: ChatMessage }) {
  const tone = message.grounded ? "text-verified" : "text-warn";
  return (
    <div className="mt-2 space-y-2">
      <p className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[13.5px]">
        <span className={`inline-flex items-center gap-1.5 font-medium ${tone}`}>
          <Icon name="shield" size={15} />
          {message.grounded ? "Checked against policy" : "Not backed by policy"}
        </span>
        {message.confidence !== null && <span className="text-ink-2">{formatPercent(message.confidence)} confidence</span>}
      </p>
      {message.citations.length > 0 && (
        <ul aria-label="Sources" className="flex flex-wrap gap-x-2.5 gap-y-1.5">
          {message.citations.map((citation) => (
            <li key={citation.chunkId}>
              <span className="cite text-[13.5px]">
                {citation.docTitle} › {citation.section}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const Note = ({ children }: { children: React.ReactNode }) => <p className="mt-2 text-[13.5px] text-ink-3">{children}</p>;

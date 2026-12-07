"use client";

import { memo, useState } from "react";
import type { SessionView, SpanKind, Usage } from "@looop/shared";
import { formatMs, formatPercent, formatTokens, formatUsd } from "@/lib/format";
import { firstAudioMs, type SessionTotals, type TraceSpan, type Turn, type TurnMetrics, type VoiceLatency } from "@/lib/turn-reducer";
import { Icon } from "./icons";
import { Tag } from "./Tag";

/** What the agent did, how long it took and what it cost: updates live from the same events as the chat. */
export const ObservabilityDrawer = memo(function ObservabilityDrawer({
  turns,
  totals,
  voiceLatency,
  models,
  onClose,
}: {
  turns: Turn[];
  totals: SessionTotals;
  voiceLatency: Record<number, VoiceLatency>;
  models: SessionView["models"] | null;
  onClose: () => void;
}) {
  const newestFirst = [...turns].reverse();
  const voiceSimulated = models?.voice === "simulated";

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-line px-4">
        <h2 className="text-[15px] font-semibold">Observability</h2>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close observability panel"
          className="grid size-9 place-items-center rounded-[10px] text-ink-2 hover:bg-sunken hover:text-ink"
        >
          <Icon name="x" size={18} />
        </button>
      </div>

      <div className="scroll-area min-h-0 flex-1 overflow-y-auto">
        <section aria-label="Session totals" className="space-y-3 border-b border-line px-4 py-4">
          <h3 className="text-[14px] font-medium text-ink-2">Session totals</h3>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
            <Metric label="Turns" value={String(totals.turns)} />
            <Metric label="Time spent" value={formatMs(totals.totalMs)} />
            <Metric
              label="Tokens in / out"
              value={`${formatTokens(totals.inputTokens)} / ${formatTokens(totals.outputTokens)}`}
              estimated={totals.estimated}
            />
            <Metric label="Cost" value={formatUsd(totals.costUsd)} estimated={totals.estimated} />
          </dl>
          {models && (
            <p className="text-[13px] text-ink-3">
              {models.agentMocked ? `Mocked ${models.agent}: token counts and cost are estimates.` : `Model: ${models.agent}.`}{" "}
              {models.voice === "simulated" ? "Voice is simulated, so audio has no cost yet." : "Voice runs on OpenAI Realtime."}
            </p>
          )}
        </section>

        <section aria-label="Turns" className="divide-y divide-line">
          {newestFirst.length === 0 ? (
            <p className="px-4 py-6 text-[14px] text-ink-2">Send a message to see its trace: model calls, tool calls, retrieval scores and the guardrail verdict.</p>
          ) : (
            newestFirst.map((turn, index) => (
              <TurnTrace
                key={turn.id}
                turn={turn}
                number={turns.length - index}
                latest={index === 0}
                voiceSimulated={voiceSimulated}
                latency={turn.speechEndedAt === null ? undefined : voiceLatency[turn.speechEndedAt]}
              />
            ))
          )}
        </section>
      </div>
    </div>
  );
});

const TurnTrace = memo(function TurnTrace({
  turn,
  number,
  latest,
  voiceSimulated,
  latency,
}: {
  turn: Turn;
  number: number;
  latest: boolean;
  voiceSimulated: boolean;
  latency: VoiceLatency | undefined;
}) {
  // The newest turn starts open; once the reader toggles a turn their choice sticks.
  const [chosen, setChosen] = useState<boolean | null>(null);
  const open = chosen ?? latest;
  const { metrics } = turn;

  return (
    <details
      open={open}
      onToggle={(event) => {
        if (event.currentTarget.open !== open) setChosen(event.currentTarget.open);
      }}
      className="group px-4 py-3"
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md text-[14.5px] [&::-webkit-details-marker]:hidden">
        <Icon name="chevronRight" size={16} className="shrink-0 text-ink-3 transition-transform group-open:rotate-90" />
        <span className="font-medium">Turn {number}</span>
        <span className="min-w-0 flex-1 truncate text-ink-2">{turn.userText}</span>
        <span className="shrink-0 text-[13px] tabular-nums text-ink-3">
          {metrics ? formatMs(metrics.totalMs) : turn.status === "running" ? "running" : "cut off"}
        </span>
      </summary>

      <div className="mt-3 space-y-4 pl-6">
        {metrics ? (
          <TurnMetricsGrid turn={turn} metrics={metrics} voiceSimulated={voiceSimulated} latency={latency} />
        ) : (
          <p className="text-[14px] text-ink-2">
            {turn.status === "running" ? (turn.statusLabel ?? "Working on it…") : "This turn never reported its totals; the connection dropped first."}
          </p>
        )}

        {turn.spans.length > 0 && (
          <div>
            <h4 className="mb-1 text-[13.5px] font-medium text-ink-2">Spans</h4>
            <ul className="-mx-1.5 space-y-0.5">
              {turn.spans.map((span) => (
                <SpanRow key={span.spanId} span={span} turn={turn} />
              ))}
            </ul>
          </div>
        )}
      </div>
    </details>
  );
});

function TurnMetricsGrid({
  turn,
  metrics,
  voiceSimulated,
  latency,
}: {
  turn: Turn;
  metrics: TurnMetrics;
  voiceSimulated: boolean;
  latency: VoiceLatency | undefined;
}) {
  const { usage } = metrics;
  const firstAudio = firstAudioMs(latency);
  return (
    <>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
        <Metric label="Total latency" value={formatMs(metrics.totalMs)} />
        <Metric label="Time to first token" value={metrics.firstTokenMs === null ? "n/a" : formatMs(metrics.firstTokenMs)} />
        <Metric label="Tokens in" value={formatTokens(usage.inputTokens)} estimated={usage.estimated} />
        <Metric label="Tokens out" value={formatTokens(usage.outputTokens)} estimated={usage.estimated} />
        <Metric label="Cost" value={formatUsd(metrics.costUsd)} estimated={usage.estimated} />
        <Metric label="Confidence" value={metrics.confidence === null ? "n/a" : formatPercent(metrics.confidence)} />
        {turn.mode === "voice" && (
          <>
            <Metric label="Speech end → first audio" value={firstAudio === null ? "n/a" : formatMs(firstAudio)} />
            {latency?.answerMs != null && <Metric label="Speech end → answer audio" value={formatMs(latency.answerMs)} />}
          </>
        )}
      </dl>
      <div className="flex flex-wrap items-center gap-2">
        <Tag tone={metrics.outcome === "answered" ? "verified" : metrics.outcome === "escalated" ? "warn" : "danger"}>
          {metrics.outcome === "answered" ? "Answered" : metrics.outcome === "escalated" ? "Escalated" : "Failed"}
        </Tag>
        {turn.mode === "voice" && <Tag>{voiceSimulated ? "Voice turn, audio cost simulated" : "Voice turn"}</Tag>}
      </div>
    </>
  );
}

function Metric({ label, value, estimated }: { label: string; value: string; estimated?: boolean }) {
  return (
    <div>
      <dt className="text-[12.5px] text-ink-3">{label}</dt>
      <dd className="flex flex-wrap items-baseline gap-x-1.5 text-[15px] font-medium tabular-nums">
        {value}
        {estimated && <span className="text-[12px] font-normal text-ink-3">estimated</span>}
      </dd>
    </div>
  );
}

const KIND_TONE: Record<SpanKind, "accent" | "neutral" | "verified" | "warn"> = {
  llm: "accent",
  tool: "neutral",
  retrieval: "verified",
  guardrail: "warn",
};

function SpanRow({ span, turn }: { span: TraceSpan; turn: Turn }) {
  const [open, setOpen] = useState(false);

  // Position the span on the turn's timeline so slow steps stand out at a glance.
  const end = Math.max(turn.metrics?.totalMs ?? 0, ...turn.spans.map((s) => s.startedAt + s.durationMs - turn.startedAt), 1);
  const left = Math.min(100, Math.max(0, ((span.startedAt - turn.startedAt) / end) * 100));
  const width = Math.min(100 - left, Math.max(1.5, (span.durationMs / end) * 100));

  return (
    <li>
      <details onToggle={(event) => setOpen(event.currentTarget.open)} className="group/span rounded-md px-1.5 py-1 open:bg-sunken/60">
        <summary className="cursor-pointer list-none text-[14px] [&::-webkit-details-marker]:hidden">
          <span className="flex items-center gap-2">
            <Icon name="chevronRight" size={14} className="shrink-0 text-ink-3 transition-transform group-open/span:rotate-90" />
            <Tag tone={KIND_TONE[span.kind]}>{span.kind}</Tag>
            <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]">{span.name}</span>
            <span className="shrink-0 text-[13px] tabular-nums text-ink-2">{formatMs(span.durationMs)}</span>
          </span>
          <span className="relative mt-1.5 ml-[22px] block h-1.5 rounded-full bg-sunken group-open/span:bg-line" aria-hidden="true">
            <span className="absolute inset-y-0 rounded-full bg-accent/70" style={{ left: `${left}%`, width: `${width}%` }} />
          </span>
        </summary>
        {open && <SpanDetail span={span} />}
      </details>
    </li>
  );
}

function SpanDetail({ span }: { span: TraceSpan }) {
  const json = JSON.stringify(span.detail, null, 2);
  return (
    <div className="mt-2 space-y-2 pl-[22px]">
      {span.usage && <UsageLine usage={span.usage} costUsd={span.costUsd} />}
      <pre className="scroll-area max-h-72 overflow-auto rounded-[10px] bg-sunken p-3 font-mono text-[12.5px] leading-[1.5] whitespace-pre-wrap break-words">
        {json ?? "No detail recorded."}
      </pre>
    </div>
  );
}

function UsageLine({ usage, costUsd }: { usage: Usage; costUsd: number | null }) {
  return (
    <p className="text-[13px] text-ink-2">
      {formatTokens(usage.inputTokens)} in, {formatTokens(usage.outputTokens)} out
      {usage.cacheReadTokens > 0 && `, ${formatTokens(usage.cacheReadTokens)} from cache`}
      {costUsd !== null && `, ${formatUsd(costUsd)}`}
      {usage.estimated && " (estimated)"}
    </p>
  );
}

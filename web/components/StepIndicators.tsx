"use client";

import { formatMs } from "@/lib/format";
import type { RetrievalSummary, Step, Turn } from "@/lib/turn-reducer";
import { Icon, Spinner } from "./icons";

/** The work the agent did for one turn, in order: running, done (with duration) or failed (with attempts). */
export function StepIndicators({ turn }: { turn: Turn }) {
  if (turn.steps.length === 0) return null;
  return (
    <ol aria-label="Agent steps" className="space-y-2.5 py-1 pl-1">
      {turn.steps.map((step) => (
        <StepRow key={step.callId} step={step} retrieval={step.tool === "search_policies" ? turn.retrieval : null} />
      ))}
    </ol>
  );
}

function StepRow({ step, retrieval }: { step: Step; retrieval: RetrievalSummary | null }) {
  const tone = step.status === "failed" ? "font-medium text-danger" : step.status === "running" ? "text-ink" : "text-ink-2";
  const retried = step.status === "done" && (step.attempts ?? 1) > 1;

  return (
    <li className="step enter flex items-start gap-2.5 text-[14.5px]">
      <span className="mt-[2px] grid size-[18px] shrink-0 place-items-center">
        <Glyph status={step.status} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-baseline gap-x-2">
          <span className={tone}>{step.label}</span>
          {step.durationMs !== null && <span className="text-[13px] tabular-nums text-ink-3">{formatMs(step.durationMs)}</span>}
          {step.status === "failed" && step.attempts !== null && (
            <span className="text-[13px] text-danger">
              after {step.attempts} {step.attempts === 1 ? "attempt" : "attempts"}
            </span>
          )}
          {retried && <span className="text-[13px] text-verified">worked on attempt {step.attempts}</span>}
        </p>
        {step.status === "failed" && step.error && <p className="text-[13px] text-ink-2">{describeToolError(step.error)}</p>}
        {retrieval && <RetrievalLine retrieval={retrieval} />}
      </div>
    </li>
  );
}

function Glyph({ status }: { status: Step["status"] }) {
  if (status === "running") return <Spinner size={16} className="text-accent" />;
  const done = status === "done";
  return (
    <span className={`grid size-[18px] place-items-center rounded-full ${done ? "bg-verified-soft text-verified" : "bg-danger-soft text-danger"}`}>
      <Icon name={done ? "check" : "x"} size={12} />
      <span className="sr-only">{done ? "Done" : "Failed"}</span>
    </span>
  );
}

function RetrievalLine({ retrieval }: { retrieval: RetrievalSummary }) {
  const score = retrieval.topScore.toFixed(2);
  const threshold = retrieval.threshold.toFixed(2);
  const best = retrieval.hits[0];

  return retrieval.confident ? (
    <p className="text-[13px] text-ink-2">
      Best match {score}, needs {threshold}
      {best && (
        <>
          : {best.docTitle} › {best.section}
        </>
      )}
    </p>
  ) : (
    <p className="text-[13px] text-warn">Best match {score} is below the {threshold} needed, so the agent will not answer from policy.</p>
  );
}

function describeToolError(error: string): string {
  if (error === "timeout") return "The tool did not respond in time.";
  if (error === "invalid_input") return "The tool rejected its input.";
  return `Error: ${error}`;
}

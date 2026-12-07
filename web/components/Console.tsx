"use client";

import { useCallback, useRef, useState } from "react";
import type { Mode } from "@looop/shared";
import { countActiveFaults } from "@/lib/chaos";
import { useConsole } from "@/lib/use-console";
import { useMediaQuery } from "@/lib/use-media-query";
import { useVoice } from "@/lib/use-voice";
import { ChaosMenu } from "./ChaosMenu";
import { Chat } from "./Chat";
import { Composer } from "./Composer";
import { CustomerPicker } from "./CustomerPicker";
import { Icon, Spinner } from "./icons";
import { ModeToggle } from "./ModeToggle";
import { ObservabilityDrawer } from "./ObservabilityDrawer";
import { Popover } from "./Popover";
import { ServerUnreachable } from "./ServerUnreachable";
import { ContractTag, Tag, TierTag } from "./Tag";
import { VoicePanel } from "./VoicePanel";

/** The whole app: one conversation shared by text and voice, with the agent's work visible beside it. */
export function Console() {
  const c = useConsole();
  const { state, boot } = c;
  const ready = boot.status === "ready";

  const [mode, setMode] = useState<Mode>("text");
  const [draft, setDraft] = useState("");
  // null = follow the screen size (open on desktop, closed on phones) until the reader decides.
  const [drawerChoice, setDrawerChoice] = useState<boolean | null>(null);
  const wide = useMediaQuery("(min-width: 1024px)");
  const drawerOpen = drawerChoice ?? wide;
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const voiceInputRef = useRef<HTMLInputElement>(null);

  const voice = useVoice({
    active: ready && mode === "voice",
    realtime: ready && boot.models.voice === "realtime",
    runTurn: (text, meta) => c.send(text, "voice", meta),
    reportInterrupt: c.reportInterrupt,
    dispatch: c.dispatch,
    onGiveUp: (reason) => {
      setMode("text");
      c.dispatch({ type: "notice.shown", notice: { code: "voice_unavailable", message: reason, retryable: false, at: Date.now() } });
    },
  });

  const activeTurn = state.turns.findLast((turn) => turn.status === "running");
  const activity = activeTurn?.steps.findLast((step) => step.status === "running")?.label ?? activeTurn?.statusLabel ?? null;

  const sendText = (text: string) => {
    if (state.busy) return;
    if (text === draft) setDraft("");
    void c.send(text, "text");
  };
  const sayAloud = (text: string) => {
    if (text === draft) setDraft("");
    voice.say(text);
  };
  const pickCustomer = (introduction: string) => {
    setDraft(`${introduction} `);
    requestAnimationFrame(() => (mode === "voice" ? voiceInputRef : composerRef).current?.focus());
  };

  const closeDrawer = useCallback(() => setDrawerChoice(false), []);
  // A failed spoken turn is retried through the live voice agent; anything else goes out as text.
  const retry = () => c.retry(voice.status === "ready" ? voice.say : null);

  const drawerVisibility = drawerChoice === null ? "hidden lg:flex" : drawerChoice ? "flex" : "hidden";

  return (
    <div className="flex h-dvh flex-col">
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {state.announcement}
      </div>

      <header className="relative z-20 flex h-14 shrink-0 items-center gap-2 border-b border-line bg-surface px-3 sm:px-4">
        <h1 className="flex items-center gap-2.5 text-[16px] font-semibold">
          <BrandMark />
          <span className="hidden sm:inline">Acme Support</span>
        </h1>
        {boot.status === "ready" && (
          <div className="ml-2 hidden items-center gap-1.5 xl:flex">
            {boot.models.agentMocked && <Tag title={`Model calls are mocked with realistic latency (${boot.models.agent}) until an Anthropic key is set.`}>Mock model</Tag>}
            {boot.models.voice === "simulated" && <Tag title="Voice is scripted until an OpenAI key is set.">Simulated voice</Tag>}
          </div>
        )}

        <div className="ml-auto flex items-center gap-1 sm:gap-1.5">
          <ModeToggle mode={mode} onChange={setMode} disabled={!ready} />
          {ready && (
            <>
              <Popover label="Customers" icon="users" panelLabel="Demo customers">
                {(close) => (
                  <div className="space-y-3">
                    <p className="font-medium">Sign in as a demo customer</p>
                    <CustomerPicker
                      customers={c.customers}
                      onRetry={c.reloadCustomers}
                      onPick={(text) => {
                        pickCustomer(text);
                        close();
                      }}
                    />
                  </div>
                )}
              </Popover>
              <Popover label="Faults" icon="bolt" panelLabel="Fault injection" badge={countActiveFaults(c.chaos)}>
                {() => <ChaosMenu config={c.chaos} onChange={c.updateChaos} />}
              </Popover>
              <button
                type="button"
                onClick={c.newSession}
                title="Start a new session: clears this conversation and the verified customer"
                className="inline-flex h-9 items-center gap-2 rounded-[10px] px-2.5 text-[14px] font-medium text-ink-2 hover:bg-sunken hover:text-ink"
              >
                <Icon name="refresh" />
                <span className="hidden lg:inline">New session</span>
                <span className="sr-only lg:hidden">New session</span>
              </button>
              <button
                type="button"
                aria-expanded={drawerOpen}
                aria-controls="observability"
                onClick={() => setDrawerChoice(!drawerOpen)}
                className="inline-flex h-9 items-center gap-2 rounded-[10px] px-2.5 text-[14px] font-medium text-ink-2 hover:bg-sunken hover:text-ink aria-expanded:bg-sunken aria-expanded:text-ink"
              >
                <Icon name="panel" />
                <span className="hidden lg:inline">Trace</span>
                <span className="sr-only lg:hidden">Observability</span>
              </button>
            </>
          )}
        </div>
      </header>

      {boot.status === "booting" && (
        <div className="grid min-h-0 flex-1 place-items-center px-6">
          <p className="flex items-center gap-2.5 text-ink-2">
            <Spinner size={18} className="text-accent" />
            Connecting to the support server…
          </p>
        </div>
      )}

      {boot.status === "unreachable" && <ServerUnreachable apiBase={c.apiBase} message={boot.message} onRetry={c.retryConnection} />}

      {ready && (
        <div className="flex min-h-0 flex-1">
          <main className="flex min-w-0 flex-1 flex-col">
            <div className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-4 text-[14px] sm:px-6">
              {state.customer ? (
                <>
                  <Icon name="shield" size={17} className="shrink-0 text-verified" />
                  <span className="font-medium">{state.customer.name}</span>
                  <TierTag tier={state.customer.tier} />
                  <ContractTag status={state.customer.contractStatus} />
                </>
              ) : (
                <p className="truncate text-ink-2" title="Refunds and account answers need an email plus an order the customer owns.">
                  Not verified yet. The agent asks for an email and an order number before it touches an account.
                </p>
              )}
            </div>

            <Chat
              state={state}
              onRetry={retry}
              onStop={c.stop}
              onDismissNotice={() => c.dispatch({ type: "notice.dismissed" })}
              onNewSession={c.newSession}
              empty={
                <div className="space-y-6 pt-2">
                  <div className="space-y-2">
                    <h2 className="text-[22px] font-semibold leading-tight">Talk to Acme&apos;s support agent</h2>
                    <p className="max-w-[34rem] text-ink-2">
                      Sign in as a demo customer, then ask for a refund, a policy answer or something off-topic. Every step the agent takes shows up in the conversation and in the trace panel.
                    </p>
                  </div>
                  <section aria-labelledby="empty-customers" className="space-y-3">
                    <h3 id="empty-customers" className="text-[15px] font-medium">
                      Sign in as a demo customer
                    </h3>
                    <CustomerPicker wide customers={c.customers} onPick={pickCustomer} onRetry={c.reloadCustomers} />
                  </section>
                </div>
              }
            />

            <div className="shrink-0 border-t border-line bg-paper">
              <div className="mx-auto w-full max-w-[46rem] px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3 sm:px-6">
                {mode === "text" ? (
                  <Composer value={draft} onChange={setDraft} onSend={sendText} onStop={c.stop} busy={state.busy} inputRef={composerRef} />
                ) : (
                  <VoicePanel
                    voice={voice}
                    draft={draft}
                    onDraftChange={setDraft}
                    onSay={sayAloud}
                    inputRef={voiceInputRef}
                    activity={activity}
                    onBackToText={() => setMode("text")}
                  />
                )}
              </div>
            </div>
          </main>

          <aside
            id="observability"
            aria-label="Observability"
            onKeyDown={(event) => event.key === "Escape" && closeDrawer()}
            className={`${drawerVisibility} fixed inset-x-0 bottom-0 z-30 h-[min(34rem,72dvh)] flex-col rounded-t-[18px] border-t border-line bg-surface shadow-pop lg:static lg:z-auto lg:h-auto lg:w-[24rem] lg:shrink-0 lg:rounded-none lg:border-l lg:border-t-0 lg:shadow-none xl:w-[27rem]`}
          >
            <ObservabilityDrawer turns={state.turns} totals={state.totals} voiceLatency={state.voiceLatency} models={boot.models} onClose={closeDrawer} />
          </aside>
        </div>
      )}
    </div>
  );
}

function BrandMark() {
  return (
    <svg aria-hidden="true" viewBox="0 0 32 32" width="28" height="28" className="shrink-0">
      <rect width="32" height="32" rx="8" fill="var(--accent-fill)" />
      <rect x="9" y="12" width="3" height="8" rx="1.5" fill="var(--on-accent)" />
      <rect x="14.5" y="7" width="3" height="18" rx="1.5" fill="var(--on-accent)" />
      <rect x="20" y="10.5" width="3" height="11" rx="1.5" fill="var(--on-accent)" />
    </svg>
  );
}

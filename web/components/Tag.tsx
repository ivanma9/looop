import type { ContractStatus, Tier } from "@looop/shared";

type Tone = "neutral" | "accent" | "verified" | "warn" | "danger";

const TONES: Record<Tone, string> = {
  neutral: "bg-sunken text-ink-2",
  accent: "bg-accent-soft text-accent",
  verified: "bg-verified-soft text-verified",
  warn: "bg-warn-soft text-warn",
  danger: "bg-danger-soft text-danger",
};

export function Tag({ tone = "neutral", children, title }: { tone?: Tone; children: React.ReactNode; title?: string }) {
  return (
    <span title={title} className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[12.5px] font-medium ${TONES[tone]}`}>
      {children}
    </span>
  );
}

const TIER_LABEL: Record<Tier, string> = { basic: "Basic", pro: "Pro", enterprise: "Enterprise" };
const CONTRACT: Record<ContractStatus, { label: string; tone: Tone }> = {
  active: { label: "Active", tone: "verified" },
  expired: { label: "Expired", tone: "danger" },
  past_due: { label: "Past due", tone: "warn" },
};

export const TierTag = ({ tier }: { tier: Tier }) => <Tag tone="accent">{TIER_LABEL[tier]}</Tag>;

export const ContractTag = ({ status }: { status: ContractStatus }) => (
  <Tag tone={CONTRACT[status].tone}>{CONTRACT[status].label}</Tag>
);

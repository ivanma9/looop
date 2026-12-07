import type { ContractStatus, DemoCustomer, Tier } from "@looop/shared";

const DAY_MS = 86_400_000;

export interface SeedOrder {
  id: string;
  description: string;
  amountCents: number;
  /** Order age at seed time: purchased_at = now - daysAgo, so the demo never goes stale. */
  daysAgo: number;
}

export interface SeedCustomer {
  id: string;
  name: string;
  email: string;
  tier: Tier;
  contractStatus: ContractStatus;
  /** What this customer is good for demoing. */
  scenario: string;
  orders: SeedOrder[];
}

export const DEMO_CUSTOMERS: SeedCustomer[] = [
  {
    id: "C-1001",
    name: "Ava Chen",
    email: "ava@example.com",
    tier: "pro",
    contractStatus: "active",
    scenario: "Pro, active: refund within cap (ORD-5001) or over cap (ORD-5002)",
    orders: [
      { id: "ORD-5001", description: "Pro plan, monthly", amountCents: 12_000, daysAgo: 10 },
      { id: "ORD-5002", description: "Pro plan, annual seats add-on", amountCents: 48_000, daysAgo: 5 },
    ],
  },
  {
    id: "C-1002",
    name: "Ben Ortiz",
    email: "ben@example.com",
    tier: "basic",
    contractStatus: "active",
    scenario: "Basic, active: ORD-5004 is refundable, ORD-5003 is past the 14-day window",
    orders: [
      { id: "ORD-5003", description: "Basic plan, quarterly", amountCents: 3_500, daysAgo: 20 },
      { id: "ORD-5004", description: "Extra storage add-on", amountCents: 2_900, daysAgo: 3 },
    ],
  },
  {
    id: "C-1003",
    name: "Chloe Park",
    email: "chloe@example.com",
    tier: "enterprise",
    contractStatus: "active",
    scenario: "Enterprise, active: $900 refund inside the 60-day window and $1,000 cap (ORD-5005)",
    orders: [{ id: "ORD-5005", description: "Enterprise plan, monthly", amountCents: 90_000, daysAgo: 40 }],
  },
  {
    id: "C-1004",
    name: "Dev Patel",
    email: "dev@example.com",
    tier: "pro",
    contractStatus: "expired",
    scenario: "Pro, contract expired: refund denied (ORD-5006)",
    orders: [{ id: "ORD-5006", description: "Pro plan, monthly", amountCents: 9_900, daysAgo: 7 }],
  },
  {
    id: "C-1005",
    name: "Emma Rossi",
    email: "emma@example.com",
    tier: "basic",
    contractStatus: "past_due",
    scenario: "Basic, payment past due: refund denied (ORD-5007)",
    orders: [{ id: "ORD-5007", description: "Basic plan, monthly", amountCents: 1_900, daysAgo: 2 }],
  },
  {
    id: "C-1006",
    name: "Finn Walsh",
    email: "finn@example.com",
    tier: "enterprise",
    contractStatus: "active",
    scenario: "Enterprise, active: $1,500 order exceeds the $1,000 cap (ORD-5008)",
    orders: [{ id: "ORD-5008", description: "Enterprise plan, quarterly", amountCents: 150_000, daysAgo: 10 }],
  },
];

export const purchasedAt = (now: Date, daysAgo: number): Date => new Date(now.getTime() - daysAgo * DAY_MS);

/** What `GET /api/demo/customers` returns: the seed data with real dates relative to `now`. */
export function demoCustomersView(now: Date): DemoCustomer[] {
  return DEMO_CUSTOMERS.map((c) => ({
    name: c.name,
    email: c.email,
    tier: c.tier,
    contractStatus: c.contractStatus,
    scenario: c.scenario,
    orders: c.orders.map((o) => ({
      id: o.id,
      description: o.description,
      amountCents: o.amountCents,
      purchasedAt: purchasedAt(now, o.daysAgo).toISOString(),
    })),
  }));
}

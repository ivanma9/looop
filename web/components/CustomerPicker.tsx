"use client";

import { formatCents } from "@/lib/format";
import type { CustomersState } from "@/lib/use-console";
import { ContractTag, TierTag } from "./Tag";

/** The lines a customer would type to identify themselves; the agent verifies email plus an order they own. */
export const introduction = (email: string, orderId?: string) =>
  orderId ? `Hi, I'm ${email}, order ${orderId}.` : `Hi, I'm ${email}.`;

export function CustomerPicker({
  customers,
  onPick,
  onRetry,
  wide,
}: {
  customers: CustomersState;
  /** Receives the introduction to put in the message box. */
  onPick: (text: string) => void;
  onRetry: () => void;
  /** Two columns when there is room (the empty thread); a single list inside the header menu. */
  wide?: boolean;
}) {
  if (customers.status === "loading") return <p className="text-[14px] text-ink-2">Loading demo customers…</p>;

  if (customers.status === "error") {
    return (
      <div className="space-y-2 text-[14px]">
        <p className="text-ink-2">The demo customers could not be loaded.</p>
        <button type="button" onClick={onRetry} className="h-9 rounded-[10px] border border-line px-3 hover:border-line-strong">
          Try again
        </button>
      </div>
    );
  }

  return (
    <ul className={`grid gap-x-8 gap-y-4 ${wide ? "sm:grid-cols-2" : ""}`}>
      {customers.customers.map((customer) => (
        <li
          key={customer.email}
          className={`space-y-2 border-t border-line pt-3 first:border-t-0 first:pt-0 ${wide ? "sm:nth-2:border-t-0 sm:nth-2:pt-0" : ""}`}
        >
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-medium">{customer.name}</span>
            <TierTag tier={customer.tier} />
            <ContractTag status={customer.contractStatus} />
          </div>
          <p className="text-[13.5px] leading-snug text-ink-2">{customer.scenario}</p>
          <ul aria-label={`Orders for ${customer.name}`} className="flex flex-wrap gap-2">
            {(customer.orders.length > 0 ? customer.orders : [null]).map((order) => (
              <li key={order?.id ?? "email"}>
                <button
                  type="button"
                  onClick={() => onPick(introduction(customer.email, order?.id))}
                  className="inline-flex h-8 items-center gap-2 rounded-full border border-line px-3 text-[13.5px] hover:border-accent hover:bg-accent-soft"
                  title={order ? `${order.description}, ${customer.email}` : customer.email}
                >
                  {order ? (
                    <>
                      <span className="font-mono text-[12.5px]">{order.id}</span>
                      <span className="text-ink-2">{formatCents(order.amountCents)}</span>
                    </>
                  ) : (
                    <span>Use {customer.email}</span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        </li>
      ))}
    </ul>
  );
}

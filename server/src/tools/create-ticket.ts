import { randomBytes } from "node:crypto";
import type { CreateTicketInput, CreateTicketOutput } from "@looop/shared";
import type { ToolDefinition } from "./types";

export const createTicket: ToolDefinition<CreateTicketInput, CreateTicketOutput> = {
  name: "create_escalation_ticket",
  description:
    "Hand the conversation to a human by opening a support ticket. Use it when the customer asks for a person, when search_policies is not confident the documentation covers the question, when a refund is denied and the customer disputes it, or whenever you are unsure how to proceed. " +
    "`reason` is a short category (up to 200 characters). `summary` says what the customer wants and what has been tried (up to 2000 characters). `priority` is low, normal or high; use high for outages, security problems or enterprise customers. " +
    "It returns a ticketId. Tell the customer the id and that a human will follow up; after escalating, do not take further account actions.",

  async run(input, ctx) {
    // shortcut: a retry after a timeout that lands mid-insert can leave a duplicate ticket; add an idempotency key if tickets ever trigger paging.
    const ticketId = `T-${randomBytes(3).toString("hex").toUpperCase()}`;
    await ctx.db.query(
      `INSERT INTO tickets (id, session_id, customer_id, reason, summary, priority) VALUES ($1, $2, $3, $4, $5, $6)`,
      [ticketId, ctx.sessionId, ctx.session.customer?.customerId ?? null, input.reason, input.summary, input.priority],
    );
    return { ticketId, status: "open" };
  },
};

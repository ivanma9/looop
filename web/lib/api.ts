import {
  ApiError,
  CreateSessionResponse,
  DemoCustomer,
  RealtimeTokenResponse,
  SessionView,
  type ChaosConfig,
  type InterruptBody,
} from "@looop/shared";
import { z } from "zod";

export const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8787";

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function toApiError(response: Response): Promise<ApiRequestError> {
  const parsed = ApiError.safeParse(await response.json().catch(() => null));
  const detail = parsed.success ? (parsed.data.message ?? parsed.data.error) : `HTTP ${response.status}`;
  return new ApiRequestError(response.status, detail);
}

async function request<S extends z.ZodType>(path: string, schema: S, init: RequestInit = {}): Promise<z.output<S>> {
  const headers = new Headers(init.headers);
  // Fastify answers 400 to a JSON content-type with an empty body, so only declare JSON when sending some.
  if (init.body !== undefined) headers.set("content-type", "application/json");
  const response = await fetch(`${API_BASE}${path}`, { ...init, headers });
  if (!response.ok) throw await toApiError(response);
  const text = await response.text();
  return schema.parse(text ? JSON.parse(text) : undefined);
}

export const createSession = () => request("/api/sessions", CreateSessionResponse, { method: "POST" });

export const getSession = (id: string) => request(`/api/sessions/${encodeURIComponent(id)}`, SessionView);

export const getDemoCustomers = () => request("/api/demo/customers", z.array(DemoCustomer));

export async function putChaos(id: string, config: ChaosConfig): Promise<void> {
  await request(`/api/sessions/${encodeURIComponent(id)}/chaos`, z.unknown(), { method: "PUT", body: JSON.stringify(config) });
}

export async function postInterrupt(id: string, body: InterruptBody): Promise<void> {
  await request(`/api/sessions/${encodeURIComponent(id)}/interrupt`, z.unknown(), { method: "POST", body: JSON.stringify(body) });
}

/** A short-lived Realtime key, or null when the server runs simulated voice (501 voice_simulated). */
export async function fetchRealtimeToken(): Promise<RealtimeTokenResponse | null> {
  const response = await fetch(`${API_BASE}/api/realtime/token`, { method: "POST" });
  if (response.status === 501) return null;
  if (!response.ok) throw await toApiError(response);
  return RealtimeTokenResponse.parse(await response.json());
}

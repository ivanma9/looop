import { randomUUID } from "node:crypto";
import { ChaosConfig } from "@looop/shared";
import type { Db } from "../db/pool";
import { newState, type Session } from "./state";

/** Sessions live in Postgres so a server restart doesn't strand a conversation. */
export class SessionStore {
  // shortcut: in-process per-session mutex, so this only holds with a single server instance; use an advisory lock or a queue to scale out.
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(private readonly db: Db) {}

  async create(): Promise<string> {
    const id = `sess-${randomUUID()}`;
    await this.db.query("INSERT INTO sessions (id, state) VALUES ($1, $2::jsonb)", [id, JSON.stringify(newState())]);
    return id;
  }

  async get(id: string): Promise<Session | null> {
    const { rows } = await this.db.query("SELECT state, history, transcript FROM sessions WHERE id = $1", [id]);
    const row = rows[0];
    if (!row) return null;
    return {
      id,
      state: { ...newState(), ...row.state, chaos: ChaosConfig.parse(row.state.chaos ?? {}) },
      history: row.history,
      transcript: row.transcript,
    };
  }

  /** Writes everything except `chaos`: a toggle flipped mid-turn is kept, not overwritten by the turn's stale copy. */
  async save(s: Session): Promise<void> {
    await this.db.query(
      `UPDATE sessions
          SET state = $2::jsonb || jsonb_build_object('chaos', state -> 'chaos'),
              history = $3::jsonb, transcript = $4::jsonb, updated_at = now()
        WHERE id = $1`,
      [s.id, JSON.stringify(s.state), JSON.stringify(s.history), JSON.stringify(s.transcript)],
    );
  }

  async setChaos(id: string, chaos: ChaosConfig): Promise<boolean> {
    const { rowCount } = await this.db.query(
      "UPDATE sessions SET state = jsonb_set(state, '{chaos}', $2::jsonb), updated_at = now() WHERE id = $1",
      [id, JSON.stringify(chaos)],
    );
    return rowCount === 1;
  }

  /** Runs `fn` after every earlier call for the same session has finished. */
  withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const result = (this.locks.get(id) ?? Promise.resolve()).then(fn, fn);
    const tail = result.catch(() => undefined);
    this.locks.set(id, tail);
    void tail.then(() => {
      if (this.locks.get(id) === tail) this.locks.delete(id);
    });
    return result;
  }
}

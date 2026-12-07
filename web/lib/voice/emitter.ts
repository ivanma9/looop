export interface Emitter<Events extends object> {
  on<K extends keyof Events>(event: K, handler: (payload: Events[K]) => void): () => void;
  emit<K extends keyof Events>(event: K, payload: Events[K]): void;
}

export function createEmitter<Events extends object>(): Emitter<Events> {
  const handlers: { [K in keyof Events]?: Set<(payload: Events[K]) => void> } = {};

  return {
    on(event, handler) {
      (handlers[event] ??= new Set()).add(handler);
      return () => {
        handlers[event]?.delete(handler);
      };
    },
    emit(event, payload) {
      handlers[event]?.forEach((handler) => handler(payload));
    },
  };
}

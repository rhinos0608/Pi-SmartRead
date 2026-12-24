/**
 * Session-scoped advisory hint deduplication.
 *
 * Each advisory hint category fires at most once per Pi session. Dedup keys
 * are stable semantic IDs owned by the hint emitter (e.g. "bash.grep-search"),
 * never dynamically rendered hint text, so reworded or parameterized hints
 * still dedupe to their category.
 *
 * Lifetime: one HintDeduper per ActivationState, scoped to the Pi SESSION ID
 * (not per activation). Emitted ids are persisted in native custom session
 * entries (src/runtime/hint-session-budget.ts) tagged by session id; on
 * session_start the deduper hydrates ids persisted under the current session
 * id. Reload/resume of the same id retains the original budget; a new or
 * forked session id gets a fresh budget (copied parent entries are tagged
 * with the parent id and never match). Lifecycle hooks also reset on
 * session_shutdown so state never leaks across activations.
 */

export interface HintDeduper {
  /** True exactly once per id, then false for the rest of the session. */
  shouldShow(id: string): boolean;
  /** Marks ids as already shown WITHOUT showing them (session hydration). */
  hydrate(ids: readonly string[]): void;
  /** Clears emitted ids (session start/restart semantics). */
  reset(): void;
  /** Emitted ids in emission order (diagnostics and tests). */
  emittedIds(): string[];
}

export function createHintDeduper(): HintDeduper {
  const emitted = new Set<string>();
  const order: string[] = [];
  return {
    shouldShow(id: string): boolean {
      if (emitted.has(id)) return false;
      emitted.add(id);
      order.push(id);
      return true;
    },
    hydrate(ids: readonly string[]): void {
      for (const id of ids) {
        if (typeof id !== "string" || id.length === 0 || emitted.has(id)) continue;
        emitted.add(id);
        order.push(id);
      }
    },
    reset(): void {
      emitted.clear();
      order.length = 0;
    },
    emittedIds(): string[] {
      return [...order];
    },
  };
}
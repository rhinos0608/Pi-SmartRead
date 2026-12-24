/**
 * Native-session persistence for the advisory hint budget.
 *
 * Emitted hint ids are stored in Pi custom session entries — created via
 * `pi.appendEntry()`, which does NOT put entries into the LLM context —
 * tagged with the Pi session id. On session_start the deduper hydrates ids
 * persisted under the CURRENT session id, so:
 *  - reload/resume of the same session id retains its original budget,
 *    even after a process restart;
 *  - a new session (fresh id) gets a fresh budget;
 *  - a fork gets a distinct budget even when parent entries were copied,
 *    because copied entries are tagged with the parent's session id and
 *    never match the fork's new id.
 *
 * Only stable hint category ids and the session id are stored — no secrets,
 * no transcripts, no new files beyond the native session entry. Every access
 * is fail-open: hosts without a session manager (tests, RPC contexts) or a
 * throwing appendEntry must never change actual tool output.
 */

export const SMARTREAD_HINT_BUDGET_ENTRY = "smartread.hint-budget";

export interface HintBudgetEntryData {
  /** Pi session id the emitted id belongs to; forked/copied entries keep the parent id. */
  sessionId: string;
  /** Stable semantic hint category id (never rendered text). */
  hintId: string;
}

interface SessionManagerLike {
  getSessionId?: () => unknown;
  getEntries?: () => unknown;
}

interface SessionEntryLike {
  type?: unknown;
  customType?: unknown;
  data?: unknown;
}

/** Current session id, or null when unavailable (missing manager, ephemeral, throwing). */
export function resolveSessionId(sessionManager: unknown): string | null {
  try {
    const id = (sessionManager as SessionManagerLike | undefined)?.getSessionId?.();
    return typeof id === "string" && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

/**
 * Hint ids persisted under `sessionId` in native custom session entries.
 * Entries tagged with any other session id (e.g. fork copies of parent
 * entries) are ignored. Fail-open: malformed or missing state yields [].
 */
export function collectPersistedHintIds(sessionManager: unknown, sessionId: string): string[] {
  const ids: string[] = [];
  try {
    const entries = (sessionManager as SessionManagerLike | undefined)?.getEntries?.();
    if (!Array.isArray(entries)) return ids;
    for (const entry of entries) {
      const e = entry as SessionEntryLike | null;
      if (!e || e.type !== "custom" || e.customType !== SMARTREAD_HINT_BUDGET_ENTRY) continue;
      const data = e.data as HintBudgetEntryData | null;
      if (!data || data.sessionId !== sessionId) continue;
      if (typeof data.hintId === "string" && data.hintId.length > 0 && !ids.includes(data.hintId)) {
        ids.push(data.hintId);
      }
    }
  } catch {
    /* fail-open */
  }
  return ids;
}

/**
 * Persister bound to one session id: appends a native custom entry per
 * emitted hint id. Fail-open — a missing appendEntry or a throwing one is
 * a silent no-op so tool output is never affected.
 */
export function createSessionHintPersister(
  pi: { appendEntry?: (customType: string, data?: unknown) => void },
  sessionId: string,
): (hintId: string) => void {
  return (hintId: string) => {
    try {
      if (typeof pi?.appendEntry === "function") {
        pi.appendEntry(SMARTREAD_HINT_BUDGET_ENTRY, { sessionId, hintId } satisfies HintBudgetEntryData);
      }
    } catch {
      /* fail-open: persistence errors must never change tool output */
    }
  };
}
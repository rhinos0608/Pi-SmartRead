/**
 * Extension lifecycle — shared activation state, watcher, shutdown.
 *
 * Owns the ordered bootstrap prerequisites: shared state creation,
 * synchronous evidence-resolver bind, file-watcher start (with
 * revision-based invalidation order), and session_shutdown cleanup.
 * All best-effort catches and the watcher invalidation order match the
 * original src/index.ts activation path.
 */
import { relative, resolve } from "node:path";
import { resolveEditMode, type EditMode } from "@rhinos0608/pi-workspace-protocol";
import { resetContextHygieneTracker } from "./runtime/context-hygiene.js";
import { createDoomLoopState } from "./runtime/doom-loop.js";
import { resolveBashContextGuardConfig } from "./runtime/bash-context-guard.js";
import { createHintDeduper, type HintDeduper } from "./runtime/hint-dedup.js";
import {
  collectPersistedHintIds,
  createSessionHintPersister,
  resolveSessionId,
} from "./runtime/hint-session-budget.js";
import { loadExperimentalConfig, resolveBashMisuseHintsEnabled } from "./config.js";
import { invalidateFsScanCache } from "./workspace/fs-scan-cache.js";
import { startWatching } from "./runtime/file-watcher.js";
import type { ContextGraph } from "./context-graph.js";
import {
  getSharedEvidenceResolver,
  getSharedContextGraphAsync,
  invalidateSharedGraph,
  resetSharedContextGraph,
} from "./mcp-registry.js";
import { getSemanticIndex } from "./indexing/semantic-index-registry.js";
import { getIncrementalIndex } from "./indexing/incremental-index.js";
import { resetLSPBridge, shutdownAllManagers } from "./lsp/lsp-bridge.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { captureAffordanceSelectors, type AffordanceSelectors } from "./runtime/affordances.js";

export interface ActivationState {
  hygieneTracker: ReturnType<typeof resetContextHygieneTracker>;
  doomLoopState: ReturnType<typeof createDoomLoopState>;
  bashContextGuardConfig: ReturnType<typeof resolveBashContextGuardConfig>;
  bashMisuseHintsEnabled: boolean;
  /** Session-scoped advisory-hint dedup; reset on session start/shutdown. */
  hintDedup: HintDeduper;
  /** Current Pi session id for hint-budget persistence; null when unavailable. */
  hintSessionId: string | null;
  /** Persists emitted hint ids into native session entries; fail-open, null when unavailable. */
  hintBudgetPersist: ((hintId: string) => void) | null;
  watchState: { stop: (() => void) | undefined };
  freshGraphGetter: (root?: string) => Promise<ContextGraph>;
  languageIntelligenceDispose: (() => void) | null;
  /** von judge sidecar shutdown; set by registerJudgeCommandStep, run on session_shutdown. */
  judgeSidecarDispose: (() => unknown) | null;
  /** Set true once the runtime grep tool is registered; read at event time. */
  grepRegisteredRef: { current: boolean };
  /** Read anchor dialect resolved once at activation; threaded to all render code. */
  editMode: EditMode;
  affordanceSelectors: AffordanceSelectors;
}

/** Read display may use hashes independently of the mutation schema. */
export function resolveReadAnchorMode(env: Record<string, string | undefined>): EditMode {
  const anchors = ["1", "true", "yes", "on"].includes((env.PI_HASHLINE_ANCHORS ?? "").trim().toLowerCase());
  return anchors ? "hashline" : resolveEditMode(env).mode;
}

export function createActivationState(): ActivationState {
  return {
    hygieneTracker: resetContextHygieneTracker(),
    doomLoopState: createDoomLoopState(),
    bashContextGuardConfig: resolveBashContextGuardConfig(),
    bashMisuseHintsEnabled: resolveBashMisuseHintsEnabled(loadExperimentalConfig()),
    hintDedup: createHintDeduper(),
    hintSessionId: null,
    hintBudgetPersist: null,
    watchState: { stop: undefined },
    // WP-5: single lazy ContextGraph getter so a graph-dependent call never
    // receives an unbuilt graph. Invalidation is revision-based inside
    // mcp-registry rather than a boolean flag; concurrent calls coalesce.
    freshGraphGetter: async (root = process.cwd()) => getSharedContextGraphAsync(root),
    languageIntelligenceDispose: null,
    judgeSidecarDispose: null,
    grepRegisteredRef: { current: false },
    editMode: resolveReadAnchorMode(process.env),
    affordanceSelectors: captureAffordanceSelectors(),
  };
}

/** Bind the live evidence resolver synchronously when a bus is present. Best-effort. */
export function bindEvidenceResolverSync(pi: {
  events?: unknown;
}): void {
  const events = pi.events as
    | { emit: (c: string, d: unknown) => void; on: (c: string, h: (d: unknown) => void) => () => void }
    | undefined;
  if (events && typeof events.on === "function") {
    try {
      getSharedEvidenceResolver(events);
    } catch {
      /* best-effort */
    }
  }
}

/**
 * Start the file watcher. Invalidation order is authoritative:
 * fs-scan cache → semantic index → incremental index → shared graph.
 */
export function startFileWatcher(state: ActivationState, cwd = process.cwd()): void {
  state.watchState.stop?.();
  state.watchState.stop = undefined;
  try {
    state.watchState.stop = startWatching(cwd, (dirtyPaths) => {
      for (const p of dirtyPaths) {
        invalidateFsScanCache(resolve(cwd, p));
      }
      // WP-5: invalidate semantic index file states for affected paths
      try {
        for (const p of dirtyPaths) {
          const target = resolve(cwd, p);
          const semIdx = getSemanticIndex(target);
          if (semIdx) semIdx.markFilesStale([relative(semIdx.root, target)]);
        }
      } catch {
        /* semantic index may not exist */
      }
      // WP-5: invalidate incremental index cache entries
      try {
        const incIdx = getIncrementalIndex(cwd);
        incIdx.invalidate();
      } catch {
        /* incremental index may not exist */
      }
      // WP-5: the workspace changed — the shared graph is stale until rebuilt.
      invalidateSharedGraph();
    });
  } catch (err) {
    console.warn(`[SmartRead] File watcher failed to start: ${(err as Error).message}`);
  }
}

/**
 * Bind advisory hint state to the Pi SESSION ID on session_start.
 *
 * The deduper resets, then hydrates hint ids persisted in native custom
 * session entries tagged with the CURRENT session id. Consequences:
 *  - reload/resume of the same session id retains its original budget
 *    (even across process restarts, because entries persist in the session file);
 *  - a new session id gets a fresh budget;
 *  - a fork gets a distinct budget even when parent entries were copied,
 *    since copied entries carry the parent's id and never match.
 * Fail-open: hosts without a session manager (tests, RPC) stay in-memory only.
 */
export function registerAdvisorySessionReset(pi: ExtensionAPI, state: ActivationState): void {
  pi.on("session_start", (_event, ctx) => {
    state.hintDedup.reset();
    const sessionManager = (ctx as { sessionManager?: unknown } | undefined)?.sessionManager;
    const sessionId = resolveSessionId(sessionManager);
    state.hintSessionId = sessionId;
    state.hintBudgetPersist = sessionId ? createSessionHintPersister(pi, sessionId) : null;
    if (sessionId) {
      state.hintDedup.hydrate(collectPersistedHintIds(sessionManager, sessionId));
    }
  });
}

/** Language servers and the von sidecar are long-lived; stop them on session_shutdown. */
export function registerShutdownHandler(
  pi: ExtensionAPI,
  state: ActivationState,
): void {
  pi.on("session_shutdown", async () => {
    state.hintDedup.reset();
    state.hintSessionId = null;
    state.hintBudgetPersist = null;
    try {
      state.languageIntelligenceDispose?.();
    } catch {
      /* ignore */
    }
    state.languageIntelligenceDispose = null;
    try {
      await state.judgeSidecarDispose?.();
    } catch {
      /* ignore */
    }
    state.judgeSidecarDispose = null;
    state.watchState.stop?.();
    state.watchState.stop = undefined;
    try {
      resetSharedContextGraph();
    } catch {
      /* may not be loaded */
    }
    await shutdownAllManagers();
    resetLSPBridge();
  });
}

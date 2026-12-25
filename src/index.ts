import { registerTopLevelGrepLineage } from "./search/grep-top-level-lineage.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ensureHashlineReady } from "./utils.js";
import "./mcp-registry.js"; // registers skill, graph_mutate, git_notes with ToolRegistry
import {
  bindEvidenceResolverSync,
  createActivationState,
  registerAdvisorySessionReset,
  registerShutdownHandler,
  startFileWatcher,
} from "./extension-lifecycle.js";
import {
  handleContext,
  handleToolCall,
  handleToolResult,
} from "./extension-result-pipeline.js";
import {
  initInternalUrlHandlers,
  installResolverAndProviderBestEffort,
  registerCoreTools,
  registerFindTool,
  registerGrepTool,
  registerInspectTool,
  registerLanguageIntelligenceCommandStep,
  registerJudgeCommandStep,
  registerLspTool,
  registerReadTool,
  registerRepositoryIntelligenceBestEffort,
  registerSessionHooksWithDoomReset,
} from "./extension-registration.js";
import { registerSkillSync } from "./runtime/skill-sync-hook.js";

// Internal URL router re-exports (enables external consumers to use skill://, memory://, graph:// URLs)
export {
  isInternalUrl,
  resolveUrl,
  parseInternalUrl,
  registerHandler,
  getHandler,
} from "./protocols/internal-url-router.js";
export { resolveSkillUrl, resolveMemoryUrl, resolveGraphUrl } from "./protocols/internal-url-router.js";

// Workspace evidence resolver
export { createEvidenceResolver } from "./evidence/workspace-evidence-resolver.js";
export {
  buildInspectToolForExtension,
  registerInspectToolWithBus,
  getSharedEvidenceResolver,
} from "./mcp-registry.js";

// ── File-read cache API (re-exported for external use) ───────────────────
export {
  recordContiguous,
  recordSparse,
  getSnapshot,
  invalidate,
  clearSession,
  resolveSessionKey,
} from "./read/file-read-cache.js";
export type { FileSnapshot, SearchMatchEntry } from "./read/file-read-cache.js";

// ── Code summary API ───────────────────────────────────────────────
export { summarizeCode, renderSummary, canSummarize } from "./structural/code-summary.js";
export type { SummaryOptions, SummarySegment, SummaryResult } from "./structural/code-summary.js";

// Preserve the public helper path: tests import lspUriToPath from src/index.js.
export { lspUriToPath } from "./extension-registration.js";

// Fire-and-forget hashline init at module load time
ensureHashlineReady().catch((err) => console.error("[SmartRead] hashline init failed:", err));

export default async function (pi: ExtensionAPI) {
  // ── Initialise internal URL handlers (skill://, memory://, graph://) ──
  initInternalUrlHandlers();

  // ── Shared activation state ──────────────────────────────────────
  const state = createActivationState();

  // Bind the live evidence resolver synchronously when a bus is present,
  // BEFORE any tool can execute.
  bindEvidenceResolverSync(pi);

  // Language servers are long-lived; stop them on session_shutdown.
  registerShutdownHandler(pi, state);

  // Advisory hint dedup is session-scoped: reset on session start/shutdown.
  registerAdvisorySessionReset(pi, state);

  // ── Event hooks (ordered result pipeline) ────────────────────────

  // 1. tool_call: feed doom-loop detector (returns undefined).
  pi.on("tool_call", (event: any) => handleToolCall(state, event));

  // 2. tool_result: ordered named transforms (undefined when unchanged).
  pi.on("tool_result", (event: any, ctx): Promise<any> => handleToolResult(state, event, ctx?.cwd));

  // 3. context: apply stale markers (undefined when unchanged).
  pi.on("context", (event: any): any => handleContext(state, event));

  // ── Tool registration (ordered bootstrap) ────────────────────────

  // 1. Session hooks: eager repo-map generation + startup injection
  registerSessionHooksWithDoomReset(pi, state);
  registerSkillSync(pi);

  // 2. Inspect: unconditionally replace the eager MCP fallback.
  registerInspectTool(state);

  // 2.5 Grep: unconditionally replace the eager MCP fallback.
  const grepCompactSetting = process.env.PI_SMARTREAD_GREP_COMPACT_CONTEXT_V1;
  // Default on only for a known setting; explicit 0 or unrecognized values opt out.
  const grepCompactGate = grepCompactSetting === undefined || grepCompactSetting === "1" ? registerTopLevelGrepLineage(pi) : undefined;
  registerGrepTool(state, grepCompactGate);
  registerLspTool(state, state.affordanceSelectors);

  // 3. Core tools: the loop iterates all tools from ToolRegistry.getAll().
  registerCoreTools(pi);

  // 3.5 Read: override the builtin read with the enriched wrapper.
  registerReadTool(pi, state);

  // 3.55 Find: override the builtin find with SmartRead ranked find.
  registerFindTool(pi);

  // 3.6 Grep and inspect cover workspace discovery; shell remains available for exceptional cases.
  // Deferred to session_start: the host loader invokes the extension factory
  // before getActiveTools/setActiveTools bind, so factory-time filtering
  // crashes startup. Compatibility: hosts before active-tool controls lack
  // these methods — no-op. Throwing pre-bind stubs must also no-op without
  // failing session-start.
  pi.on("session_start", (_event, ctx) => {
    // In-process subagents have their own cwd; never watch the host checkout.
    startFileWatcher(state, ctx?.cwd);
    try {
      if (typeof pi.getActiveTools === "function" && typeof pi.setActiveTools === "function") {
        pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "ls"));
      }
    } catch {
      // Host APIs unavailable or throwing pre-bind — leave tools unchanged.
    }
  });

  // 3.8 RepositoryIntelligenceService singleton (best-effort).
  registerRepositoryIntelligenceBestEffort();

  // 4. Versioned evidence RPC resolver install (best-effort, background).
  registerLanguageIntelligenceCommandStep(pi);
  registerJudgeCommandStep(pi, state);
  installResolverAndProviderBestEffort(pi, state);
}

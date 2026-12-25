/**
 * Post-edit LSP diagnostics fallback.
 *
 * Pi-SmartEdit owns post-mutation LSP/compiler diagnostics for its own
 * `edit` tool and the native `write` tool. When Pi-SmartEdit is not
 * installed (or simply did not claim a given toolCallId), Pi-SmartRead
 * falls back to collecting *LSP-only* diagnostics (no compiler subprocess
 * — that stays out of scope here) and appends them to the tool result so
 * the model still sees them.
 *
 * This module must never throw out of its public entry point and must
 * never block the tool_result hotpath indefinitely — every LSP call is
 * best-effort and bounded by a hard timeout.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getLSPBridge, type LSPDiagnostic } from "../lsp/lsp-bridge.js";
import { isDiagnosticsClaimed } from "./mutation-ownership.js";

/** Minimal shape of the native write/edit tool_result event we act on. */
export interface PostEditToolResultEvent {
  toolName: string;
  toolCallId: string;
  isError?: boolean;
  input?: { path?: unknown; [key: string]: unknown };
  content?: unknown[];
  /** Working directory to resolve `input.path` and the LSP project root against. */
  cwd?: string;
}

export interface PostEditFallbackResult {
  content: unknown[];
}

export interface PostEditFallbackOptions {
  /** Max time to wait for fresh diagnostics to arrive, in ms. Default 3000. */
  waitMs?: number;
  /** Poll interval while waiting for diagnostics, in ms. Default 150. */
  pollIntervalMs?: number;
}

const DEFAULT_WAIT_MS = 3000;
const MAX_DIAGNOSTIC_LINES = 12;

const SEVERITY_NAMES: Record<number, string> = {
  1: "error",
  2: "warning",
  3: "info",
  4: "hint",
};

function severityName(severity: number | undefined): string {
  if (severity === undefined) return "note";
  return SEVERITY_NAMES[severity] ?? "note";
}

/**
 * Format a bounded (<= MAX_DIAGNOSTIC_LINES lines) diagnostics block for
 * appending to tool_result content.
 */
export function formatDiagnosticsBlock(diagnostics: LSPDiagnostic[], filePath: string): string | undefined {
  if (diagnostics.length === 0) return undefined;
  const lines: string[] = [`[LSP diagnostics: ${filePath}]`];
  // Exact duplicate findings from multiple publishing servers carry no new signal.
  const unique = [...new Map(diagnostics.map(d => [JSON.stringify([d.range, d.severity, d.message]), d])).values()];
  const maxEntries = MAX_DIAGNOSTIC_LINES - (unique.length > MAX_DIAGNOSTIC_LINES - 1 ? 2 : 1);
  const shown = unique.slice(0, maxEntries);
  for (const d of shown) {
    const loc = d.range ? `${d.range.start.line + 1}:${d.range.start.character + 1}` : "?";
    const message = d.message.replace(/\r\n?|\n/g, " ");
    lines.push(`  ${severityName(d.severity)} ${loc} ${message}`);
  }
  const remaining = unique.length - shown.length;
  if (remaining > 0 && lines.length < MAX_DIAGNOSTIC_LINES) {
    lines.push(`  ...and ${remaining} more`);
  }
  return lines.join("\n");
}

/**
 * Run the LSP-only post-edit diagnostics fallback for a successful native
 * write/edit tool_result whose toolCallId was NOT claimed by Pi-SmartEdit.
 *
 * Resolves to `undefined` (no-op) on any failure, unavailability, or when
 * there is simply nothing to report — callers should treat `undefined` as
 * "leave the tool result untouched".
 */
export async function runPostEditDiagnosticsFallback(
  event: PostEditToolResultEvent,
  opts: PostEditFallbackOptions = {},
): Promise<PostEditFallbackResult | undefined> {
  try {
    if (event.isError) return undefined;
    if (event.toolName !== "write" && event.toolName !== "edit") return undefined;
    if (!event.toolCallId) return undefined;
    if (isDiagnosticsClaimed(event.toolCallId)) return undefined;
    // Defensive idempotence if native events run through this hook twice.
    if (event.content?.some(block => typeof block === "object" && block !== null && "text" in block && typeof block.text === "string" && block.text.startsWith("[LSP diagnostics:"))) return undefined;

    const rawPath = event.input?.path;
    if (typeof rawPath !== "string" || !rawPath) return undefined;

    const bridge = await getLSPBridge();
    if (!bridge) return undefined;

    const root = event.cwd ?? process.cwd();
    const resolvedPath = resolve(root, rawPath);
    if (!existsSync(resolvedPath)) return undefined;

    let text: string;
    try {
      text = readFileSync(resolvedPath, "utf-8");
    } catch {
      return undefined;
    }

    try {
      await bridge.openFile(resolvedPath, root);
      await bridge.updateFile(resolvedPath, text, root);
      await bridge.didSave(resolvedPath, root);
    } catch {
      return undefined;
    }

    // Cached publishDiagnostics may refer to the pre-edit version.
    // Use the bridge's existing freshness-checked semantic outcome only.
    const outcome = await bridge.getFreshDiagnosticsOutcome(resolvedPath, root, { timeoutMs: opts.waitMs ?? DEFAULT_WAIT_MS });
    if (outcome.status !== "confirmed") return undefined;
    const diagnostics = outcome.diagnostics;
    if (!diagnostics || diagnostics.length === 0) return undefined;

    const block = formatDiagnosticsBlock(diagnostics, rawPath);
    if (!block) return undefined;

    const originalContent = Array.isArray(event.content) ? event.content : [];
    return { content: [...originalContent, { type: "text", text: block }] };
  } catch {
    return undefined;
  }
}

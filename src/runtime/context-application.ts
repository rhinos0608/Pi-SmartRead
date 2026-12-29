/**
 * Context application — uses durable invalidation notices to preserve the
 * provider prompt prefix; falls back to hard masks when a notice is absent.
 *
 * Called from index.ts via pi.on("context", ...) before messages are sent
 * to the model. Consumes the ContextHygieneReport to identify which prior
 * tool results have been invalidated by subsequent mutations.
 *
 * Adapted from pi-hashline-readmap (MIT, github.com/coctostan/pi-hashline-readmap).
 */

import {
  renderRetiredContextPlaceholder,
  renderStaleContextPlaceholder,
  type ContextHygieneReport,
  type ContextHygieneRetiredRecord,
  type ContextHygieneStaleRecord,
} from "./context-hygiene.js";

type ContextToolResultMessage = {
  role?: unknown;
  toolCallId?: unknown;
  toolName?: unknown;
  content?: unknown;
  details?: unknown;
  [key: string]: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object";
}

const MASKABLE_STALE_TOOLS = new Set([
  "read",
  "read_files",
  "search",
  "grep",
  "symbol",
  "repo_map",
  "bash",
]);

function isMaskableStaleTool(tool: string): boolean {
  return MASKABLE_STALE_TOOLS.has(tool);
}

// Match the default string sort's UTF-16 code-unit ordering, independent of locale,
// so durable notice text and cached prefixes retain exactly the same ordering.
function compareResourceKeys(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function staleRecordsByResultId(report: ContextHygieneReport): Map<string, ContextHygieneStaleRecord> {
  const records = new Map<string, ContextHygieneStaleRecord>();
  for (const candidate of report.staleCandidates) {
    for (const record of candidate.staleResults) {
      if (!record.originalResultId || !isMaskableStaleTool(record.originalTool)) continue;
      const existing = records.get(record.originalResultId);
      // The first mutation makes the entire old result historical; later edits do not
      // invalidate it again. Keep the earliest proof and union resources for that event.
      if (!existing || existing.invalidatingMutationEventId > record.invalidatingMutationEventId) {
        records.set(record.originalResultId, record);
      } else if (existing.invalidatingMutationEventId === record.invalidatingMutationEventId) {
        records.set(record.originalResultId, { ...existing, staleResourceKeys: [...new Set([...existing.staleResourceKeys, ...record.staleResourceKeys])].sort(compareResourceKeys) });
      }
    }
  }
  return records;
}

function retiredRecordsByResultId(report: ContextHygieneReport): Map<string, ContextHygieneRetiredRecord> {
  const records = new Map<string, ContextHygieneRetiredRecord>();
  for (const candidate of report.retirementCandidates) {
    for (const record of candidate.retiredResults ?? []) {
      if (!record.originalResultId || record.originalTool !== "bash") continue;
      const existing = records.get(record.originalResultId);
      if (!existing || existing.supersededByEventId < record.supersededByEventId) {
        records.set(record.originalResultId, record);
      }
    }
  }
  return records;
}

// Mutation results are never themselves masked by this module. A notice
// stored in one of those results can therefore be trusted to survive this
// context pass. Older sessions, missing/truncated notices and notice ordering
// mismatches still use the original hard-mask safety path.
const NOTICE_MUTATION_TOOLS = new Set(["write", "edit", "transfer", "LSP", "graph_mutate"]);
const MAX_NOTICES_PER_RESULT = 32;
const MAX_NOTICE_CHARS = 1024;
const MAX_NOTICE_TOTAL_CHARS = 8192;
const NOTICE_FIELD = "contextHygieneInvalidations";

function renderInvalidationNotice(record: ContextHygieneStaleRecord): string {
  return `[SmartRead context invalidation] Entire earlier ${record.originalTool} result ${JSON.stringify(record.originalResultId)} is STALE, not current evidence. Affected resources: ${JSON.stringify(record.staleResourceKeys)}. Re-read before relying on it or editing.`;
}

/** Append once, on the invalidating tool result itself, never to old context. */
export function appendContextHygieneInvalidationNotices<T extends ContextToolResultMessage>(
  event: T,
  report: ContextHygieneReport,
): T {
  if (typeof event.toolName !== "string" || !NOTICE_MUTATION_TOOLS.has(event.toolName)
    || typeof event.toolCallId !== "string" || !Array.isArray(event.content)) return event;

  const details = isRecord(event.details) ? event.details : {};
  const notices: string[] = [];
  let totalChars = 0;
  for (const record of staleRecordsByResultId(report).values()) {
    if (record.invalidatingMutationResultId !== event.toolCallId) continue;
    const text = renderInvalidationNotice(record);
    if (text.length > MAX_NOTICE_CHARS || totalChars + text.length > MAX_NOTICE_TOTAL_CHARS
      || notices.length >= MAX_NOTICES_PER_RESULT) continue;
    notices.push(text);
    totalChars += text.length;
  }
  if (notices.length === 0) return event;
  const existingText = new Set(event.content.flatMap((block: unknown) =>
    isRecord(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : []));
  const previousNotices = Array.isArray(details[NOTICE_FIELD]) ? details[NOTICE_FIELD] : [];
  const missing = notices.filter((text) => !existingText.has(text));
  if (!missing.length && notices.every((text) => previousNotices.includes(text))) return event;
  return {
    ...event,
    content: [...event.content, ...missing.map((text) => ({ type: "text" as const, text }))],
    details: { ...details, [NOTICE_FIELD]: notices },
  };
}

function hasDurableNotice(message: ContextToolResultMessage, record: ContextHygieneStaleRecord): boolean {
  if (message.role !== "toolResult" || message.toolCallId !== record.invalidatingMutationResultId
    || typeof message.toolName !== "string" || !NOTICE_MUTATION_TOOLS.has(message.toolName)
    || !isRecord(message.details) || !Array.isArray(message.content)) return false;
  const text = renderInvalidationNotice(record);
  const notices = message.details[NOTICE_FIELD];
  return Array.isArray(notices) && notices.includes(text)
    && message.content.some((block: unknown) => isRecord(block) && block.type === "text" && block.text === text);
}

function maskStaleToolResultMessage<T extends ContextToolResultMessage>(message: T, record: ContextHygieneStaleRecord): T {
  const details = isRecord(message.details) ? message.details : {};
  return {
    ...message,
    content: [{ type: "text" as const, text: renderStaleContextPlaceholder(record) }],
    details: { ...details, contextHygieneStale: record },
  };
}

function maskRetiredToolResultMessage<T extends ContextToolResultMessage>(message: T, record: ContextHygieneRetiredRecord): T {
  const details = isRecord(message.details) ? message.details : {};
  return {
    ...message,
    content: [{ type: "text" as const, text: renderRetiredContextPlaceholder(record) }],
    details: { ...details, contextHygieneRetired: record },
  };
}

export function applyContextHygieneStaleContext<T extends ContextToolResultMessage>(
  messages: readonly T[],
  report: ContextHygieneReport,
): T[] {
  const staleByResultId = staleRecordsByResultId(report);
  const retiredByResultId = retiredRecordsByResultId(report);
  if (staleByResultId.size === 0 && retiredByResultId.size === 0) return messages as T[];

  const invalidatorIndices = new Map<string, number>();
  for (const [index, message] of messages.entries()) {
    if (message.role === "toolResult" && typeof message.toolCallId === "string"
      && typeof message.toolName === "string" && NOTICE_MUTATION_TOOLS.has(message.toolName)) {
      invalidatorIndices.set(message.toolCallId, index);
    }
  }
  let changed = false;
  const nextMessages = messages.map((message, index) => {
    if (message.role !== "toolResult" || typeof message.toolCallId !== "string") return message;
    const staleRecord = staleByResultId.get(message.toolCallId);
    if (staleRecord) {
      if (message.toolName !== staleRecord.originalTool) return message;
      const invalidatorIndex = staleRecord.invalidatingMutationResultId
        ? invalidatorIndices.get(staleRecord.invalidatingMutationResultId) : undefined;
      if (!retiredByResultId.has(message.toolCallId) && invalidatorIndex !== undefined && invalidatorIndex > index
        && hasDurableNotice(messages[invalidatorIndex]!, staleRecord)) return message;
      changed = true;
      return maskStaleToolResultMessage(message, staleRecord);
    }
    const retiredRecord = retiredByResultId.get(message.toolCallId);
    if (retiredRecord) {
      if (message.toolName !== retiredRecord.originalTool) return message;
      changed = true;
      return maskRetiredToolResultMessage(message, retiredRecord);
    }
    return message;
  });

  return changed ? nextMessages : (messages as T[]);
}

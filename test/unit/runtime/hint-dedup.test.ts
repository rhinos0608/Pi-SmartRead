import { describe, expect, it } from "vitest";
import { createHintDeduper } from "../../../src/runtime/hint-dedup.js";
import {
  createActivationState,
  registerAdvisorySessionReset,
  registerShutdownHandler,
} from "../../../src/extension-lifecycle.js";
import { SMARTREAD_HINT_BUDGET_ENTRY } from "../../../src/runtime/hint-session-budget.js";

describe("createHintDeduper", () => {
  it("shows each id exactly once", () => {
    const dedup = createHintDeduper();
    expect(dedup.shouldShow("bash.grep-search")).toBe(true);
    expect(dedup.shouldShow("bash.grep-search")).toBe(false);
    expect(dedup.shouldShow("bash.file-read")).toBe(true);
    expect(dedup.emittedIds()).toEqual(["bash.grep-search", "bash.file-read"]);
  });

  it("reset re-arms every id and clears emission order", () => {
    const dedup = createHintDeduper();
    dedup.shouldShow("bash.grep-search");
    dedup.reset();
    expect(dedup.emittedIds()).toEqual([]);
    expect(dedup.shouldShow("bash.grep-search")).toBe(true);
  });

  it("hydrate marks ids as already shown without showing them", () => {
    const dedup = createHintDeduper();
    dedup.hydrate(["bash.grep-search", "", "bash.file-read", "bash.grep-search"]);
    expect(dedup.emittedIds()).toEqual(["bash.grep-search", "bash.file-read"]);
    expect(dedup.shouldShow("bash.grep-search")).toBe(false);
    expect(dedup.shouldShow("bash.file-read")).toBe(false);
    expect(dedup.shouldShow("bash.dir-scan")).toBe(true);
  });
});

/** Fake Pi host + session manager backed by an in-memory entry list. */
function fakeSession(
  entries: Array<Record<string, unknown>>,
  sessionId: string | undefined,
  opts: { throwAppend?: boolean } = {},
) {
  const handlers: Record<string, (event: unknown, ctx?: unknown) => unknown> = {};
  const appended: Array<{ customType: string; data: unknown }> = [];
  const pi = {
    on: (event: string, handler: (event: unknown, ctx?: unknown) => unknown) => {
      handlers[event] = handler;
    },
    appendEntry: (customType: string, data: unknown) => {
      if (opts.throwAppend) throw new Error("session write failed");
      appended.push({ customType, data });
      entries.push({ type: "custom", customType, data });
    },
  } as never;
  const ctx =
    sessionId === undefined
      ? {}
      : { sessionManager: { getSessionId: () => sessionId, getEntries: () => entries } };
  return { pi, handlers, appended, entries, ctx };
}

function budgetEntry(sessionId: string, hintId: string) {
  return { type: "custom", customType: SMARTREAD_HINT_BUDGET_ENTRY, data: { sessionId, hintId } };
}

describe("advisory session reset lifecycle", () => {
  it("activation state carries a fresh hint deduper", () => {
    const state = createActivationState();
    expect(state.hintDedup.emittedIds()).toEqual([]);
    expect(state.hintDedup.shouldShow("x")).toBe(true);
    expect(state.hintDedup.shouldShow("x")).toBe(false);
  });

  it("session_start resets emitted ids (new/resume/reload semantics)", () => {
    const handlers: Record<string, (event: unknown) => unknown> = {};
    const pi = { on: (event: string, handler: (event: unknown) => unknown) => { handlers[event] = handler; } } as never;
    const state = createActivationState();
    registerAdvisorySessionReset(pi, state);
    state.hintDedup.shouldShow("bash.grep-search");
    handlers.session_start!({} as never);
    expect(state.hintDedup.emittedIds()).toEqual([]);
    expect(state.hintDedup.shouldShow("bash.grep-search")).toBe(true);
  });

  it("session_shutdown resets emitted ids (no cross-session leakage)", () => {
    const handlers: Record<string, (event: unknown) => unknown> = {};
    const pi = { on: (event: string, handler: (event: unknown) => unknown) => { handlers[event] = handler; } } as never;
    const state = createActivationState();
    registerShutdownHandler(pi, state);
    state.hintDedup.shouldShow("bash.grep-search");
    handlers.session_shutdown!({} as never);
    expect(state.hintDedup.emittedIds()).toEqual([]);
  });

  it("a throwing shutdown cleanup still resets hint dedup", () => {
    const handlers: Record<string, (event: unknown) => unknown> = {};
    const pi = { on: (event: string, handler: (event: unknown) => unknown) => { handlers[event] = handler; } } as never;
    const state = createActivationState();
    registerShutdownHandler(pi, state);
    state.judgeSidecarDispose = () => { throw new Error("kill failed"); };
    state.hintDedup.shouldShow("bash.grep-search");
    handlers.session_shutdown!({} as never);
    expect(state.hintDedup.emittedIds()).toEqual([]);
  });
});

describe("hint budget session-id lifecycle (reload/resume/new/fork)", () => {
  it("reload of the same session id retains the original budget", () => {
    const { pi, handlers, appended, entries, ctx } = fakeSession([], "sess-A");
    const state = createActivationState();
    registerAdvisorySessionReset(pi, state);
    handlers.session_start!({ reason: "startup" }, ctx);
    expect(state.hintSessionId).toBe("sess-A");

    // Emit once; the id is persisted into a native session entry.
    state.hintBudgetPersist?.("bash.grep-search");
    expect(appended).toHaveLength(1);
    expect(appended[0]).toEqual({
      customType: SMARTREAD_HINT_BUDGET_ENTRY,
      data: { sessionId: "sess-A", hintId: "bash.grep-search" },
    });
    expect(entries).toHaveLength(1);

    // In-process reload of the SAME session id: budget survives.
    handlers.session_start!({ reason: "reload" }, ctx);
    expect(state.hintDedup.emittedIds()).toEqual(["bash.grep-search"]);
    expect(state.hintDedup.shouldShow("bash.grep-search")).toBe(false);
  });

  it("resume of an old id retains its budget after a new session and process restart", () => {
    const entries: Array<Record<string, unknown>> = [];
    const first = fakeSession(entries, "sess-A");
    const state1 = createActivationState();
    registerAdvisorySessionReset(first.pi, state1);
    const ctxA = { sessionManager: { getSessionId: () => "sess-A", getEntries: () => entries } };
    first.handlers.session_start!({ reason: "startup" }, ctxA);
    state1.hintBudgetPersist?.("bash.grep-search");

    // "Process restart": fresh activation, entries persisted in the session file.
    const second = fakeSession(entries, "sess-A");
    const state2 = createActivationState();
    registerAdvisorySessionReset(second.pi, state2);
    second.handlers.session_start!({ reason: "resume" }, ctxA);
    expect(state2.hintDedup.shouldShow("bash.grep-search")).toBe(false);
    expect(state2.hintDedup.shouldShow("bash.file-read")).toBe(true);
  });

  it("a new session id gets a fresh budget even when parent entries were copied", () => {
    const entries = [budgetEntry("sess-A", "bash.grep-search")];
    const { pi, handlers, ctx } = fakeSession(entries, "sess-B");
    const state = createActivationState();
    registerAdvisorySessionReset(pi, state);
    handlers.session_start!({ reason: "new" }, ctx);
    expect(state.hintDedup.emittedIds()).toEqual([]);
    expect(state.hintDedup.shouldShow("bash.grep-search")).toBe(true);
  });

  it("a fork gets a distinct budget even if entries were copied", () => {
    const entries = [budgetEntry("sess-A", "bash.grep-search"), budgetEntry("sess-A", "bash.file-read")];
    const { pi, handlers, ctx } = fakeSession(entries, "sess-F");
    const state = createActivationState();
    registerAdvisorySessionReset(pi, state);
    handlers.session_start!({ reason: "fork" }, ctx);
    expect(state.hintDedup.emittedIds()).toEqual([]);
    expect(state.hintDedup.shouldShow("bash.grep-search")).toBe(true);
    expect(state.hintDedup.shouldShow("bash.file-read")).toBe(true);
  });

  it("switching back to an old session id retains its original budget", () => {
    const entries = [budgetEntry("sess-A", "bash.grep-search")];
    const { pi, handlers } = fakeSession(entries, undefined);
    const state = createActivationState();
    registerAdvisorySessionReset(pi, state);
    const ctxA = { sessionManager: { getSessionId: () => "sess-A", getEntries: () => entries } };
    const ctxB = { sessionManager: { getSessionId: () => "sess-B", getEntries: () => entries } };

    handlers.session_start!({ reason: "resume" }, ctxA);
    expect(state.hintDedup.shouldShow("bash.grep-search")).toBe(false);
    handlers.session_start!({ reason: "new" }, ctxB);
    expect(state.hintDedup.shouldShow("bash.grep-search")).toBe(true);
    handlers.session_start!({ reason: "resume" }, ctxA);
    expect(state.hintDedup.shouldShow("bash.grep-search")).toBe(false);
    expect(state.hintSessionId).toBe("sess-A");
  });

  it("hosts without a session manager stay in-memory and never throw", () => {
    const { pi, handlers, ctx, appended } = fakeSession([], undefined);
    const state = createActivationState();
    registerAdvisorySessionReset(pi, state);
    expect(() => handlers.session_start!({ reason: "startup" }, ctx)).not.toThrow();
    expect(state.hintSessionId).toBeNull();
    expect(state.hintBudgetPersist).toBeNull();
    expect(appended).toHaveLength(0);
    expect(state.hintDedup.shouldShow("bash.grep-search")).toBe(true);
  });

  it("a throwing appendEntry fails open without leaking state", () => {
    const { pi, handlers, ctx } = fakeSession([], "sess-A", { throwAppend: true });
    const state = createActivationState();
    registerAdvisorySessionReset(pi, state);
    handlers.session_start!({ reason: "startup" }, ctx);
    expect(() => state.hintBudgetPersist?.("bash.grep-search")).not.toThrow();
    // In-memory dedup still marks the id for this activation.
    expect(state.hintDedup.shouldShow("bash.grep-search")).toBe(true);
  });

  it("session_shutdown clears the session binding", async () => {
    const { pi, handlers, ctx } = fakeSession([], "sess-A");
    const state = createActivationState();
    registerAdvisorySessionReset(pi, state);
    registerShutdownHandler(pi, state);
    handlers.session_start!({ reason: "startup" }, ctx);
    expect(state.hintBudgetPersist).toBeTypeOf("function");
    await handlers.session_shutdown!({} as never, ctx);
    expect(state.hintSessionId).toBeNull();
    expect(state.hintBudgetPersist).toBeNull();
    expect(state.hintDedup.emittedIds()).toEqual([]);
  });
});
import { describe, expect, it } from "vitest";
import {
  SMARTREAD_HINT_BUDGET_ENTRY,
  collectPersistedHintIds,
  createSessionHintPersister,
  resolveSessionId,
} from "../../../src/runtime/hint-session-budget.js";

function budgetEntry(sessionId: string, hintId: string) {
  return { type: "custom", customType: SMARTREAD_HINT_BUDGET_ENTRY, data: { sessionId, hintId } };
}

describe("resolveSessionId", () => {
  it("returns the current session id", () => {
    expect(resolveSessionId({ getSessionId: () => "sess-A" })).toBe("sess-A");
  });

  it("returns null for missing manager, empty id, or throwing manager", () => {
    expect(resolveSessionId(undefined)).toBeNull();
    expect(resolveSessionId({})).toBeNull();
    expect(resolveSessionId({ getSessionId: () => "" })).toBeNull();
    expect(
      resolveSessionId({ getSessionId: () => { throw new Error("no session"); } }),
    ).toBeNull();
  });
});

describe("collectPersistedHintIds", () => {
  it("collects ids tagged with the current session id only", () => {
    const entries = [
      { type: "message", role: "user" },
      budgetEntry("sess-A", "bash.grep-search"),
      budgetEntry("sess-A", "bash.file-read"),
      // Fork/copied entry tagged with the parent session id: never matches.
      budgetEntry("sess-parent", "bash.grep-search"),
      // Foreign custom type: ignored.
      { type: "custom", customType: "other-state", data: { sessionId: "sess-A", hintId: "x" } },
    ];
    expect(collectPersistedHintIds({ getEntries: () => entries }, "sess-A")).toEqual([
      "bash.grep-search",
      "bash.file-read",
    ]);
  });

  it("dedupes repeated ids across entries", () => {
    const entries = [budgetEntry("sess-A", "bash.grep-search"), budgetEntry("sess-A", "bash.grep-search")];
    expect(collectPersistedHintIds({ getEntries: () => entries }, "sess-A")).toEqual(["bash.grep-search"]);
  });

  it("is fail-open on malformed or missing state", () => {
    expect(collectPersistedHintIds(undefined, "sess-A")).toEqual([]);
    expect(collectPersistedHintIds({ getEntries: () => undefined }, "sess-A")).toEqual([]);
    expect(
      collectPersistedHintIds(
        { getEntries: () => [null, { type: "custom" }, budgetEntry("sess-A", ""), { type: "custom", customType: SMARTREAD_HINT_BUDGET_ENTRY, data: 42 }, budgetEntry("sess-A", "ok")] },
        "sess-A",
      ),
    ).toEqual(["ok"]);
    expect(
      collectPersistedHintIds({ getEntries: () => { throw new Error("corrupt file"); } }, "sess-A"),
    ).toEqual([]);
  });
});

describe("createSessionHintPersister", () => {
  it("appends a native custom entry tagged with the session id", () => {
    const appended: Array<{ customType: string; data: unknown }> = [];
    const persist = createSessionHintPersister(
      { appendEntry: (customType: string, data?: unknown) => appended.push({ customType, data }) },
      "sess-A",
    );
    persist("bash.grep-search");
    expect(appended).toEqual([
      { customType: SMARTREAD_HINT_BUDGET_ENTRY, data: { sessionId: "sess-A", hintId: "bash.grep-search" } },
    ]);
  });

  it("is fail-open: missing or throwing appendEntry never propagates", () => {
    expect(() => createSessionHintPersister({}, "sess-A")("bash.grep-search")).not.toThrow();
    const throwing = { appendEntry: () => { throw new Error("disk full"); } };
    expect(() => createSessionHintPersister(throwing, "sess-A")("bash.grep-search")).not.toThrow();
  });
});
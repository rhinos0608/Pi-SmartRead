import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { GUARD_HINT_DEEP_SEARCH } from "../../src/runtime/bash-context-guard.js";
import { setupExtension, type IndexHarness } from "./index-fixture.js";
import {
  changedPathsFromDetails,
  contextResourcesForResult,
  __setBashMisuseHintDetectorForTests,
  handleToolCall,
  handleToolResult,
} from "../../src/extension-result-pipeline.js";
import { createActivationState, registerAdvisorySessionReset } from "../../src/extension-lifecycle.js";
import { PROTOCOL_SCHEMA_VERSION, canonicalizeWorkspaceRoot } from "@rhinos0608/pi-workspace-protocol";
import { detectBashMisuseHintWithId } from "../../src/runtime/bash-misuse-hint.js";

let harness: IndexHarness;

beforeEach(async () => {
  harness = await setupExtension();
});

describe("index extension result pipeline", () => {
  it("tracks relative read and absolute mutation as the same file in a child cwd", async () => {
    const child = realpathSync(mkdtempSync(resolve(tmpdir(), "smartread-child-")));
    const ctx = { cwd: child };
    try {
      await harness.handlers.tool_result!({
        toolName: "read", toolCallId: "child-read", input: { path: "file.txt" },
        content: [{ type: "text", text: "before" }],
      }, ctx);
      await harness.handlers.tool_result!({
        toolName: "write", toolCallId: "child-write", input: { path: resolve(child, "file.txt") },
        content: [{ type: "text", text: "written" }],
      }, ctx);
      const result = harness.handlers.context!({
        messages: [{ role: "toolResult", toolCallId: "child-read", toolName: "read",
          content: [{ type: "text", text: "before" }] }],
      });
      expect(result.messages[0].content[0].text).toContain("Stale read context");
    } finally {
      rmSync(child, { recursive: true, force: true });
    }
  });

  it("tracks actual returned search resources, not scope paths or empty matches", () => {
    const root = canonicalizeWorkspaceRoot(process.cwd());
    const path = resolve(root, "src/index.ts");
    const envelope = {
      schemaVersion: PROTOCOL_SCHEMA_VERSION, inspectionId: "a".repeat(64), sessionId: "b".repeat(64),
      workspaceRoot: root, canonicalWorkspaceRoot: root, createdAt: new Date().toISOString(), mode: "query",
      resources: [{resourceId: "c".repeat(64), canonicalPath: path, kind: "range", coverage: "search-match", allowedRanges:[{startLine:1,endLine:2}], fresh:false}],
    };
    const resources = contextResourcesForResult("grep", {path: "src"}, {workspaceEvidence: envelope}, root);
    expect(resources).toHaveLength(1);
    expect(resources[0]?.key).toContain("/src/index.ts");
    expect(contextResourcesForResult("grep", {path: "src/index.ts"}, {workspaceEvidence:{...envelope,resources:[]}}, root)).toEqual([]);
    expect(contextResourcesForResult("grep", {path: "src/index.ts"}, {}, root)).toEqual([]);
    expect(contextResourcesForResult("grep", {path: "src/index.ts"}, {workspaceEvidence:{...envelope,canonicalWorkspaceRoot:resolve(root,"other")}}, root)).toEqual([]);
  });

  it("does not record errored reads or applied edits without changed resources as stale evidence", async () => {
    const {handlers} = harness;
    await handlers.tool_result!({toolName:"read", toolCallId:"failed-read", input:{path:"src/index.ts"}, content:[{type:"text",text:"not readable"}],isError:true});
    await handlers.tool_result!({toolName:"write",toolCallId:"write-after",input:{path:"src/index.ts"},content:[{type:"text",text:"wrote"}]});
    expect(handlers.context!({messages:[{role:"toolResult",toolName:"read",toolCallId:"failed-read",content:[{type:"text",text:"not readable"}]}]})).toBeUndefined();
    await handlers.tool_result!({toolName:"read",toolCallId:"valid-read",input:{path:"src/index.ts"},content:[{type:"text",text:"ok"}]});
    const appliedNoop = {
      tool:"edit",status:{kind:"applied"},toolCallId:"edit-noop", evidenceRef:{inspectionId:"a".repeat(64),resourceIds:["b".repeat(64)]},
      usedEvidence:["b".repeat(64)], changedResources:[], checks:{blocking:[],completed:[],advisory:[],skipped:[],timedOut:[]},diagnostics:[],
    };
    await handlers.tool_result!({toolName:"edit",toolCallId:"edit-noop",input:{path:"src/index.ts"},details:appliedNoop,content:[{type:"text",text:"no change"}]});
    expect(handlers.context!({messages:[{role:"toolResult",toolName:"read",toolCallId:"valid-read",content:[{type:"text",text:"ok"}]}]})).toBeUndefined();
  });

  it("uses only applied Protocol v4 mutation lifecycle details for changed paths", () => {
    const applied = {
      tool: "edit",
      status: { kind: "applied" },
      toolCallId: "edit-1",
      evidenceRef: { inspectionId: "a".repeat(64), resourceIds: ["b".repeat(64)] },
      usedEvidence: ["b".repeat(64)],
      changedResources: [{ resourceId: "b".repeat(64), canonicalPath: "/ws/a.ts", fullFileSha256: "c".repeat(64), coverage: "full-file" }],
      checks: { blocking: [], completed: [], advisory: [], skipped: [], timedOut: [] },
      diagnostics: [],
    };
    expect(changedPathsFromDetails(applied)).toEqual(["/ws/a.ts"]);
    expect(changedPathsFromDetails({ ...applied, status: { kind: "rejected", reason: "stale" } })).toEqual([]);
    expect(changedPathsFromDetails({ tool: "edit", status: { kind: "failed", phase: "write" } })).toEqual([]);
  });

  it("accepts applied Protocol v0.5 MutationDetails and invalidates changed edit resources", async () => {
    const { handlers } = harness;

    await handlers.tool_result!({
      toolName: "read",
      toolCallId: "read-a",
      input: { path: "src/a.ts" },
      content: [{ type: "text", text: "a" }],
    });
    await handlers.tool_result!({
      toolName: "read",
      toolCallId: "read-b",
      input: { path: "src/b.ts" },
      content: [{ type: "text", text: "b" }],
    });

    const result = await handlers.tool_result!({
      toolName: "edit",
      toolCallId: "edit-v05",
      input: { edits: [{ path: "src/a.ts" }, { path: "src/b.ts" }] },
      details: {
        tool: "edit",
        status: { kind: "applied" },
        toolCallId: "edit-v05",
        evidenceRef: { inspectionId: "a".repeat(64), resourceIds: ["b".repeat(64)] },
        usedEvidence: ["b".repeat(64)],
        changedResources: [
          { resourceId: "b".repeat(64), canonicalPath: "src/a.ts", fullFileSha256: "c".repeat(64), coverage: "full-file" },
          { resourceId: "d".repeat(64), canonicalPath: "src/b.ts", fullFileSha256: "e".repeat(64), coverage: "full-file" },
        ],
        checks: { blocking: [], completed: [], advisory: [], skipped: [], timedOut: [] },
        diagnostics: [],
      },
      content: [{ type: "text", text: "edited" }],
    });

    expect(result.content[0].text).toBe("edited");
    expect(result.content.slice(1).map((block: any) => block.text).join("\n")).toContain("STALE, not current evidence");
    const historical = [
      { role: "toolResult", toolCallId: "read-a", toolName: "read", content: [{ type: "text", text: "a" }] },
      { role: "toolResult", toolCallId: "read-b", toolName: "read", content: [{ type: "text", text: "b" }] },
    ];
    const completeContext = [...historical, { role: "toolResult", ...result }];
    expect(handlers.context!({ messages: completeContext })).toBeUndefined();
    expect(completeContext.slice(0, 2)).toEqual(historical);
    const context = handlers.context!({ messages: historical });
    expect(context.messages[0].content[0].text).toContain("Stale read context");
    expect(context.messages[1].content[0].text).toContain("Stale read context");
  });

  it("guards large deep search tool results", async () => {
    // v3: deep search runs as inspect { query, depth: "deep" }.
    // The bash-context-guard should still cap oversized tool_result content for the
    // `inspect` tool name (which replaced `search` in v3).
    const { handlers } = harness;

    const text = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\n");
    const result = await handlers.tool_result!({
      toolName: "inspect",
      toolCallId: "deep-search-1",
      input: { query: "architecture", depth: "deep" },
      details: { mode: "query" },
      content: [{ type: "text", text }],
    });

    expect(result.content[0].text).toContain("[Bash context guard: preview]");
    expect(result.content[0].text).toContain(GUARD_HINT_DEEP_SEARCH);
    expect(result.details.bashContextGuard.toolName).toBe("inspect");
  });

  it("applies bash context guard AFTER doom-loop warning injection (ordering fix)", async () => {
    const { handlers } = harness;

    // Large output that triggers doom-loop identical-tail AND exceeds guard thresholds
    const largeText = Array.from({ length: 4000 }, (_, i) => `line ${i}`).join("\n");
    // v3: `read` is replaced by `inspect`; large `inspect` results are still
    // capped by the bash context guard.
    const input = { path: "/large.ts" };
    for (let i = 1; i <= 3; i++) {
      handlers.tool_call!({
        toolName: "inspect",
        toolCallId: `inspect-${i}`,
        input,
      });
    }
    // First two: side effects only (build doom-loop state)
    await handlers.tool_result!({
      toolName: "inspect",
      toolCallId: "inspect-1",
      input,
      content: [{ type: "text", text: largeText }],
    });
    await handlers.tool_result!({
      toolName: "inspect",
      toolCallId: "inspect-2",
      input,
      content: [{ type: "text", text: largeText }],
    });
    const result3 = await handlers.tool_result!({
      toolName: "inspect",
      toolCallId: "inspect-3",
      input,
      content: [{ type: "text", text: largeText }],
    });

    // The third identical call triggers doom-loop identical-tail warning
    // But output should STILL be capped by bash guard (not raw largeText)
    expect(result3).toBeDefined();
    if (result3) {
      const text = result3.content[0].text;
      // Should contain guard preview header
      expect(text).toContain("[Bash context guard: preview]");
      // Should still contain the doom-loop warning (preserved notice)
      expect(text).toContain("⚠ REPEATED-CALL WARNING:");
      // Should NOT contain lines from the omitted middle section (headLines=120,
      // tailLines=160 for inspect profile; line 2000 falls in the omitted range)
      expect(text).not.toContain("line 2000");
    }
  });

  it("marks read context stale after write results mutate the same file", async () => {
    const { handlers } = harness;

    await handlers.tool_result!({
      toolName: "read",
      toolCallId: "read-1",
      input: { path: "src/foo.ts" },
      content: [{ type: "text", text: "export const value = 1;" }],
    });
    await handlers.tool_result!({
      toolName: "write",
      toolCallId: "write-1",
      input: { path: "src/foo.ts" },
      content: [{ type: "text", text: "wrote file" }],
    });

    const result = handlers.context!({
      messages: [
        {
          role: "toolResult",
          toolCallId: "read-1",
          toolName: "read",
          content: [{ type: "text", text: "export const value = 1;" }],
        },
      ],
    });

    expect(result.messages[0].content[0].text).toContain("Stale read context");
  });

  it("ties anchor-delta invalidation to its mutation result without a historical rewrite", async () => {
    const { handlers } = harness;
    const read = { role: "toolResult", toolCallId: "anchor-read", toolName: "read",
      content: [{ type: "text", text: "old anchors" }] };
    await handlers.tool_result!({ ...read, input: {path:"src/foo.ts"} });
    const edit = await handlers.tool_result!({
      toolName:"edit", toolCallId:"anchor-edit", input:{path:"src/foo.ts"},
      details:{changedResources:[{canonicalPath:resolve(process.cwd(), "src/foo.ts")}],
        anchorDelta:{summary:"changed", shifted:2, deleted:0, changed:1}},
      content:[{type:"text",text:"changed file"}],
    });
    expect(edit.content.slice(1).map((block: any) => block.text).join("\n")).toContain("anchor-read");
    expect(handlers.context!({messages:[read, {role:"toolResult", ...edit}]})).toBeUndefined();
    expect(handlers.context!({messages:[read]}).messages[0].content[0].text).toContain("Stale read context");
  });

  it("uses changedResources.canonicalPath as authoritative mutation paths for multi-file edit (raw input, no top-level path)", async () => {
    const { handlers } = harness;

    await handlers.tool_result!({ toolName: "read", toolCallId: "read-a", input: { path: "src/index.ts" }, content: [{ type: "text", text: "a" }] });
    await handlers.tool_result!({ toolName: "read", toolCallId: "read-b", input: { path: "src/hook.ts" }, content: [{ type: "text", text: "b" }] });
    await handlers.tool_result!({ toolName: "read", toolCallId: "read-unrelated", input: { path: "src/canonical-path.ts" }, content: [{ type: "text", text: "unrelated" }] });

    // Raw edit input with NO top-level path; changedResources carries the paths.
    await handlers.tool_result!({
      toolName: "edit",
      toolCallId: "edit-1",
      input: { edits: [{ path: "src/index.ts" }, { path: "src/hook.ts" }] },
      details: { changedResources: [{ canonicalPath: realpathSync(resolve(process.cwd(), "src/index.ts")) }, { canonicalPath: realpathSync(resolve(process.cwd(), "src/hook.ts")) }] },
      content: [{ type: "text", text: "edited" }],
    });

    const result = handlers.context!({
      messages: [
        { role: "toolResult", toolCallId: "read-a", toolName: "read", content: [{ type: "text", text: "a" }] },
        { role: "toolResult", toolCallId: "read-b", toolName: "read", content: [{ type: "text", text: "b" }] },
        { role: "toolResult", toolCallId: "read-unrelated", toolName: "read", content: [{ type: "text", text: "unrelated" }] },
      ],
    });

    expect(result.messages[0].content[0].text).toContain("Stale read context");
    expect(result.messages[1].content[0].text).toContain("Stale read context");
    expect(result.messages[2].content[0].text).toBe("unrelated");
  });

  it("does not mark read context stale for failed edits", async () => {
    const { handlers } = harness;

    await handlers.tool_result!({ toolName: "read", toolCallId: "read-1", input: { path: "src/foo.ts" }, content: [{ type: "text", text: "export const value = 1;" }] });
    await handlers.tool_result!({
      toolName: "edit",
      toolCallId: "edit-1",
      input: { path: "src/foo.ts" },
      isError: true,
      details: { changedResources: [{ canonicalPath: "src/foo.ts" }] },
      content: [{ type: "text", text: "edit failed" }],
    });

    const result = handlers.context!({
      messages: [{ role: "toolResult", toolCallId: "read-1", toolName: "read", content: [{ type: "text", text: "export const value = 1;" }] }],
    });
    expect(result).toBeUndefined();
  });

  it("does not mark read context stale for failed writes", async () => {
    const { handlers } = harness;

    await handlers.tool_result!({ toolName: "read", toolCallId: "read-1", input: { path: "src/foo.ts" }, content: [{ type: "text", text: "export const value = 1;" }] });
    await handlers.tool_result!({
      toolName: "write",
      toolCallId: "write-1",
      input: { path: "src/foo.ts" },
      isError: true,
      content: [{ type: "text", text: "write failed" }],
    });

    const result = handlers.context!({
      messages: [{ role: "toolResult", toolCallId: "read-1", toolName: "read", content: [{ type: "text", text: "export const value = 1;" }] }],
    });
    expect(result).toBeUndefined();
  });

  it("does not mark read context stale for failed graph_mutate", async () => {
    const { handlers } = harness;

    await handlers.tool_result!({ toolName: "read", toolCallId: "read-1", input: { path: "src/foo.ts" }, content: [{ type: "text", text: "export const value = 1;" }] });
    await handlers.tool_result!({
      toolName: "graph_mutate",
      toolCallId: "gm-1",
      input: { from: "src/foo.ts", to: "src/bar.ts" },
      isError: true,
      content: [{ type: "text", text: "graph_mutate failed" }],
    });

    const result = handlers.context!({
      messages: [{ role: "toolResult", toolCallId: "read-1", toolName: "read", content: [{ type: "text", text: "export const value = 1;" }] }],
    });
    expect(result).toBeUndefined();
  });

  it("ignores malformed changedResources and falls back to input path for edit", async () => {
    const { handlers } = harness;

    await handlers.tool_result!({ toolName: "read", toolCallId: "read-1", input: { path: "src/foo.ts" }, content: [{ type: "text", text: "export const value = 1;" }] });

    // Non-string canonicalPath entries are dropped; input.path is the fallback.
    await handlers.tool_result!({
      toolName: "edit",
      toolCallId: "edit-1",
      input: { path: "src/foo.ts" },
      details: { changedResources: [{ canonicalPath: 123 }, { canonicalPath: "" }] },
      content: [{ type: "text", text: "edited" }],
    });

    const result = handlers.context!({
      messages: [
        { role: "toolResult", toolCallId: "read-1", toolName: "read", content: [{ type: "text", text: "export const value = 1;" }] },
      ],
    });

    expect(result.messages[0].content[0].text).toContain("Stale read context");
  });

  it("post-edit impact wiring: does not throw and is additive for write (no graph data -> no-op)", async () => {
    const { handlers } = harness;

    // No graph built -> impact summary should no-op without affecting result
    const result = await handlers.tool_result!({
      toolName: "write",
      toolCallId: "write-impact-noop",
      input: { path: "src/foo.ts" },
      content: [{ type: "text", text: "wrote file" }],
    });
    // tool_result should still resolve (either undefined or same content); no throw
    if (result) {
      expect(result.content[0].text).toContain("wrote file");
    }
  });

  it("post-edit impact wiring: appends impact block when graph data exists (mocked)", async () => {
    const { handlers } = harness;
    // Mock post-edit-impact to return a block for this test via vi.mock-like override
    const impactMod = await import("../../src/runtime/post-edit-impact.js");
    const spy = vi.spyOn(impactMod, "runPostEditImpactSummary").mockResolvedValue({
      content: [{ type: "text", text: "wrote file" }, { type: "text", text: "[Possibly affected: src/b.ts — advisory, based on prior graph data]" }],
    });
    const result = await handlers.tool_result!({
      toolName: "write",
      toolCallId: "write-impact-mocked",
      input: { path: "src/foo.ts" },
      content: [{ type: "text", text: "wrote file" }],
    });
    expect(result).toBeDefined();
    expect(result.content).toHaveLength(2);
    expect((result.content[1] as { text: string }).text).toContain("Possibly affected");
    spy.mockRestore();
    // Also ensure subsequent write without mock still works (diagnostics fallback not broken)
    const result2 = await handlers.tool_result!({
      toolName: "write",
      toolCallId: "write-impact-2",
      input: { path: "src/foo.ts" },
      content: [{ type: "text", text: "wrote again" }],
    });
    if (result2) expect(result2.content[0].text).toContain("wrote again");
  });

  it("transfer lifecycle: applied MutationDetails marks prior read stale and invalidates caches", async () => {
    const { handlers } = harness;
    const fsScan = await import("../../src/workspace/fs-scan-cache.js");
    const spy = vi.spyOn(fsScan, "invalidateFsScanCache");

    await handlers.tool_result!({ toolName: "read", toolCallId: "read-t", input: { path: "src/hook.ts" }, content: [{ type: "text", text: "old" }] });

    const canonical = realpathSync(resolve(process.cwd(), "src/hook.ts"));
    const appliedTransfer = {
      tool: "transfer",
      status: { kind: "applied" },
      toolCallId: "transfer-1",
      evidenceRef: { inspectionId: "a".repeat(64), resourceIds: ["b".repeat(64)] },
      usedEvidence: ["b".repeat(64)],
      changedResources: [{ resourceId: "b".repeat(64), canonicalPath: canonical, fullFileSha256: "c".repeat(64), coverage: "full-file" }],
      checks: { blocking: [], completed: [], advisory: [], skipped: [], timedOut: [] },
      diagnostics: [],
    };
    expect(changedPathsFromDetails(appliedTransfer)).toEqual([canonical]);

    await handlers.tool_result!({
      toolName: "transfer",
      toolCallId: "transfer-1",
      input: {},
      details: appliedTransfer,
      content: [{ type: "text", text: "transferred" }],
    });

    expect(spy).toHaveBeenCalled();
    spy.mockRestore();

    const context = handlers.context!({
      messages: [
        { role: "toolResult", toolCallId: "read-t", toolName: "read", content: [{ type: "text", text: "old" }] },
      ],
    });
    expect(context.messages[0].content[0].text).toContain("Stale read context");
  });

  it("rejected transfer with input.path does not close LSP files", async () => {
    const { handlers } = harness;
    const bridgeMod = await import("../../src/lsp/lsp-bridge.js");
    const closeFile = vi.fn().mockResolvedValue(undefined);
    const spy = vi.spyOn(bridgeMod, "getLSPBridge").mockResolvedValue({ closeFile } as never);
    try {
      await handlers.tool_result!({
        toolName: "transfer",
        toolCallId: "transfer-noclose",
        input: { path: "src/hook.ts" },
        details: {
          tool: "transfer",
          status: { kind: "rejected", reason: "stale" },
          toolCallId: "transfer-noclose",
          evidenceRef: { inspectionId: "a".repeat(64), resourceIds: ["b".repeat(64)] },
          usedEvidence: ["b".repeat(64)],
          changedResources: [{ resourceId: "b".repeat(64), canonicalPath: realpathSync(resolve(process.cwd(), "src/hook.ts")), fullFileSha256: "c".repeat(64), coverage: "full-file" }],
          checks: { blocking: [], completed: [], advisory: [], skipped: [], timedOut: [] },
          diagnostics: [],
        },
        content: [{ type: "text", text: "transfer rejected" }],
      });
      expect(closeFile).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps reads after SmartEdit coverage rejection with an empty inspection ID", async () => {
    const { handlers } = harness;
    const input = { path: "dflash2.inc" };
    const read = { role: "toolResult", toolName: "read", toolCallId: "read-inc", input,
      content: [{ type: "text", text: "original" }] };
    await handlers.tool_result!(read);
    const edit = { toolName: "edit", toolCallId: "reject-inc", input, isError: false,
      details: { tool: "edit", status: { kind: "rejected", reason: "coverage" },
        evidenceRef: { inspectionId: "", resourceIds: ["b".repeat(64)] }, changedResources: [] },
      content: [{ type: "text", text: "rejected: coverage" }] };
    await handlers.tool_result!(edit);
    expect(handlers.context!({ messages: [read] })).toBeUndefined();
    await handlers.tool_result!({ ...edit, toolCallId: "apply-inc", details: {},
      content: [{ type: "text", text: "edited" }] });
    expect(handlers.context!({ messages: [read] }).messages[0].content[0].text).toContain("Stale read context");
  });

  it("does not mark read context stale for rejected transfer lifecycle details", async () => {
    const { handlers } = harness;

    await handlers.tool_result!({ toolName: "read", toolCallId: "read-t2", input: { path: "src/hook.ts" }, content: [{ type: "text", text: "old" }] });
    await handlers.tool_result!({
      toolName: "transfer",
      toolCallId: "transfer-2",
      input: {},
      details: {
        tool: "transfer",
        status: { kind: "rejected", reason: "stale" },
        toolCallId: "transfer-2",
        evidenceRef: { inspectionId: "a".repeat(64), resourceIds: ["b".repeat(64)] },
        usedEvidence: ["b".repeat(64)],
        changedResources: [{ resourceId: "b".repeat(64), canonicalPath: realpathSync(resolve(process.cwd(), "src/hook.ts")), fullFileSha256: "c".repeat(64), coverage: "full-file" }],
        checks: { blocking: [], completed: [], advisory: [], skipped: [], timedOut: [] },
        diagnostics: [],
      },
      content: [{ type: "text", text: "transfer rejected" }],
    });

    const result = handlers.context!({
      messages: [{ role: "toolResult", toolCallId: "read-t2", toolName: "read", content: [{ type: "text", text: "old" }] }],
    });
    expect(result).toBeUndefined();
  });
});

describe("bash misuse hint footer", () => {
  // Contract mirror: the real detector returns a stable semantic id plus the
  // fully formatted footer verbatim.
  const STUB_HINT = "\n\n[SmartRead hint] prefer the read tool over cat for file reads.";

  beforeEach(() => {
    __setBashMisuseHintDetectorForTests(() => ({ id: "test.stub", text: STUB_HINT }));
  });

  afterEach(() => {
    __setBashMisuseHintDetectorForTests(null);
  });

  function hintItems(result: any): any[] {
    return (result?.content ?? []).filter(
      (c: any) => c?.type === "text" && typeof c.text === "string" && c.text.includes("[SmartRead hint]"),
    );
  }

  function markerCount(result: any): number {
    return (result?.content ?? [])
      .filter((c: any) => c?.type === "text" && typeof c.text === "string")
      .map((c: any) => c.text.split("[SmartRead hint]").length - 1)
      .reduce((a: number, b: number) => a + b, 0);
  }

  it("appends footer on normal bash return, original text intact", async () => {
    const { handlers } = await setupExtension();
    const result = await handlers.tool_result!({
      toolName: "bash",
      toolCallId: "bash-normal",
      input: { command: "cat src/foo.ts" },
      content: [{ type: "text", text: "file contents here" }],
    });
    expect(result).toBeDefined();
    expect(result.content[0].text).toContain("file contents here");
    expect(hintItems(result)).toHaveLength(1);
    expect(markerCount(result)).toBe(1);
    expect(result.content[result.content.length - 1].text).toBe(STUB_HINT);
  });

  it("appends footer after guard-trimmed bash return, guard preview + details intact", async () => {
    const { handlers } = await setupExtension();
    const big = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\n");
    const result = await handlers.tool_result!({
      toolName: "bash",
      toolCallId: "bash-big",
      input: { command: "cat big.log" },
      content: [{ type: "text", text: big }],
    });
    expect(result).toBeDefined();
    expect(result.content[0].text).toContain("[Bash context guard: preview]");
    expect(result.content[0].text).not.toContain("[SmartRead hint]");
    expect(result.details?.bashContextGuard?.trimmed).toBe(true);
    expect(hintItems(result)).toHaveLength(1);
    expect(markerCount(result)).toBe(1);
    expect(result.content[result.content.length - 1]).toBe(hintItems(result)[0]);
  });

  it("appends footer after failure-suggestion bash return, isError + suggestions intact", async () => {
    const { handlers } = await setupExtension();
    const result = await handlers.tool_result!({
      toolName: "bash",
      toolCallId: "bash-fail",
      input: { command: "bogus-cmd", exitCode: 127 },
      isError: true,
      content: [{ type: "text", text: "bogus-cmd: command not found" }],
    });
    expect(result).toBeDefined();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Command suggestions:");
    expect(hintItems(result)).toHaveLength(1);
    expect(markerCount(result)).toBe(1);
    expect(result.content[result.content.length - 1]).toBe(hintItems(result)[0]);
  });

  it("no detector match leaves return behavior unchanged (undefined when otherwise untouched)", async () => {
    __setBashMisuseHintDetectorForTests(() => null);
    const { handlers } = await setupExtension();
    const result = await handlers.tool_result!({
      toolName: "bash",
      toolCallId: "bash-nomatch",
      input: { command: "echo hi" },
      content: [{ type: "text", text: "hi" }],
    });
    expect(result).toBeUndefined();
  });

  it("non-bash tools unchanged: read untouched, inspect guard has no footer", async () => {
    const { handlers } = await setupExtension();
    const readResult = await handlers.tool_result!({
      toolName: "read",
      toolCallId: "read-nohint",
      input: { path: "src/foo.ts" },
      content: [{ type: "text", text: "export const value = 1;" }],
    });
    expect(readResult).toBeUndefined();
    const big = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\n");
    const inspectResult = await handlers.tool_result!({
      toolName: "inspect",
      toolCallId: "inspect-nohint",
      input: { mode: "query" },
      details: { mode: "query" },
      content: [{ type: "text", text: big }],
    });
    expect(inspectResult.content[0].text).toContain("[Bash context guard: preview]");
    expect(markerCount(inspectResult)).toBe(0);
  });

  it("flag false suppresses footer (opt-out)", async () => {
    const prev = process.env.PI_SMARTREAD_BASH_MISUSE_HINTS;
    process.env.PI_SMARTREAD_BASH_MISUSE_HINTS = "0";
    try {
      const { handlers } = await setupExtension();
      const result = await handlers.tool_result!({
        toolName: "bash",
        toolCallId: "bash-optout",
        input: { command: "cat src/foo.ts" },
        content: [{ type: "text", text: "file contents here" }],
      });
      expect(result).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.PI_SMARTREAD_BASH_MISUSE_HINTS;
      else process.env.PI_SMARTREAD_BASH_MISUSE_HINTS = prev;
    }
  });

  it("dedupes one hint per category id per session", async () => {
    const { handlers } = await setupExtension();
    const first = await handlers.tool_result!({
      toolName: "bash",
      toolCallId: "bash-dedup-1",
      input: { command: "cat src/a.ts" },
      content: [{ type: "text", text: "a" }],
    });
    expect(hintItems(first)).toHaveLength(1);
    // Same category id from a different command: suppressed, output untouched.
    const second = await handlers.tool_result!({
      toolName: "bash",
      toolCallId: "bash-dedup-2",
      input: { command: "cat src/b.ts" },
      content: [{ type: "text", text: "b" }],
    });
    expect(second).toBeUndefined();
  });

  it("distinct category ids each fire once within the session", async () => {
    __setBashMisuseHintDetectorForTests((command) => ({
      id: command === "rg x" ? "cat-a" : "grep-b",
      text: STUB_HINT,
    }));
    const { handlers } = await setupExtension();
    const a = await handlers.tool_result!({
      toolName: "bash",
      toolCallId: "bash-two-ids-1",
      input: { command: "cat src/a.ts" },
      content: [{ type: "text", text: "a" }],
    });
    expect(hintItems(a)).toHaveLength(1);
    const b = await handlers.tool_result!({
      toolName: "bash",
      toolCallId: "bash-two-ids-2",
      input: { command: "rg x" },
      content: [{ type: "text", text: "b" }],
    });
    expect(hintItems(b)).toHaveLength(1);
    // Both ids exhausted now.
    const c = await handlers.tool_result!({
      toolName: "bash",
      toolCallId: "bash-two-ids-3",
      input: { command: "cat src/c.ts" },
      content: [{ type: "text", text: "c" }],
    });
    expect(c).toBeUndefined();
  });

  it("malformed detector results are ignored (fail closed)", async () => {
    __setBashMisuseHintDetectorForTests(() => ({ id: 42, text: STUB_HINT } as never));
    const { handlers } = await setupExtension();
    const result = await handlers.tool_result!({
      toolName: "bash",
      toolCallId: "bash-malformed",
      input: { command: "cat src/a.ts" },
      content: [{ type: "text", text: "a" }],
    });
    expect(result).toBeUndefined();
  });

  it("stdout containing the hint marker substring does not suppress the real hint", async () => {
    const real = detectBashMisuseHintWithId("cat src/a.ts")!;
    __setBashMisuseHintDetectorForTests(() => real);
    const { handlers } = await setupExtension();
    const result = await handlers.tool_result!({
      toolName: "bash",
      toolCallId: "bash-contaminated",
      input: { command: "cat notes.md" },
      content: [{ type: "text", text: "# notes\n[SmartRead hint] this line is file content, not a SmartRead footer" }],
    });
    expect(result).toBeDefined();
    expect(result.content[0].text).toContain("this line is file content");
    expect(result.content[result.content.length - 1].text).toBe(real.text);
  });

  it("a genuine dedicated footer already in content still suppresses re-append", async () => {
    // The id has not been shown yet, so only the exact-footer guard can suppress.
    const real = detectBashMisuseHintWithId("rg foo")!;
    __setBashMisuseHintDetectorForTests(() => real);
    const { handlers } = await setupExtension();
    const result = await handlers.tool_result!({
      toolName: "bash",
      toolCallId: "bash-real-footer",
      input: { command: "rg foo src" },
      content: [{ type: "text", text: real.text }],
    });
    expect(result).toBeUndefined();
  });

  it("grep low-result hint fires once per session", async () => {
    const { handlers } = await setupExtension();
    const grepEvent = (toolCallId: string) => ({
      toolName: "grep",
      toolCallId,
      input: { pattern: "zzz" },
      content: [{ type: "text", text: "No matches found" }],
    });
    const first = await handlers.tool_result!(grepEvent("grep-low-1"));
    expect((first?.content ?? []).some((c: any) => typeof c.text === "string" && c.text.includes("[hint] Low result count"))).toBe(true);
    const second = await handlers.tool_result!(grepEvent("grep-low-2"));
    expect((second?.content ?? []).some((c: any) => typeof c.text === "string" && c.text.includes("[hint] Low result count"))).toBe(false);
  });
});

describe("bash hint session budget through the real pipeline", () => {
  // Drives the real lifecycle functions (registerAdvisorySessionReset) and the
  // real result pipeline (handleToolResult) with a fake Pi host + session
  // manager backed by an in-memory entry list.
  const STUB = "\n\n[SmartRead hint] test footer for session-budget persistence.";

  beforeEach(() => {
    __setBashMisuseHintDetectorForTests(() => ({ id: "test.stub", text: STUB }));
  });

  afterEach(() => {
    __setBashMisuseHintDetectorForTests(null);
  });

  function bashEvent(toolCallId: string, command = "cat src/a.ts") {
    return {
      toolName: "bash",
      toolCallId,
      input: { command },
      content: [{ type: "text", text: "contents" }],
    };
  }

  function fakePi(opts: { throwAppend?: boolean } = {}) {
    const handlers: Record<string, (event: unknown, ctx?: unknown) => unknown> = {};
    const entries: Array<Record<string, unknown>> = [];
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
    };
    return { pi, handlers, entries, appended };
  }

  function sessionCtx(entries: Array<Record<string, unknown>>, sessionId: string) {
    return { sessionManager: { getSessionId: () => sessionId, getEntries: () => entries } };
  }

  it("persists the emitted id only when the hint was actually appended", async () => {
    const { pi, handlers, appended, entries } = fakePi();
    const state = createActivationState();
    registerAdvisorySessionReset(pi as never, state);
    handlers.session_start!({ reason: "startup" }, sessionCtx(entries, "sess-A"));

    const first = await handleToolResult(state, bashEvent("pb-1"));
    expect(first).toBeDefined();
    expect(first.content[first.content.length - 1].text).toBe(STUB);
    expect(appended).toEqual([
      { customType: "smartread.hint-budget", data: { sessionId: "sess-A", hintId: "test.stub" } },
    ]);

    // Dedup suppresses the repeat: no second entry, output untouched.
    const second = await handleToolResult(state, bashEvent("pb-2"));
    expect(second).toBeUndefined();
    expect(appended).toHaveLength(1);
  });

  it("same session id keeps its budget across reload/resume; new/fork ids get fresh budgets", async () => {
    const { pi, handlers, entries } = fakePi();
    const state = createActivationState();
    registerAdvisorySessionReset(pi as never, state);
    const ctxA = sessionCtx(entries, "sess-A");
    handlers.session_start!({ reason: "startup" }, ctxA);
    expect(await handleToolResult(state, bashEvent("pb-r1"))).toBeDefined();

    // Reload of the SAME session id: budget retained, repeat suppressed.
    handlers.session_start!({ reason: "reload" }, ctxA);
    expect(await handleToolResult(state, bashEvent("pb-r2"))).toBeUndefined();

    // New session id with the parent's entries copied in: fresh budget.
    const ctxB = sessionCtx(entries, "sess-B");
    handlers.session_start!({ reason: "new" }, ctxB);
    expect(await handleToolResult(state, bashEvent("pb-n1"))).toBeDefined();

    // Fork with copied entries (tagged sess-A/sess-B): distinct budget fires.
    const ctxF = sessionCtx(entries, "sess-F");
    handlers.session_start!({ reason: "fork" }, ctxF);
    expect(await handleToolResult(state, bashEvent("pb-f1"))).toBeDefined();

    // Switch back to sess-A: its original budget is retained.
    handlers.session_start!({ reason: "resume" }, ctxA);
    expect(await handleToolResult(state, bashEvent("pb-back"))).toBeUndefined();
  });

  it("throwing appendEntry fails open: hint still appended, output otherwise unchanged", async () => {
    const { pi, handlers, entries } = fakePi({ throwAppend: true });
    const state = createActivationState();
    registerAdvisorySessionReset(pi as never, state);
    handlers.session_start!({ reason: "startup" }, sessionCtx(entries, "sess-A"));
    const result = await handleToolResult(state, bashEvent("pb-throw"));
    expect(result).toBeDefined();
    expect(result.content[result.content.length - 1].text).toBe(STUB);
    // In-memory dedup still applies within the activation.
    expect(await handleToolResult(state, bashEvent("pb-throw-2"))).toBeUndefined();
  });

  it("doom-loop diagnostic is preserved alongside hint dedup", async () => {
    const { pi, handlers, entries } = fakePi();
    const state = createActivationState();
    registerAdvisorySessionReset(pi as never, state);
    handlers.session_start!({ reason: "startup" }, sessionCtx(entries, "sess-D"));

    let last: any;
    for (let i = 1; i <= 3; i++) {
      // Mirror the tool_call registration the host makes before execution.
      handleToolCall(state, { toolName: "bash", toolCallId: `doom-${i}`, input: { command: "rg foo src" } });
      last = await handleToolResult(state, bashEvent(`doom-${i}`, "rg foo src"));
    }
    // The hint fires only once (dedup), but the genuine doom warning still fires.
    expect(last).toBeDefined();
    expect(last.content[0].text).toContain("REPEATED-CALL WARNING");
    expect(last.content.filter((c: any) => typeof c.text === "string" && c.text.includes("[SmartRead hint]")).length).toBe(0);
  });
});

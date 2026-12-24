/** Strict LSP tool tests — Wave 5a. Hermetic: no servers, no IO. */
import { describe, expect, it } from "vitest";
import { createLspTool, LSP_DESCRIPTION } from "../../../src/lsp/lsp-tool.js";
import { ToolRegistry, ToolCategory } from "../../../src/tool-registry.js";

const ctx = { cwd: "/tmp/lsp-tool-test" } as never;

async function run(params: Record<string, unknown>) {
  const tool = createLspTool();
  return (tool.execute as Function)("call-1", params, undefined, undefined, ctx);
}

async function runError(params: Record<string, unknown>): Promise<string> {
  try {
    await run(params);
  } catch (err) {
    return String((err as Error).message);
  }
  throw new Error("expected tool error, got success");
}

describe("lsp-tool", () => {
  it("unknown operation → tool error", async () => {
    expect(await runError({ operation: "nopeNotAnOp" })).toMatch(/unknown operation/);
  });

  it("missing operation → tool error", async () => {
    expect(await runError({})).toMatch(/unknown operation/);
  });

  it("foreign field (hover+query) → error", async () => {
    expect(
      await runError({ operation: "hover", path: "a.ts", position: { line: 0, character: 0 }, query: "x" }),
    ).toMatch(/foreign field "query"/);
  });

  it("resolveCodeAction requires selection and rejects raw codeAction, including mixed requests", async () => {
    const base = { operation: "resolveCodeAction", path: "a.ts", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } };
    expect(await runError(base)).toMatch(/requires field "selection"/);
    expect(await runError({ ...base, codeAction: { title: "old" } })).toMatch(/foreign field "codeAction"/);
    expect(await runError({ ...base, selection: { actionId: "opaque", sourceSha256: "A".repeat(64) } })).toMatch(/sourceSha256/);
  });

  it("request-without-method → error", async () => {
    expect(await runError({ operation: "request", params: {} })).toMatch(/requires field "method"/);
  });

  it("negative position → error", async () => {
    expect(
      await runError({ operation: "hover", path: "a.ts", position: { line: -1, character: 0 } }),
    ).toMatch(/invalid 0-based position/);
  });

  it("negative character → error", async () => {
    expect(
      await runError({ operation: "hover", path: "a.ts", position: { line: 0, character: -2 } }),
    ).toMatch(/invalid 0-based position/);
  });

  it("missing required path (hover) → error", async () => {
    expect(await runError({ operation: "hover", position: { line: 0, character: 0 } })).toMatch(
      /requires field "path"/,
    );
  });

  it("empty path with valid op → unavailable envelope, not throw", async () => {
    const result = await run({ operation: "documentSymbols", path: "missing-file-xyz.ts" });
    const env = result.details.envelope;
    expect(env.status).toBe("unavailable");
    expect(env.operation).toBe("documentSymbols");
    expect(env.server.positionEncoding).toBe("utf-16");
  });

  it("missing explicit server → unavailable envelope with intact provenance", async () => {
    const env = await run({
      operation: "workspaceSymbols",
      query: "foo",
      server: "__missing_lsp_server__",
    });
    const envelope = env.details.envelope;
    expect(envelope.status).toBe("unavailable");
    expect(envelope.operation).toBe("workspaceSymbols");
    expect(envelope.server).toMatchObject({ projectRoot: expect.any(String) });
    expect(envelope.meta).toMatchObject({ truncated: false });
  });

  it("returns a Pi-renderable AgentToolResult instead of a raw envelope", async () => {
    const result = await run({ operation: "capabilities" });
    expect(result.content).toEqual([
      { type: "text", text: expect.stringContaining("\"operation\":\"capabilities\"") },
    ]);
    expect(result.details.envelope.operation).toBe("capabilities");
  });

  it("preserves the strict envelope verbatim in result details", async () => {
    const result = await run({ operation: "capabilities" });
    const env = result.details.envelope;
    expect(Object.keys(env).sort()).toEqual(
      expect.arrayContaining(["status", "operation", "method", "server", "result", "meta"]),
    );
    expect(env.operation).toBe("capabilities");
    expect(JSON.parse(result.content[0].text)).toEqual(env);
  });

  it("description mentions read-only + 0-based", () => {
    expect(LSP_DESCRIPTION).toMatch(/read-only/i);
    expect(LSP_DESCRIPTION).toMatch(/0-based/);
  });

  it("description mentions exact server routing + proposals-not-mutations", () => {
    expect(LSP_DESCRIPTION).toMatch(/exact server/i);
    expect(LSP_DESCRIPTION).toMatch(/proposal/i);
  });

  it("description distinguishes LSP semantics from inspect structural analysis", () => {
    expect(LSP_DESCRIPTION).toMatch(/use inspect/i);
    expect(LSP_DESCRIPTION).toMatch(/structural|architecture/i);
    expect(LSP_DESCRIPTION).toMatch(/definitions|references|diagnostics/i);
  });

  it("tool schema enumerates the strict operation surface and rejects invented discovery ops", () => {
    const schema = createLspTool().parameters as any;
    expect(schema.properties.operation.enum).toContain("workspaceSymbols");
    expect(schema.properties.operation.enum).toContain("findReferences");
    expect(schema.properties.operation.enum).not.toContain("listOperations");
    expect(schema.properties.operation.description).toMatch(/no listOperations/i);
  });

  it("tool schema documents operation-specific field shapes", () => {
    const schema = createLspTool().parameters as any;
    expect(schema.properties.path.description).toMatch(/workspaceSymbols/i);
    expect(schema.properties.query.description).toMatch(/workspaceSymbols/i);
    expect(schema.properties.item.description).toMatch(/incomingCalls.*outgoingCalls/i);
    expect(schema.properties.selection.properties).toMatchObject({ actionId: expect.any(Object), sourceSha256: expect.any(Object) });
    expect(schema.properties).not.toHaveProperty("codeAction");
    expect(schema.properties.range.description).toMatch(/resolveCodeAction/);
    expect(schema.properties.ch).toMatchObject({ minLength: 1 });
    expect(schema.properties.ch.description).toMatch(/formatOnType/);
    expect(schema.properties.context.description).toMatch(/same full discovery query/);
    expect(schema.properties.formatting.properties).toMatchObject({
      tabSize: expect.any(Object),
      insertSpaces: expect.any(Object),
    });
    expect(schema.description).toMatch(/foreign fields/i);
  });

  it("tool factory shape: name LSP + parameters object", () => {
    const tool = createLspTool();
    expect(tool.name).toBe("LSP");
    expect(typeof tool.parameters).toBe("object");
  });

  it("registers via ToolRegistry registerOrReplace as READ", () => {
    const tool = createLspTool();
    ToolRegistry.getInstance().registerOrReplace({
      name: "LSP",
      description: tool.description,
      inputSchema: tool.parameters as Record<string, unknown>,
      execute: tool.execute,
      category: ToolCategory.READ,
    });
    const reg = ToolRegistry.getInstance().get("LSP");
    expect(reg?.category).toBe(ToolCategory.READ);
    ToolRegistry.getInstance().registerOrReplace({
      name: "LSP",
      description: tool.description,
      inputSchema: tool.parameters as Record<string, unknown>,
      execute: tool.execute,
      category: ToolCategory.READ,
    });
  });

  it("passes additive meta.readiness through the envelope verbatim", async () => {
    const additive = {
      status: "ok",
      operation: "hover",
      method: "textDocument/hover",
      server: { descriptorId: "ts", name: "ts", languageId: "typescript", projectRoot: "/tmp", positionEncoding: "utf-16" },
      result: { contents: "hover-text" },
      meta: { truncated: false, readiness: { state: "settling", basis: "progress" } },
    };
    const tool = createLspTool({ executeOperation: (async () => additive) as never });
    const result = await (tool.execute as Function)(
      "call-1",
      { operation: "hover", path: "a.ts", position: { line: 0, character: 0 } },
      undefined,
      undefined,
      ctx,
    );
    expect(result.details.envelope).toEqual(additive);
    expect(result.details.envelope.meta.readiness).toEqual({ state: "settling", basis: "progress" });
    expect(JSON.parse(result.content[0].text)).toEqual(additive);
  });

  it("description documents the TLS semantic-only cold-start trade-off", () => {
    expect(LSP_DESCRIPTION).toMatch(/semantic-only/i);
    expect(LSP_DESCRIPTION).toMatch(/readiness/i);
  });

  it("description gives actionable pathless workspaceSymbols/sessionStatus guidance without claiming empty proves absence", () => {
    expect(LSP_DESCRIPTION).toMatch(/pathless workspaceSymbols\/sessionStatus/i);
    expect(LSP_DESCRIPTION).toMatch(/returned server\.projectRoot/i);
    expect(LSP_DESCRIPTION).toMatch(/explicit server/i);
    expect(LSP_DESCRIPTION).toMatch(/empty.*not proof of absence/i);
  });
});

it("pages large navigation results by default and respects explicit limits", async () => {
  const sizes: unknown[] = [];
  const tool = createLspTool({ executeOperation: async (request) => {
    sizes.push((request as { limit?: number }).limit);
    return { status: "empty", result: [] } as never;
  } });
  for (const args of [{}, { limit: 4 }]) {
    const result = await (tool.execute as Function)("page", { operation: "documentSymbols", path: "a.ts", ...args }, undefined, undefined, { cwd: "/tmp" });
    expect(JSON.parse(result.content[0].text)).toEqual(result.details.envelope);
    expect(result.content[0].text).not.toContain("\n");
  }
  expect(sizes).toEqual([20, 4]);
});

it("collapses symbol output in Pi and keeps the expanded envelope", () => {
  const render = createLspTool().renderResult as Function;
  const envelope = { operation: "documentSymbols", status: "ok", result: [{ name: "fixture" }], meta: { truncated: true } };
  const result = { details: { envelope }, content: [{ type: "text", text: "proposal diff" }] };
  expect(render(result, { expanded: false }).render(120).join("")).toContain("1+ · fixture");
  expect(render(result, { expanded: true }).render(120).join("")).toContain("truncated");
  expect(render({ ...result, details: { envelope, proposal: {} } }, { expanded: false }).render(120).join("")).toContain("proposal diff");
});

import { describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeLspOperation, type ExecutorConnection } from "../../../src/lsp/lsp-executor.js";
import { LspDiagnosticsBroker } from "../../../src/lsp/lsp-diagnostics-broker.js";

const ROOT = "/repo";
const receipt = {
  canonicalPath: "/repo/src/a.ts", uri: "file:///repo/src/a.ts", version: 1, textHash: "hash",
  mutationGeneration: 1, submissionStamp: 1, syncConfig: { openClose: true, change: "full" as const },
  connectionId: "conn", transportId: "transport", storeId: "store", stateId: "state", positionEncoding: "utf-16" as const,
};

function connection(overrides: Partial<ExecutorConnection> = {}): ExecutorConnection {
  return {
    descriptorId: "ts", name: "ts", languageId: "typescript", languageIds: ["typescript"], projectRoot: ROOT,
    getCapabilityRegistry: () => ({ can: () => true }),
    prepareDocument: async () => receipt,
    request: async () => ({ contents: "ok" }),
    ...overrides,
  };
}

describe("executor recovery seam", () => {
  it("opts into uncertain preparation and retries one ContentModified read after preparing again", async () => {
    const prepareDocument = vi.fn(async (_path: string, _text?: string, _opts?: { signal?: AbortSignal; deadlineMs?: number; recoverUncertain?: boolean }) => receipt);
    const request = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("changed"), { code: -32801 }))
      .mockResolvedValueOnce({ contents: "recovered" });
    const conn = connection({ prepareDocument, request });
    const now = vi.fn(() => 1_000);

    const result = await executeLspOperation(
      { operation: "hover", path: "src/a.ts", position: { line: 0, character: 0 }, timeoutMs: 1000 },
      { cwd: ROOT, now, getManager: () => ({ getServer: async () => conn }) },
    );

    expect(result.status).toBe("ok");
    expect(result.result).toEqual({ contents: [{ kind: "plaintext", value: "recovered" }] });
    expect(prepareDocument).toHaveBeenCalledTimes(2);
    expect(prepareDocument.mock.calls[0]?.[2]).toMatchObject({ recoverUncertain: true, deadlineMs: 2_000 });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("passes a canonical in-bound file hint only for an implicit TypeScript read", async () => {
    const root = mkdtempSync(join(tmpdir(), "lsp-known-path-"));
    const file = join(root, "src", "a.ts");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(file, "export const value = 1;\n");
    const receivedOptions: Array<Record<string, unknown> | undefined> = [];
    const conn = connection({ projectRoot: root });
    try {
      await executeLspOperation(
        { operation: "hover", path: "src/a.ts", position: { line: 0, character: 0 } },
        { cwd: root, getManager: () => ({ getServer: async (_language, opts) => { receivedOptions.push(opts); return conn; } }) },
      );
      expect(receivedOptions[0]?.knownFilePath).toBe(realpathSync(file));
      await executeLspOperation(
        { operation: "hover", workspace: root, path: "src/a.ts", position: { line: 0, character: 0 } },
        { cwd: root, getManager: () => ({ getServer: async (_language, opts) => { receivedOptions.push(opts); return conn; } }) },
      );
      expect(receivedOptions[1]?.knownFilePath).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not start diagnostics after document preparation exhausts the request deadline", async () => {
    let clock = 1_000;
    const prepareDocument = vi.fn(async () => {
      clock = 2_001;
      return receipt;
    });
    const pullDocument = vi.fn(async () => ({ diagnostics: [], confirmed: true }));
    const conn = connection({
      prepareDocument,
      getDiagnosticsBroker: () => ({ pullDocument }),
    });

    const result = await executeLspOperation(
      { operation: "diagnostics", path: "src/a.ts", timeoutMs: 1_000 },
      { cwd: ROOT, now: () => clock, getManager: () => ({ getServer: async () => conn }) },
    );

    expect(result.status).toBe("timeout");
    expect(pullDocument).not.toHaveBeenCalled();
  });

  it("bounds reacquisition and releases a lease that resolves after the deadline", async () => {
    let resolveAcquire!: (value: { conn: ExecutorConnection; key: string | null } | null) => void;
    const acquire = vi.fn()
      .mockResolvedValueOnce({ conn: connection({ request: async () => { throw Object.assign(new Error("connection reset"), { code: "DEAD_CONNECTION" }); } }), key: "dead-lease" })
      .mockImplementationOnce(() => new Promise<{ conn: ExecutorConnection; key: string | null } | null>((resolvePromise) => {
        resolveAcquire = resolvePromise;
      }));
    const release = vi.fn();
    const dead = connection({ request: async () => { throw Object.assign(new Error("connection reset"), { code: "DEAD_CONNECTION" }); } });
    const replacement = connection();

    const started = Date.now();
    const result = await executeLspOperation(
      { operation: "hover", path: "src/a.ts", position: { line: 0, character: 0 }, timeoutMs: 20 },
      { cwd: ROOT, acquire, release, getManager: () => ({ getServer: async () => dead }) },
    );

    expect(result.status).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(100);
    resolveAcquire({ conn: replacement, key: "late-lease" });
    await Promise.resolve();
    await Promise.resolve();
    expect(release).toHaveBeenCalledWith("late-lease");
  });

  it("retries a real broker document pull once after ContentModified", async () => {
    const request = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("content changed"), { code: -32801 }))
      .mockResolvedValueOnce({ kind: "full", items: [{ message: "recovered" }] });
    const broker = new LspDiagnosticsBroker({
      request,
      getCapabilityRegistry: () => null,
      getServerCapabilities: () => ({ diagnosticProvider: true }),
      supportsPull: () => true,
      supportsWorkspacePull: () => false,
    });
    const conn = connection({ getDiagnosticsBroker: () => broker });

    const result = await executeLspOperation(
      { operation: "diagnostics", path: "src/a.ts", timeoutMs: 1000 },
      { cwd: ROOT, getManager: () => ({ getServer: async () => conn }) },
    );

    expect(request).toHaveBeenCalledTimes(2);
    expect(result.status).toBe("ok");
    expect(result.result).toMatchObject([{ message: "recovered" }]);
  });

  it("times out and aborts a pending real broker document pull", async () => {
    let requestSignal: AbortSignal | undefined;
    const request = vi.fn((_method: string, _params: unknown, opts?: { signal?: AbortSignal }) => {
      requestSignal = opts?.signal;
      return new Promise(() => {});
    });
    const broker = new LspDiagnosticsBroker({
      request,
      getCapabilityRegistry: () => null,
      getServerCapabilities: () => ({ diagnosticProvider: true }),
      supportsPull: () => true,
      supportsWorkspacePull: () => false,
    });
    const conn = connection({ getDiagnosticsBroker: () => broker });

    const result = await executeLspOperation(
      { operation: "diagnostics", path: "src/a.ts", timeoutMs: 20 },
      { cwd: ROOT, getManager: () => ({ getServer: async () => conn }) },
    );

    expect(result.status).toBe("timeout");
    expect(request).toHaveBeenCalledTimes(1);
    expect(requestSignal?.aborted).toBe(true);
  });

  it("does not opt into uncertain preparation for mutations", async () => {
    const prepareDocument = vi.fn(async (_path: string, _text?: string, _opts?: { signal?: AbortSignal; deadlineMs?: number; recoverUncertain?: boolean }) => receipt);
    const request = vi.fn(async () => ({ documentChanges: [] }));
    const conn = connection({ prepareDocument, request });

    await executeLspOperation(
      { operation: "rename", path: "src/a.ts", position: { line: 0, character: 0 }, newName: "next" },
      { cwd: ROOT, getManager: () => ({ getServer: async () => conn }) },
    );

    expect(prepareDocument).toHaveBeenCalledTimes(1);
    expect(prepareDocument.mock.calls[0]?.[2]?.recoverUncertain).not.toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
  });
});

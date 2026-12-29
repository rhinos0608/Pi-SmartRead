import { afterEach, describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LSPConnection } from "../../../src/lsp/lsp-connection.js";
import { LSPManager, _clearSessionStore, sessionStore } from "../../../src/lsp/lsp-manager.js";
import * as runtime from "../../../src/language-intelligence/language-intelligence-runtime.js";

const root = join(tmpdir(), "pi-smartread-session-known-language");

afterEach(() => {
  _clearSessionStore();
  vi.restoreAllMocks();
});

describe("known-file LSP session resolution", () => {
  it("uses the installed resolver for an implicit known TS variant when sampling missed it", async () => {
    const resolveServers = vi.spyOn(runtime, "resolveAllLanguageServers").mockReturnValue([{
      status: "available",
      languageId: "typescript",
      root,
      descriptorId: "known-typescript",
      executable: "/opt/tools/typescript-language-server",
      args: ["--stdio"],
      tier: "managed",
      role: "primary",
    }]);
    vi.spyOn(LSPConnection.prototype, "start").mockResolvedValue(undefined);
    const manager = new LSPManager(root);
    const server = await manager.getServer("typescript", {
      purpose: "request",
      allowInstall: false,
      knownFilePath: join(root, "src", "entry.mts"),
    });

    expect(resolveServers).toHaveBeenCalledWith(join(root, "src", "entry.mts"), root);
    expect(server?.descriptorId).toBe("known-typescript");
    expect(sessionStore.size).toBe(1);
    await manager.shutdown();
  });

  it("does not use the fallback for a different file language or an explicit role mismatch", async () => {
    const resolveServers = vi.spyOn(runtime, "resolveAllLanguageServers").mockReturnValue([{
      status: "available",
      languageId: "typescript",
      root,
      descriptorId: "known-typescript",
      executable: "/opt/tools/typescript-language-server",
      args: ["--stdio"],
      tier: "managed",
      role: "primary",
    }]);
    const manager = new LSPManager(root);

    await expect(manager.getServer("typescript", { allowInstall: false, knownFilePath: join(root, "src", "entry.py") })).resolves.toBeNull();
    await expect(manager.getServer("typescript", { allowInstall: false, knownFilePath: join(root, "src", "entry.ts"), role: "secondary" })).resolves.toBeNull();
    expect(resolveServers).toHaveBeenCalledTimes(1);
  });
});

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LSPConnection } from "../../../src/lsp/lsp-connection.js";
import { acquireSession, cachedManager, releaseLease, sessionStore, shutdownAllManagers } from "../../../src/lsp/lsp-manager.js";

const root = "/tmp/smartread-idle-fixture";
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("PI_LSP_IDLE_MS", "1000");
  vi.spyOn(LSPConnection.prototype, "start").mockResolvedValue(undefined);
  vi.spyOn(LSPConnection.prototype, "shutdown").mockResolvedValue(undefined);
  (cachedManager(root) as any).availableConfigs = [
    { command: "mock", args: [], descriptorId: "shared", languageIds: ["c", "cpp"] },
    { command: "other", args: [], descriptorId: "other", languageIds: ["python"] },
  ];
});
afterEach(async () => {
  await shutdownAllManagers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

it("shares workspace and strict connections, evicts independently and restarts after release", async () => {
  const mgr = cachedManager(root);
  const symbols = vi.spyOn(LSPConnection.prototype, "workspaceSymbol").mockResolvedValue([]);
  const lease = await acquireSession(root + "/.", "c", { allowInstall: false });
  expect(lease).toBeTruthy();
  await mgr.workspaceSymbol("test");
  expect(symbols).toHaveBeenCalledTimes(2);
  expect(await mgr.getServer("cpp", { allowInstall: false })).toBe(lease!.conn);
  expect(LSPConnection.prototype.start).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(2000);
  expect(sessionStore.size).toBe(1);
  expect(sessionStore.get(lease!.key)?.conn).toBe(lease!.conn);
  releaseLease(lease!.key, lease!.conn);
  await vi.advanceTimersByTimeAsync(999);
  expect(sessionStore.size).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(sessionStore.size).toBe(0);
  expect(mgr.connectedLanguageCount).toBe(0);
  expect(LSPConnection.prototype.shutdown).toHaveBeenCalledTimes(2);
  await mgr.startAll();
  expect(LSPConnection.prototype.start).toHaveBeenCalledTimes(4);
  expect(await mgr.getServer("cpp")).not.toBe(lease!.conn);
});

it("protects pending transport work and resets the budget on reuse", async () => {
  const mgr = cachedManager(root);
  const server = await mgr.getServer("python");
  const pending = vi.spyOn(server!, "hasPendingRequests").mockReturnValue(true);
  await vi.advanceTimersByTimeAsync(2000);
  expect(sessionStore.size).toBe(1);
  pending.mockReturnValue(false);
  await vi.advanceTimersByTimeAsync(500);
  expect(await mgr.getServer("python")).toBe(server);
  await vi.advanceTimersByTimeAsync(500);
  expect(sessionStore.size).toBe(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(sessionStore.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

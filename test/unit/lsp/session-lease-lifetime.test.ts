import { afterEach, describe, expect, it, vi } from "vitest";
import { LSPConnection } from "../../../src/lsp/lsp-connection.js";
import { cachedManager, evictManagerForRoot, isManagerEvictionPending, sessionStore, _clearSessionStore } from "../../../src/lsp/lsp-manager.js";
import { withServer } from "../../../src/lsp/lsp-server-operation.js";

const root = "/tmp/pi-smartread-session-lease-lifetime";

afterEach(() => {
  _clearSessionStore();
  vi.restoreAllMocks();
});

describe("session operation leases", () => {
  it("does not start session acquisition when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const manager = cachedManager(root);
    const getServer = vi.spyOn(manager, "getServer").mockRejectedValue(new Error("lookup should not run"));

    await expect(withServer(root, "typescript", async () => "unused", { timeoutMs: 100, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(getServer).not.toHaveBeenCalled();
  });

  it("does not dispatch an action aborted between acquisition and dispatch", async () => {
    const controller = new AbortController();
    const action = vi.fn().mockRejectedValue(new Error("action should not run"));
    const key = "session-lease-lifetime-abort";
    const server = {
      get sessionKey() {
        queueMicrotask(() => controller.abort());
        return key;
      },
    } as any;
    sessionStore.set(key, { conn: server, fingerprint: "fp", descriptorId: "lease-lifetime", root, leases: 0, lastUsed: Date.now() } as any);
    const manager = cachedManager(root);
    const getServer = vi.spyOn(manager, "getServer").mockResolvedValue(server);

    await expect(withServer(root, "typescript", action, { descriptorId: "lease-lifetime", allowInstall: false, timeoutMs: 100, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(action).not.toHaveBeenCalled();
    expect(sessionStore.get(key)?.leases).toBe(0);
    expect(getServer).toHaveBeenCalledTimes(1);
  });

  it("observes a dispatch rejection when cancellation precedes budget observation", async () => {
    const controller = new AbortController();
    const action = vi.fn().mockRejectedValue(new Error("action should not run"));
    const key = "session-lease-lifetime-prebudget";
    const server = {
      get sessionKey() {
        controller.abort();
        return key;
      },
    } as any;
    sessionStore.set(key, { conn: server, fingerprint: "fp", descriptorId: "lease-lifetime", root, leases: 0, lastUsed: Date.now() } as any);
    const manager = cachedManager(root);
    vi.spyOn(manager, "getServer").mockResolvedValue(server);

    await expect(withServer(root, "typescript", action, { descriptorId: "lease-lifetime", allowInstall: false, timeoutMs: 100, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(action).not.toHaveBeenCalled();
    expect(sessionStore.get(key)?.leases).toBe(0);
  });

  it("keeps another operation's lease intact when one caller cancels", async () => {
    let finish!: () => void;
    let entered!: () => void;
    const actionEntered = new Promise<void>((resolve) => { entered = resolve; });
    const firstAction = new Promise<void>((resolve) => { finish = resolve; });
    const controller = new AbortController();
    const key = "session-lease-lifetime-concurrent";
    const server = { sessionKey: key } as any;
    sessionStore.set(key, { conn: server, fingerprint: "fp", descriptorId: "lease-lifetime", root, leases: 0, lastUsed: Date.now() } as any);
    const manager = cachedManager(root);
    vi.spyOn(manager, "getServer").mockResolvedValue(server);

    const cancelled = withServer(root, "typescript", async () => { entered(); await firstAction; return "first"; }, { descriptorId: "lease-lifetime", allowInstall: false, timeoutMs: 1000, signal: controller.signal });
    await actionEntered;
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    expect(sessionStore.get(key)?.leases).toBe(1);

    await expect(withServer(root, "typescript", async () => "second", { descriptorId: "lease-lifetime", allowInstall: false, timeoutMs: 1000 })).resolves.toBe("second");
    expect(sessionStore.get(key)?.leases).toBe(1);
    finish();
    await vi.waitFor(() => expect(sessionStore.get(key)?.leases).toBe(0));
  });

  it("keeps a leased connection protected until a budget-raced action settles", async () => {
    let finish!: () => void;
    let entered!: () => void;
    const actionEntered = new Promise<void>((resolve) => { entered = resolve; });
    const action = new Promise<string>((resolve) => { finish = () => resolve("done"); });
    vi.spyOn(LSPConnection.prototype, "start").mockResolvedValue(undefined);
    const shutdown = vi.spyOn(LSPConnection.prototype, "shutdown").mockResolvedValue(undefined);
    const manager = cachedManager(root);
    (manager as any).availableConfigs = [{ command: "fake-lsp", args: [], languageIds: ["typescript"], descriptorId: "lease-lifetime" }];

    const result = withServer(root, "typescript", async () => { entered(); return action; }, { descriptorId: "lease-lifetime", allowInstall: false, timeoutMs: 10 });
    await actionEntered;
    const entry = [...sessionStore.values()][0];
    expect(entry?.leases).toBe(1);
    await expect(evictManagerForRoot(root)).resolves.toBe(false);
    expect(isManagerEvictionPending(root)).toBe(true);
    await expect(result).rejects.toThrow();
    expect(entry?.leases).toBe(1);
    expect(shutdown).not.toHaveBeenCalled();

    finish();
    await vi.waitFor(() => expect(shutdown).toHaveBeenCalledTimes(1));
    expect(entry?.leases).toBe(0);
    expect(isManagerEvictionPending(root)).toBe(false);
  });
});

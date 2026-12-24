import { afterEach, describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LSPConnection } from "../../../src/lsp/lsp-connection.js";
import * as runtime from "../../../src/language-intelligence/language-intelligence-runtime.js";
import { LSPManager, acquireLease, acquireSession, cachedManager, evictManagerForRoot, invalidateSession, releaseLease, sessionStore, _clearSessionStore, shutdownAllManagers } from "../../../src/lsp/lsp-manager.js";

const root = join(tmpdir(), "pi-smartread-session-singleflight");

afterEach(async () => {
  await shutdownAllManagers();
  _clearSessionStore();
  vi.restoreAllMocks();
});

describe("session startup single-flight", () => {
  it("shares one in-flight connection and registers one lease per acquisition", async () => {
    let finish!: () => void;
    const started = new Promise<void>((resolve) => { finish = resolve; });
    const start = vi.spyOn(LSPConnection.prototype, "start").mockImplementation(async () => {
      await started;
    });
    const manager = cachedManager(root);
    (manager as any).availableConfigs = [{ command: "fake-lsp", args: [], languageIds: ["typescript"], descriptorId: "singleflight-ts" }];

    const acquisitions = Array.from({ length: 3 }, () => acquireSession(root, "typescript", { descriptorId: "singleflight-ts", allowInstall: false }));
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    finish();
    const sessions = await Promise.all(acquisitions);

    expect(sessions.every(Boolean)).toBe(true);
    expect(new Set(sessions.map((session) => session?.conn)).size).toBe(1);
    expect(sessionStore.size).toBe(1);
    expect([...sessionStore.values()][0]?.leases).toBe(3);
  });

  it("keeps distinct session fingerprints in separate pending starts", async () => {
    let finish!: () => void;
    const started = new Promise<void>((resolve) => { finish = resolve; });
    const start = vi.spyOn(LSPConnection.prototype, "start").mockImplementation(async () => { await started; });
    const shutdown = vi.spyOn(LSPConnection.prototype, "shutdown").mockResolvedValue(undefined);
    const manager = cachedManager(`${root}-distinct-fingerprints`);
    (manager as any).availableConfigs = [{ command: "fake-lsp", args: [], languageIds: ["typescript"], descriptorId: "singleflight-distinct" }];

    const left = acquireSession(`${root}-distinct-fingerprints`, "typescript", { descriptorId: "singleflight-distinct", settings: { mode: "left" }, allowInstall: false });
    const right = acquireSession(`${root}-distinct-fingerprints`, "typescript", { descriptorId: "singleflight-distinct", settings: { mode: "right" }, allowInstall: false });
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2));
    finish();
    const sessions = await Promise.all([left, right]);

    expect(sessions[0]).not.toBe(sessions[1]);
    expect(sessionStore.size).toBe(2);

    await shutdownAllManagers();
    expect(shutdown).toHaveBeenCalledTimes(2);
    expect(sessionStore.size).toBe(0);
  });

  it("does not retire a published fingerprint while its acquisition is waiting to lease it", async () => {
    const rootWithFingerprints = `${root}-lease-race`;
    let finishA!: () => void;
    let finishB!: () => void;
    const startedA = new Promise<void>((resolve) => { finishA = resolve; });
    const startedB = new Promise<void>((resolve) => { finishB = resolve; });
    let startIndex = 0;
    const starts = vi.spyOn(LSPConnection.prototype, "start").mockImplementation(async () => {
      await (startIndex++ === 0 ? startedA : startedB);
    });
    const shutdown = vi.spyOn(LSPConnection.prototype, "shutdown").mockResolvedValue(undefined);
    const manager = cachedManager(rootWithFingerprints);
    (manager as any).availableConfigs = [{ command: "fake-lsp", args: [], languageIds: ["typescript"], descriptorId: "lease-race" }];

    const acquisitionA = acquireSession(rootWithFingerprints, "typescript", { descriptorId: "lease-race", settings: { mode: "A" }, allowInstall: false });
    await vi.waitFor(() => expect(starts).toHaveBeenCalledTimes(1));
    const acquisitionB = acquireSession(rootWithFingerprints, "typescript", { descriptorId: "lease-race", settings: { mode: "B" }, allowInstall: false });
    await vi.waitFor(() => expect(starts).toHaveBeenCalledTimes(2));
    finishA();
    const sessionA = await acquisitionA;
    finishB();
    const sessionB = await acquisitionB;

    expect(sessionA).not.toBeNull();
    expect(sessionB).not.toBeNull();
    expect(sessionStore.get(sessionA!.key)?.conn).toBe(sessionA!.conn);
    expect(sessionA!.conn).not.toBe(sessionB!.conn);
    expect(shutdown).not.toHaveBeenCalledWith(sessionA!.conn);
  });

  it("shares pending starts across manager instances for canonical aliases", async () => {
    let finish!: () => void;
    const started = new Promise<void>((resolve) => { finish = resolve; });
    const start = vi.spyOn(LSPConnection.prototype, "start").mockImplementation(async () => { await started; });
    const shutdown = vi.spyOn(LSPConnection.prototype, "shutdown").mockResolvedValue(undefined);
    const canonicalRoot = `${root}-alias`;
    const first = cachedManager(canonicalRoot);
    const alias = new LSPManager(`${canonicalRoot}/nested/..`);
    (first as any).availableConfigs = [{ command: "fake-lsp", args: [], languageIds: ["typescript"], descriptorId: "singleflight-alias" }];
    (alias as any).availableConfigs = [{ command: "fake-lsp", args: [], languageIds: ["typescript"], descriptorId: "singleflight-alias" }];

    const left = first.getServer("typescript", { descriptorId: "singleflight-alias", allowInstall: false });
    const right = alias.getServer("typescript", { descriptorId: "singleflight-alias", allowInstall: false });
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    finish();
    const sessions = await Promise.all([left, right]);

    expect(sessions[0]).toBe(sessions[1]);
    expect(sessionStore.size).toBe(1);

    await alias.shutdown();
    expect(shutdown).not.toHaveBeenCalled();
    await first.shutdown();
    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  it("does not publish a session when shutdown begins during configuration notification", async () => {
    let finishNotify!: () => void;
    const notified = new Promise<void>((resolve) => { finishNotify = resolve; });
    vi.spyOn(LSPConnection.prototype, "start").mockResolvedValue(undefined);
    vi.spyOn(LSPConnection.prototype, "notify").mockImplementation(async () => { await notified; });
    const shutdown = vi.spyOn(LSPConnection.prototype, "shutdown").mockResolvedValue(undefined);
    const manager = cachedManager(`${root}-notify-shutdown`);
    (manager as any).availableConfigs = [{ command: "fake-lsp", args: [], languageIds: ["typescript"], descriptorId: "singleflight-notify", settings: {} }];

    const acquisition = manager.getServer("typescript", { descriptorId: "singleflight-notify", allowInstall: false });
    await vi.waitFor(() => expect(LSPConnection.prototype.notify).toHaveBeenCalledTimes(1));
    const stopping = manager.shutdown();
    finishNotify();

    expect(await acquisition).toBeNull();
    await stopping;
    expect(sessionStore.size).toBe(0);
    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  it("shuts down a partially started eager connection after startup fails", async () => {
    const start = vi.spyOn(LSPConnection.prototype, "start").mockRejectedValue(new Error("startup failed"));
    const shutdown = vi.spyOn(LSPConnection.prototype, "shutdown").mockResolvedValue(undefined);
    const manager = cachedManager(`${root}-failed-eager-start`);
    (manager as any).availableConfigs = [{ command: "fake-lsp", args: [], languageIds: ["typescript"], descriptorId: "singleflight-eager" }];

    await manager.startAll();

    expect(start).toHaveBeenCalledTimes(1);
    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  it("does not start eager connections after shutdown", async () => {
    const start = vi.spyOn(LSPConnection.prototype, "start").mockResolvedValue(undefined);
    const manager = cachedManager(`${root}-start-after-shutdown`);
    (manager as any).availableConfigs = [{ command: "fake-lsp", args: [], languageIds: ["typescript"], descriptorId: "singleflight-eager" }];

    await manager.shutdown();
    await manager.startAll();

    expect(start).not.toHaveBeenCalled();
  });

  it("removes a failed start so a later acquisition can retry", async () => {
    const start = vi.spyOn(LSPConnection.prototype, "start")
      .mockRejectedValueOnce(new Error("startup failed"))
      .mockResolvedValue(undefined);
    vi.spyOn(LSPConnection.prototype, "shutdown").mockResolvedValue(undefined);
    const manager = cachedManager(`${root}-retry`);
    (manager as any).availableConfigs = [{ command: "fake-lsp", args: [], languageIds: ["typescript"], descriptorId: "singleflight-retry" }];

    await expect(acquireSession(`${root}-retry`, "typescript", { descriptorId: "singleflight-retry", allowInstall: false })).resolves.toBeNull();
    const session = await acquireSession(`${root}-retry`, "typescript", { descriptorId: "singleflight-retry", allowInstall: false });

    expect(session).not.toBeNull();
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("does not publish a start that finishes after manager shutdown", async () => {
    let finish!: () => void;
    const started = new Promise<void>((resolve) => { finish = resolve; });
    const start = vi.spyOn(LSPConnection.prototype, "start").mockImplementation(async () => { await started; });
    const shutdown = vi.spyOn(LSPConnection.prototype, "shutdown").mockResolvedValue(undefined);
    const manager = cachedManager(`${root}-shutdown`);
    (manager as any).availableConfigs = [{ command: "fake-lsp", args: [], languageIds: ["typescript"], descriptorId: "singleflight-shutdown" }];

    const acquisition = acquireSession(`${root}-shutdown`, "typescript", { descriptorId: "singleflight-shutdown", allowInstall: false });
    await vi.waitFor(() => expect(LSPConnection.prototype.start).toHaveBeenCalledTimes(1));
    await manager.shutdown();
    finish();

    expect(await acquisition).toBeNull();
    expect(sessionStore.size).toBe(0);
    const startedConnection = start.mock.contexts[0];
    expect(shutdown.mock.contexts.filter((connection) => connection === startedConnection)).toHaveLength(1);
  });

  it("does not let a new manager join a start pending during manager eviction", async () => {
    let finish!: () => void;
    const started = new Promise<void>((resolve) => { finish = resolve; });
    const start = vi.spyOn(LSPConnection.prototype, "start").mockImplementation(async () => { await started; });
    vi.spyOn(LSPConnection.prototype, "shutdown").mockResolvedValue(undefined);
    const evictedRoot = `${root}-evicted-pending`;
    const manager = cachedManager(evictedRoot);
    (manager as any).availableConfigs = [{ command: "fake-lsp", args: [], languageIds: ["typescript"], descriptorId: "singleflight-evicted" }];

    const oldAcquisition = manager.getServer("typescript", { descriptorId: "singleflight-evicted", allowInstall: false });
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    await expect(evictManagerForRoot(evictedRoot)).resolves.toBe(true);
    const replacement = cachedManager(evictedRoot);
    (replacement as any).availableConfigs = [{ command: "fake-lsp", args: [], languageIds: ["typescript"], descriptorId: "singleflight-evicted" }];
    const newAcquisition = replacement.getServer("typescript", { descriptorId: "singleflight-evicted", allowInstall: false });
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2));
    finish();

    expect(await oldAcquisition).toBeNull();
    expect(await newAcquisition).not.toBeNull();
    expect(sessionStore.size).toBe(1);
  });

  it("defers alias eviction until the canonical owner has no leases", async () => {
    const canonicalRoot = `${root}-evict-alias`;
    const aliasRoot = `${canonicalRoot}/nested/..`;
    const canonical = cachedManager(canonicalRoot);
    const alias = cachedManager(aliasRoot);
    (canonical as any).availableConfigs = [{ command: "fake-lsp", args: [], languageIds: ["typescript"], descriptorId: "evict-alias" }];
    (alias as any).availableConfigs = [{ command: "fake-lsp", args: [], languageIds: ["typescript"], descriptorId: "evict-alias" }];
    vi.spyOn(LSPConnection.prototype, "start").mockResolvedValue(undefined);
    vi.spyOn(LSPConnection.prototype, "shutdown").mockResolvedValue(undefined);
    const lease = await acquireSession(canonicalRoot, "typescript", { descriptorId: "evict-alias", allowInstall: false });
    expect(lease).not.toBeNull();

    await expect(evictManagerForRoot(aliasRoot)).resolves.toBe(false);
    releaseLease(lease!.key, lease!.conn);
    expect(alias).toBe(canonical);
    await vi.waitFor(() => expect(cachedManager(aliasRoot)).not.toBe(alias));
    expect(cachedManager(aliasRoot)).toBe(cachedManager(canonicalRoot));
    expect((alias as any).isShutdown).toBe(true);
  });

  it("does not reuse legacy keyless connections for settings or overrides", async () => {
    const legacyRoot = `${root}-legacy-keyless`;
    const manager = cachedManager(legacyRoot);
    const legacy = { closed: false } as unknown as LSPConnection;
    (manager as any).availableConfigs = [{ command: "fake-lsp", args: [], languageIds: ["typescript"], descriptorId: "legacy-keyless" }];
    (manager as any).connections.set("typescript", legacy);
    const start = vi.spyOn(LSPConnection.prototype, "start").mockResolvedValue(undefined);

    const requested = await manager.getServer("typescript", { settings: { mode: "new" } });

    expect(start).toHaveBeenCalledTimes(1);
    expect(requested).not.toBe(legacy);
    expect(requested?.descriptorId).toBe("legacy-keyless");
  });

  it("does not leak configured settings into a keyless default lookup", async () => {
    const cacheRoot = `${root}-default-after-override`;
    const manager = cachedManager(cacheRoot);
    (manager as any).availableConfigs = [{ command: "fake-lsp", args: [], languageIds: ["typescript"], descriptorId: "default-cache" }];
    const start = vi.spyOn(LSPConnection.prototype, "start").mockResolvedValue(undefined);

    const configured = await manager.getServer("typescript", { settings: { mode: "explicit" } });
    const defaulted = await manager.getServer("typescript");

    expect(configured).not.toBe(defaulted);
    expect(start).toHaveBeenCalledTimes(2);
    expect((configured as any)?.sessionSettings).toEqual({ mode: "explicit" });
    expect((defaulted as any)?.sessionSettings).toBeUndefined();
  });

  it("retains all supported languages for a shared known-file TypeScript/JavaScript descriptor", async () => {
    const knownRoot = `${root}-known-shared-languages`;
    vi.spyOn(runtime, "resolveAllLanguageServers").mockReturnValue([{
      status: "available", languageId: "typescript", root: knownRoot, descriptorId: "known-shared-tsjs",
      executable: "/opt/tools/typescript-language-server", args: ["--stdio"], tier: "managed", role: "primary",
    }]);
    vi.spyOn(LSPConnection.prototype, "start").mockResolvedValue(undefined);
    const manager = cachedManager(knownRoot);

    const server = await manager.getServer("typescript", { allowInstall: false, knownFilePath: join(knownRoot, "src", "entry.mts") });

    expect(server?.languageIds).toEqual(expect.arrayContaining(["typescript", "javascript"]));
  });

  it("awaits the same manager shutdown when global shutdown races an in-progress close", async () => {
    const shutdownRoot = `${root}-shared-shutdown`;
    let finishShutdown!: () => void;
    const closePending = new Promise<void>((resolve) => { finishShutdown = resolve; });
    const shutdown = vi.spyOn(LSPConnection.prototype, "shutdown").mockImplementation(() => closePending);
    vi.spyOn(LSPConnection.prototype, "start").mockResolvedValue(undefined);
    const manager = cachedManager(shutdownRoot);
    (manager as any).availableConfigs = [{ command: "fake-lsp", args: [], languageIds: ["typescript"], descriptorId: "shared-shutdown" }];
    await manager.getServer("typescript", { descriptorId: "shared-shutdown", allowInstall: false });

    const firstShutdown = manager.shutdown();
    await vi.waitFor(() => expect(shutdown).toHaveBeenCalledTimes(1));
    let globalFinished = false;
    const globalShutdown = shutdownAllManagers().then(() => { globalFinished = true; });
    await Promise.resolve();

    expect(globalFinished).toBe(false);
    finishShutdown();
    await Promise.all([firstShutdown, globalShutdown]);
    expect(globalFinished).toBe(true);
    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  it("ignores a stale connection release after the key was replaced", () => {
    const key = `${root}::singleflight-stale`;
    const stale = { shutdown: vi.fn() } as unknown as LSPConnection;
    const current = { shutdown: vi.fn() } as unknown as LSPConnection;
    sessionStore.set(key, { conn: current, fingerprint: "new", descriptorId: "singleflight-stale", root, leases: 1, lastUsed: Date.now() });

    releaseLease(key, stale);
    expect(sessionStore.get(key)?.leases).toBe(1);
    expect(acquireLease(key, stale)).toBeNull();
    invalidateSession(key, stale);
    expect(sessionStore.get(key)?.conn).toBe(current);
  });
});

/**
 * LSPManager — per-root server lifecycle, routing, and manager cache.
 *
 * Split from lsp-bridge.ts (Phase B): manager, LRU cache, cachedManager,
 * prepareDocument/shutdown/evict/invalidate helpers. No behavior change.
 */
import type { LspWorkspaceEdit } from "@rhinos0608/pi-workspace-protocol";
import { basename, dirname, resolve, relative, isAbsolute, sep } from "node:path";
import { LSPConnection } from "./lsp-connection.js";
import type { PreparedDocumentReceipt } from "./lsp-document-store.js";
import { canonicalProjectRoot, computeConfigFingerprint, buildSessionKey } from "./lsp-session-key.js";
import { getActiveCatalog, getDescriptorsForLanguage, TYPESCRIPT_DESCRIPTOR_ID, TlsSemanticOnlyConflictError, applyTlsSemanticOnlyPolicy, isKnownTlsLaunch } from "../language-intelligence/language-server-catalog.js";
import { findProjectRootWithin, resolveAllLanguageServers } from "../language-intelligence/language-intelligence-runtime.js";
import { AmbiguousServerError, type LspSessionOptions } from "./lsp-types.js";
import {
  ALL_SERVER_CONFIGS,
  detectLanguageFromExtension,
  detectProjectLanguages,
  dummyFileForLanguage,
  resolvedServerCache,
  resolvedServerListCache,
  withBudget,
  type LSPDiagnostic,
  type LSPHoverResult,
  type LSPRange,
  type LSPWorkspaceSymbol,
  type ServerConfig,
} from "./lsp-types.js";

// ── LSP Manager ────────────────────────────────────────────────────

/**
 * Overall bounds for manager shutdown. Each connection escalation is itself
 * bounded at ~4s (see lsp-connection.ts), and connections/managers close
 * concurrently, so a 5s cap always covers one full escalation with headroom
 * while keeping the total worst case on the order of 5s for `pi -p` exit.
 */
export const LSP_MANAGER_SHUTDOWN_CAP_MS = 5_000;
export const LSP_SHUTDOWN_ALL_CAP_MS = 5_000;

/** Unref'd overall-cap timer: bounds shutdown without ever pinning the loop. */
function shutdownCap(ms: number): { promise: Promise<void>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    const t = timer as unknown as { unref?: unknown };
    if (typeof t.unref === "function") (t as { unref: () => void }).unref();
  });
  return { promise, cancel: () => clearTimeout(timer) };
}

async function shutdownConnectionWithCap(conn: LSPConnection): Promise<void> {
  const cap = shutdownCap(LSP_MANAGER_SHUTDOWN_CAP_MS);
  try { await Promise.race([conn.shutdown(), cap.promise]); } catch { /* best effort */ }
  finally { cap.cancel(); }
}

export class LSPManager {
  private connections = new Map<string, LSPConnection>();
  private readonly pendingConnections = new Set<LSPConnection>();
  private rootUri: string;
  private availableConfigs: ServerConfig[];
  private _startupPromise: Promise<void> | null = null;
  private isShutdown = false;

  /** Exposes merged configs for behavioral regression tests. */
  getAvailableConfigs(): ServerConfig[] { return this.availableConfigs; }

  constructor(root: string) {
    this.rootUri = root;
    const info = detectProjectLanguages(root);
    const availableSet = new Set(info.availableServers);
    // Build from resolver cache so project-local/override executables are honored.
    // Multi-role: the list cache holds EVERY eligible descriptor per language
    // (semantic + linter siblings); single-entry cache is first-entry fallback.
    const resolverConfigs: ServerConfig[] = [];
    for (const lang of info.detectedLanguages) {
      const listed = resolvedServerListCache.get(`${root}:${lang}`);
      const entries = listed && listed.length > 0
        ? listed
        : (() => { const one = resolvedServerCache.get(`${root}:${lang}`); return one ? [one] : []; })();
      for (const cached of entries) {
        resolverConfigs.push({
          command: cached.executable,
          args: cached.args,
          languageIds: [lang],
          descriptorId: cached.descriptorId,
          ...(cached.role !== undefined ? { role: cached.role } : {}),
        });
      }
    }
    if (resolverConfigs.length > 0) {
      // GROUP by resolved (executable, args) identity and MERGE languageIds before coverage filtering.
      const byKey = new Map<string, ServerConfig>();
      for (const cfg of resolverConfigs) {
        const key = `${cfg.command}\0${JSON.stringify(cfg.args)}\0${cfg.role ?? ""}`;
        const existing = byKey.get(key);
        if (existing) {
          for (const lid of cfg.languageIds) if (!existing.languageIds.includes(lid)) existing.languageIds.push(lid);
        } else {
          byKey.set(key, {
            command: cfg.command,
            args: [...cfg.args],
            languageIds: [...cfg.languageIds],
            ...(cfg.descriptorId ? { descriptorId: cfg.descriptorId } : {}),
            ...(cfg.role ? { role: cfg.role } : {}),
          });
        }
      }
      const deduped = [...byKey.values()];
      // Dedupe legacy by LANGUAGE ID coverage, not command string — a resolver config resolving to
      // /repo/node_modules/.bin/pyright covers "python" so any legacy config for python must be excluded
      // even though its bare command "pyright" != full path.
      const coveredLanguages = new Set(deduped.flatMap((c) => c.languageIds));
      const legacy = ALL_SERVER_CONFIGS.filter(
        (cfg) => availableSet.has(cfg.command) && !cfg.languageIds.some((lang) => coveredLanguages.has(lang)),
      );
      this.availableConfigs = [...deduped, ...legacy];
    } else {
      this.availableConfigs = ALL_SERVER_CONFIGS.filter((cfg) => availableSet.has(cfg.command));
    }
  }

  /** Eagerly start all available LSP servers in parallel. */
  async startAll(): Promise<void> {
    if (this.isShutdown) return;
    if (this._startupPromise) return this._startupPromise;
    this._startupPromise = this._doStartAll().finally(() => { this._startupPromise = null; });
    return this._startupPromise;
  }

  /**
   * Effective initializationOptions for one start attempt. The known TLS
   * launch profile runs semantic-only (`tsserver.useSyntaxServer: "never"`);
   * every other descriptor passes its configured options through untouched.
   * An explicitly conflicting configured value throws
   * TlsSemanticOnlyConflictError — never silently overridden. The profile is
   * identified by the executable launch (basename, shim, node cli.mjs) —
   * never by a bare descriptor claim alone — so a command override that
   * merely defaults to the typescript descriptor (e.g. vtsls) cannot receive
   * the TLS-only option; an explicit non-TLS descriptor claim never matches.
   */
  private effectiveInitOptions(
    claimedDescriptorId: string | undefined,
    command: string,
    args: string[],
    configured: Record<string, unknown> | undefined,
  ): Record<string, unknown> | undefined {
    if (claimedDescriptorId !== undefined && claimedDescriptorId !== TYPESCRIPT_DESCRIPTOR_ID) return configured;
    if (!isKnownTlsLaunch(command, args)) return configured;
    const tlsDefaults = getActiveCatalog().find((d) => d.id === TYPESCRIPT_DESCRIPTOR_ID)?.initializationOptions as Record<string, unknown> | undefined;
    return applyTlsSemanticOnlyPolicy(configured ?? tlsDefaults);
  }

  private async _doStartAll(): Promise<void> {
    // Pick one server config per language, then start each selected command
    // once and share that connection across every language it supports.
    const configForLanguage = new Map<string, ServerConfig>();
    for (const cfg of this.availableConfigs) {
      for (const langId of cfg.languageIds) {
        if (!configForLanguage.has(langId)) {
          configForLanguage.set(langId, cfg);
        }
      }
    }

    const selectedConfigs = [...new Set(configForLanguage.values())];
    await Promise.all(selectedConfigs.map(async config => {
      const language = config.languageIds.find(id => configForLanguage.get(id) === config);
      if (!language) return;
      try {
        const conn = await this.startSession(language, config);
        if (!conn || this.isShutdown) return;
        for (const id of config.languageIds) {
          if (configForLanguage.get(id) === config) this.connections.set(id, conn);
        }
      } catch { /* One unavailable server must not block other languages. */ }
    }));
  }

  /** Forget every language alias before asynchronous shutdown begins. */
  forgetConnection(conn: LSPConnection): void {
    for (const [alias, value] of this.connections) if (value === conn) this.connections.delete(alias);
  }

  get busy(): boolean {
    return this.pendingConnections.size > 0 || this._startupPromise !== null ||
      [...this.connections.values()].some(conn => conn.hasPendingRequests?.());
  }

  get detectedLanguages(): string[] {
    return detectProjectLanguages(this.rootUri).detectedLanguages;
  }

  get availableServers(): string[] {
    return this.availableConfigs.map((c) => c.command);
  }

  get connectedLanguageCount(): number {
    return this.connections.size;
  }

  async getServer(languageId: string, opts?: { purpose?: "warmup" | "request" } & LspSessionOptions & { knownFilePath?: string }): Promise<LSPConnection | null> {
    if (this.isShutdown) return null;
    // Await eager startup if still in progress
    if (this._startupPromise) await this._startupPromise;
    if (this.isShutdown) return null;
    const session = opts as (LspSessionOptions & { knownFilePath?: string }) | undefined;
    let candidates = this.availableConfigs.filter((c) => c.languageIds.includes(languageId));
    if (candidates.length === 0 && session?.allowInstall === false && session.knownFilePath && resolve(session.knownFilePath) === session.knownFilePath && detectLanguageFromExtension(session.knownFilePath) === languageId) {
      const root = canonicalProjectRoot(this.rootUri);
      const fileDir = canonicalProjectRoot(dirname(session.knownFilePath));
      const rel = relative(root, fileDir);
      if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
        candidates = resolveAllLanguageServers(session.knownFilePath, root)
          .filter((entry) => entry.root === root)
          .map((entry) => {
            const knownTlsDescriptor = isKnownTlsLaunch(entry.executable, entry.args)
              ? getDescriptorsForLanguage(languageId).find((descriptor) => descriptor.id === TYPESCRIPT_DESCRIPTOR_ID)
              : undefined;
            const descriptor = getDescriptorsForLanguage(languageId).find((candidate) => candidate.id === entry.descriptorId) ?? knownTlsDescriptor;
            return { command: entry.executable, args: entry.args, languageIds: descriptor?.languageIds ?? [languageId], descriptorId: entry.descriptorId, ...(entry.role !== undefined ? { role: entry.role } : {}) };
          });
      }
    }
    // Multi same-language servers require explicit selection.
    const distinct = new Map(candidates.map((c) => [`${c.descriptorId ?? c.command}::${c.command}::${JSON.stringify(c.args)}`, c]));
    if (distinct.size > 1 && !session?.descriptorId && !session?.serverId && !session?.role) {
      throw new AmbiguousServerError(languageId, [...distinct.keys()]);
    }
    let selected = candidates;
    if (session?.descriptorId) selected = selected.filter((c) => (c.descriptorId ?? c.command) === session.descriptorId);
    else if (session?.serverId) selected = selected.filter((c) => c.command === session.serverId || (c.descriptorId ?? "") === session.serverId);
    if (session?.role) selected = selected.filter((c) => (c.role ?? "primary") === session.role);
    if (selected.length === 0) return null;
    // Ambiguity whenever multiple eligible descriptors remain — including within
    // one role. Never silently fall back to first match; caller must disambiguate.
    const distinctSelected = new Map(selected.map((c) => [`${c.descriptorId ?? c.command}::${c.command}::${JSON.stringify(c.args)}`, c]));
    if (distinctSelected.size > 1) {
      throw new AmbiguousServerError(languageId, [...distinctSelected.keys()]);
    }
    const target = selected;

    // Session-keyed reuse: same canonical root + descriptor + fingerprint reuses conn.
    for (const config of target) {
      const fp = this.fingerprintFor(languageId, config, session);
      const key = buildSessionKey(this.rootUri, fp);
      const existing = sessionStore.get(key);
      if (existing && !(existing.conn as any).closed) {
        this.connections.set(this.sessionLangKey(languageId, session), existing.conn);
        existing.lastUsed = Date.now();
        return existing.conn;
      }
    }
    // Legacy keyless connections predate fingerprinted session identity and
    // cannot satisfy requests that specify session identity or configuration.
    const cachedKey = this.sessionLangKey(languageId, session);
    const cached = this.connections.get(cachedKey);
    const hasSessionOverrides = session && [session.descriptorId, session.serverId, session.role, session.settings,
      session.initializationOptions, session.workspaceFolders, session.envOverlay].some((value) => value !== undefined);
    if (session?.allowInstall !== false && !hasSessionOverrides && cached && !(cached as any).sessionKey && !(cached as any).closed) return cached;
    if (cached && (session?.allowInstall === false || (cached as any).closed)) {
      this.connections.delete(cachedKey);
    }

    // Fallback: try starting on-demand for this language
    for (const config of target) {
      try {
        const conn = await this.startSession(languageId, config, session);
        if (conn) return conn;
      } catch (e) { if (e instanceof AmbiguousServerError || e instanceof TlsSemanticOnlyConflictError) throw e; /* try next server config */ }
    }
    // Managed auto-install orchestration (purpose-aware, never for warmup).
    // Strict path passes allowInstall:false to forbid install WITHOUT broadening legacy behavior.
    if (session?.allowInstall === false) return null;
    try {
      const purpose = session?.purpose ?? "warmup";
      const dummy = dummyFileForLanguage(languageId, this.rootUri);
      const { ensureLanguageServerAvailable } = await import("../language-intelligence/language-intelligence-runtime.js");
      let res: Awaited<ReturnType<typeof ensureLanguageServerAvailable>> | null = null;
      try {
        res = await withBudget(ensureLanguageServerAvailable(dummy, this.rootUri, { purpose }), 10000);
      } catch { res = null; }
      if (this.isShutdown) return null;
      if (res && res.status === "available" && (res as unknown as { tier: string }).tier === "managed") {
        // Check if already in availableConfigs; if not, add and start
        const already = this.availableConfigs.some((c) => c.command === res.executable && JSON.stringify(c.args) === JSON.stringify(res.args));
        if (!already) {
          const newCfg: ServerConfig = {
            command: res.executable,
            args: res.args,
            languageIds: [languageId],
            descriptorId: res.descriptorId,
            ...(res.role !== undefined ? { role: res.role } : {}),
          };
          this.availableConfigs.push(newCfg);
          resolvedServerCache.set(`${this.rootUri}:${languageId}`, {
            descriptorId: res.descriptorId,
            executable: res.executable,
            args: res.args,
            ...(res.role !== undefined ? { role: res.role } : {}),
          });
        }
        return await this.startSession(languageId, {
          command: res.executable, args: res.args, languageIds: [languageId],
          descriptorId: res.descriptorId, ...(res.role !== undefined ? { role: res.role } : {}),
        }, session);
      }
    } catch (e) { if (e instanceof TlsSemanticOnlyConflictError) throw e; /* ensure is best-effort */ }
    return null;
  }

  private sessionLangKey(languageId: string, session?: LspSessionOptions): string {
    if (!session?.descriptorId && !session?.serverId && !session?.role) return languageId;
    return `${languageId}::${session.descriptorId ?? session.serverId ?? session.role}`;
  }

  /** Fingerprint inputs: descriptor + resolved exe/args + initOptions/settings/folders + validated env. */
  private fingerprintFor(languageId: string, config: ServerConfig, session?: LspSessionOptions) {
    const desc = getDescriptorsForLanguage(languageId).find((d) => d.id === (config.descriptorId ?? session?.descriptorId))
      ?? getDescriptorsForLanguage(languageId)[0];
    // Effective initialization options include the TLS semantic-only policy
    // for the known TLS launch profile (merged over unrelated configured
    // fields; explicit conflicts throw). The effective value feeds both the
    // initialize frame and the fingerprint below, so the policy is part of
    // session identity. Other descriptors pass through untouched.
    const rawInitializationOptions = session?.initializationOptions ?? config.initializationOptions ?? desc?.initializationOptions ?? undefined;
    const initializationOptions = this.effectiveInitOptions(config.descriptorId ?? session?.descriptorId, config.command, config.args, rawInitializationOptions as Record<string, unknown> | undefined);
    const settings = session?.settings ?? config.settings ?? desc?.settings ?? undefined;
    const workspaceFolders = session?.workspaceFolders ?? config.workspaceFolders ?? [canonicalProjectRoot(this.rootUri)];
    const envOverlay = validateEnvOverlay(session?.envOverlay ?? config.envOverlay);
    const requiredEnvValues = readRequiredEnv(desc?.commandCandidates.flatMap((c) => c.requiredEnv ?? []) ?? []);
    return {
      descriptorId: config.descriptorId ?? session?.descriptorId ?? desc?.id ?? config.command,
      executable: config.command, args: config.args,
      initializationOptions, settings, workspaceFolders, envOverlay, requiredEnvValues,
    };
  }

  /** Start session: inject initOptions/folders into initialize, send didChangeConfiguration, replace stale fingerprint. */
  private async startSession(languageId: string, config: ServerConfig, session?: LspSessionOptions): Promise<LSPConnection | null> {
    if (this.isShutdown) return null;
    const fp = this.fingerprintFor(languageId, config, session);
    const key = buildSessionKey(this.rootUri, fp);
    const existing = sessionStore.get(key);
    if (existing && !(existing.conn as any).closed) {
      existing.lastUsed = Date.now();
      return existing.conn;
    }
    const pending = pendingSessionStarts.get(key);
    if (pending && !pending.manager.isShutdown) {
      const conn = await pending.promise;
      return this.isShutdown ? null : conn;
    }
    if (pendingSessionStarts.get(key) === pending) pendingSessionStarts.delete(key);
    const starting = this.doStartSession(languageId, config, session, fp, key);
    const pendingStart = { manager: this, promise: starting };
    pendingSessionStarts.set(key, pendingStart);
    try {
      return await starting;
    } finally {
      if (pendingSessionStarts.get(key) === pendingStart) pendingSessionStarts.delete(key);
    }
  }

  private async doStartSession(languageId: string, config: ServerConfig, session: LspSessionOptions | undefined, fp: ReturnType<LSPManager["fingerprintFor"]>, key: string): Promise<LSPConnection | null> {
    const canonical = canonicalProjectRoot(this.rootUri);
    // Fingerprint replace only when no acquireSession waiter may still need a
    // just-published session to register its lease.
    const acquisitionKey = `${canonical}::${fp.descriptorId}`;
    if (!pendingSessionAcquisitions.has(acquisitionKey)) {
      for (const [k, e] of [...sessionStore]) {
        if (e.root === canonical && e.descriptorId === fp.descriptorId && k !== key && e.leases === 0) {
          invalidateSession(k, e.conn);
        }
      }
    }
    const conn = new LSPConnection();
    this.pendingConnections.add(conn);
    conn.languageIds = config.languageIds;
    conn.descriptorId = fp.descriptorId;
    conn.name = basename(config.command);
    conn.projectRoot = canonical;
    const initOptions = fp.initializationOptions as Record<string, unknown> | undefined;
    const folders = fp.workspaceFolders as string[];
    // Session fingerprint settings reach server workspace/configuration responses
    // via the connection (server → client path), not a client-request patch.
    conn.sessionSettings = fp.settings;
    // Validated env overlay reaches the server process; values are never logged.
    // Initialize overrides travel as explicit start options: initialize is sent
    // through the connection's private requestNow path, which a public-request
    // wrapper can never intercept.
    try {
      await conn.start(config.command, config.args, this.rootUri, {
        env: fp.envOverlay,
        sharingKey: key,
        ...(initOptions !== undefined ? { initializationOptions: initOptions } : {}),
        workspaceFolders: folders,
      });
    } catch (error) {
      this.pendingConnections.delete(conn);
      await shutdownConnectionWithCap(conn);
      throw error;
    }
    if (this.isShutdown) {
      this.pendingConnections.delete(conn);
      return null;
    }
    (conn as any).sessionInitOptions = initOptions;
    (conn as any).sessionSettings = fp.settings;
    (conn as any).sessionKey = key;
    if (fp.settings !== undefined) {
      try { await conn.notify("workspace/didChangeConfiguration", { settings: fp.settings }); } catch {}
    }
    if (this.isShutdown) {
      this.pendingConnections.delete(conn);
      return null;
    }
    sessionStore.set(key, { conn, fingerprint: computeConfigFingerprint(fp), descriptorId: fp.descriptorId, root: canonical, leases: 0, lastUsed: Date.now(), owner: this });
    scheduleIdleSweep();
    this.connections.set(this.sessionLangKey(languageId, session), conn);
    this.pendingConnections.delete(conn);
    return conn;
  }

  /** Route to the right server for a file and open it */
  async openFile(filePath: string, _root?: string, opts?: { purpose?: "warmup" | "request" }): Promise<void>;
  async openFile(filePath: string, _root?: string, purpose?: "warmup" | "request"): Promise<void>;
  async openFile(filePath: string, _root?: string, optsOrPurpose?: { purpose?: "warmup" | "request" } | "warmup" | "request"): Promise<void> {
    const purpose = typeof optsOrPurpose === "string" ? optsOrPurpose : (optsOrPurpose?.purpose ?? "warmup");
    const langId = detectLanguageFromExtension(filePath);
    if (!langId) return;
    const server = await this.getServer(langId, { purpose });
    if (!server) return;
    await server.openFile(filePath);
  }

  /** Route updateFile to the right server */
  async updateFile(filePath: string, text: string): Promise<void> {
    const langId = detectLanguageFromExtension(filePath);
    if (!langId) return;
    const server = await this.getServer(langId);
    if (!server) return;
    await server.didChange(filePath, text);
  }

  async rename(languageId: string, filePath: string, line0: number, character0: number, newName: string): Promise<LspWorkspaceEdit | null> {
    const server = await this.getServer(languageId, { purpose: "request" });
    if (!server) return null;
    return server.rename(filePath, line0, character0, newName);
  }

  async prepareRename(languageId: string, filePath: string, line0: number, character0: number): Promise<{ range: LSPRange; placeholder?: string } | null> {
    const server = await this.getServer(languageId, { purpose: "request" });
    if (!server) return null;
    return server.prepareRename(filePath, line0, character0);
  }

  async formatting(filePath: string, tabSize?: number, insertSpaces?: boolean): Promise<LspWorkspaceEdit | null> {
    const langId = detectLanguageFromExtension(filePath);
    if (!langId) return null;
    const server = await this.getServer(langId, { purpose: "request" });
    if (!server) return null;
    return server.formatting(filePath, tabSize, insertSpaces);
  }

  async codeActions(
    filePath: string,
    range: LSPRange,
    context: { diagnostics?: unknown[]; only?: string[] },
  ): Promise<Array<{ title: string; kind?: string; edit?: LspWorkspaceEdit; isPreferred?: boolean }>> {
    const langId = detectLanguageFromExtension(filePath);
    if (!langId) return [];
    const server = await this.getServer(langId, { purpose: "request" });
    if (!server) return [];
    return server.codeActions(filePath, range, context);
  }

  /** Route closeFile to the right server */
  async closeFile(filePath: string): Promise<void> {
    const langId = detectLanguageFromExtension(filePath);
    if (!langId) return;
    const server = await this.getServer(langId);
    if (!server) return;
    await server.didClose(filePath);
  }

  /** Route didSave to the right server */
  async didSave(filePath: string): Promise<void> {
    const langId = detectLanguageFromExtension(filePath);
    if (!langId) return;
    const server = await this.getServer(langId);
    if (!server) return;
    await server.didSave(filePath);
  }

  /** Route diagnostics lookup to the right server */
  async getDiagnosticsFor(filePath: string): Promise<LSPDiagnostic[]> {
    const langId = detectLanguageFromExtension(filePath);
    if (!langId) return [];
    const server = await this.getServer(langId);
    if (!server) return [];
    return server.getDiagnostics(filePath);
  }

  async hasDiagnosticsFor(filePath: string): Promise<boolean> {
    const langId = detectLanguageFromExtension(filePath);
    if (!langId) return false;
    const server = await this.getServer(langId);
    if (!server) return false;
    return server.hasDiagnostics(filePath);
  }

  /** Query workspace/symbol across all servers */
  async workspaceSymbol(query: string): Promise<LSPWorkspaceSymbol[]> {
    await this.startAll();
    const allSymbols: LSPWorkspaceSymbol[] = [];
    // Reserve the whole fan-out up front. A slow first server must not let
    // idle cleanup close the remaining servers before their turn.
    const targets = [...new Set(this.connections.values())].map(conn => {
      const key = (conn as LSPConnection & { sessionKey?: string }).sessionKey;
      return { conn, key, lease: key ? acquireLease(key, conn) : null };
    });
    try {
      for (const { conn, key, lease } of targets) {
        if (key && !lease) continue;
        try { allSymbols.push(...await conn.workspaceSymbol(query)); }
        catch { /* Individual server failure is non-fatal. */ }
      }
    } finally {
      for (const { conn, key, lease } of targets) if (key && lease) releaseLease(key, conn);
    }
    return allSymbols;
  }

  /** Query hover at a position */
  async hover(filePath: string, line: number, character: number): Promise<LSPHoverResult | null> {
    const langId = detectLanguageFromExtension(filePath);
    if (!langId) return null;
    const server = await this.getServer(langId);
    if (!server) return null;
    await server.openFile(filePath);
    return server.hover(filePath, line, character);
  }

  /** Get all open files across all connections */
  getAllOpenFiles(): string[] {
    const files: string[] = [];
    for (const conn of new Set(this.connections.values())) {
      files.push(...conn.getOpenFilePaths());
    }
    return files;
  }

  private shutdownPromise?: Promise<void>;

  shutdown(): Promise<void> {
    return this.shutdownPromise ??= this.closeOwnedConnections();
  }

  private async closeOwnedConnections(): Promise<void> {
    this.isShutdown = true;
    const ownedSessions = [...sessionStore.entries()].filter(([, entry]) => entry.owner === this);
    const borrowedConnections = new Set(
      [...sessionStore.values()]
        .filter((entry) => entry.owner !== undefined && entry.owner !== this)
        .map((entry) => entry.conn),
    );
    const legacyConnections = [...this.connections.values()].filter((conn) =>
      !(conn as any).sessionKey && !borrowedConnections.has(conn),
    );
    const conns = [...new Set([
      ...legacyConnections,
      ...ownedSessions.map(([, entry]) => entry.conn),
      ...this.pendingConnections,
    ])];
    for (const [key, entry] of sessionStore) {
      if (entry.owner === this || (!entry.owner && conns.includes(entry.conn))) sessionStore.delete(key);
    }
    for (const [key, pending] of pendingSessionStarts) {
      if (pending.manager === this && pendingSessionStarts.get(key) === pending) pendingSessionStarts.delete(key);
    }
    this.connections.clear();
    this.pendingConnections.clear();
    if (conns.length === 0) return;
    // Connections shut down concurrently: one stuck server must not delay the
    // others. The overall cap bounds the total wait even when every
    // connection hangs (each connection is itself bounded at ~4s; see
    // lsp-connection.ts, so 5s here always covers a full escalation).
    const cap = shutdownCap(LSP_MANAGER_SHUTDOWN_CAP_MS);
    try {
      await Promise.race([
        Promise.allSettled(conns.map((conn) => {
          try { return conn.shutdown(); } catch { return Promise.resolve(); }
        })),
        cap.promise,
      ]);
    } finally {
      cap.cancel();
    }
  }
}
// ── Session store: leases, nested roots, precise invalidation ────────────

export interface SessionEntry {
  conn: LSPConnection;
  fingerprint: string;
  descriptorId: string;
  root: string;
  leases: number;
  lastUsed: number;
  owner?: LSPManager;
}

export const sessionStore = new Map<string, SessionEntry>();
const pendingSessionStarts = new Map<string, { manager: LSPManager; promise: Promise<LSPConnection | null> }>();
const pendingSessionAcquisitions = new Map<string, number>();

/** Validate env overlay: declared string keys/values only (catalog has NO descriptor.environment). */
export function validateEnvOverlay(input?: Record<string, string>): Record<string, string> {
  if (!input) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input)) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === "string") out[k] = v;
  }
  return out;
}

export function readRequiredEnv(keys: string[]): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const k of keys) out[k] = process.env[k];
  return out;
}

/** Acquire lease (inc use-count). */
export function acquireLease(key: string, expectedConn?: object): SessionEntry | null {
  const e = sessionStore.get(key);
  if (!e || (expectedConn && e.conn !== expectedConn)) return null;
  e.leases += 1;
  e.lastUsed = Date.now();
  return e;
}

/** Release lease (dec use-count). Runs a deferred explicit manager eviction once leases drain. */
export function releaseLease(key: string, expectedConn?: object): void {
  const e = sessionStore.get(key);
  if (!e || (expectedConn && e.conn !== expectedConn)) return;
  e.leases = Math.max(0, e.leases - 1);
  e.lastUsed = Date.now();
  maybeRunPendingManagerEviction(e.root);
}

/** Acquire request-scoped lease: getServer + inc. Caller must releaseLease in finally. */
export async function acquireSession(root: string, languageId: string, opts?: LspSessionOptions): Promise<{ conn: LSPConnection; key: string } | null> {
  const canonical = canonicalProjectRoot(root);
  const acquisitionKey = opts?.descriptorId ? `${canonical}::${opts.descriptorId}` : undefined;
  if (acquisitionKey) pendingSessionAcquisitions.set(acquisitionKey, (pendingSessionAcquisitions.get(acquisitionKey) ?? 0) + 1);
  try {
    const mgr = cachedManager(root);
    const conn = await mgr.getServer(languageId, opts as any);
    if (!conn) return null;
    const key = (conn as any).sessionKey as string | undefined;
    if (!key) {
      // Strict callers require a real session-store lease. A keyless connection
      // is a legacy eager session and is intentionally not a valid strict route.
      if (opts?.allowInstall === false) return null;
      return { conn, key: `${canonical}::${languageId}::legacy` };
    }
    if (!acquireLease(key, conn)) return null;
    return { conn, key };
  } finally {
    if (acquisitionKey) {
      const remaining = (pendingSessionAcquisitions.get(acquisitionKey) ?? 1) - 1;
      if (remaining > 0) pendingSessionAcquisitions.set(acquisitionKey, remaining);
      else {
        pendingSessionAcquisitions.delete(acquisitionKey);
        const current = [...sessionStore.values()].find((entry) => entry.root === canonical && entry.descriptorId === opts?.descriptorId);
        if (current) invalidateStaleFingerprints(canonical, current.descriptorId, current.fingerprint);
      }
    }
  }
}

export interface BoundSessionRegistration {
  readonly descriptorId: string;
  readonly name: string;
  readonly projectRoot: string;
  readonly languageIds: readonly string[];
  readonly positionEncoding: "utf-8" | "utf-16" | "utf-32";
}

export interface BoundSessionLease {
  readonly conn: LSPConnection;
  readonly key: string;
  readonly registration: BoundSessionRegistration;
  isCurrent(): boolean;
  release(): void;
}

/** Acquire a strict lease bound to the exact registered connection identity. */
export async function acquireBoundSession(root: string, languageId: string, opts?: LspSessionOptions): Promise<BoundSessionLease | null> {
  const canonicalRoot = canonicalProjectRoot(root);
  const conn = await cachedManager(root).getServer(languageId, { ...opts, allowInstall: false, purpose: "request" });
  if (!conn) return null;
  const key = (conn as LSPConnection & { sessionKey?: unknown }).sessionKey;
  if (typeof key !== "string" || key.length === 0) return null;
  const entry = sessionStore.get(key);
  if (!entry || entry.conn !== conn) return null;
  const descriptorId = conn.descriptorId;
  const name = conn.name;
  const projectRoot = conn.projectRoot;
  const languageIds = conn.languageIds;
  const positionEncoding = conn.getNegotiatedEncoding();
  if (typeof descriptorId !== "string" || descriptorId.length === 0 || typeof name !== "string" || name.length === 0 ||
      projectRoot !== canonicalRoot || entry.root !== canonicalRoot || entry.descriptorId !== descriptorId ||
      typeof entry.fingerprint !== "string" || entry.fingerprint.length === 0 || !Array.isArray(languageIds) ||
      !languageIds.includes(languageId) || !["utf-8", "utf-16", "utf-32"].includes(positionEncoding)) return null;
  const languages = Object.freeze([...languageIds]);
  const registration: BoundSessionRegistration = Object.freeze({ descriptorId, name, projectRoot, languageIds: languages, positionEncoding });
  const fingerprint = entry.fingerprint;
  entry.leases += 1;
  entry.lastUsed = Date.now();
  let released = false;
  const lease: BoundSessionLease = {
    conn,
    key,
    registration,
    isCurrent: () => !released && sessionStore.get(key) === entry && entry.conn === conn &&
      entry.descriptorId === descriptorId && entry.root === projectRoot && entry.fingerprint === fingerprint &&
      conn.descriptorId === descriptorId && conn.name === name && conn.projectRoot === projectRoot &&
      conn.languageIds.length === languages.length && conn.languageIds.every((value, index) => value === languages[index]) &&
      conn.getNegotiatedEncoding() === positionEncoding,
    release: () => {
      if (released) return;
      released = true;
      entry.leases = Math.max(0, entry.leases - 1);
      entry.lastUsed = Date.now();
      if (sessionStore.get(key) === entry) maybeRunPendingManagerEviction(entry.root);
    },
  };
  return Object.freeze(lease);
}

// One unref'd timer for the process, independent of language and workspace.
let idleTimer: ReturnType<typeof setInterval> | undefined;
function stopIdleSweep(): void {
  clearInterval(idleTimer);
  idleTimer = undefined;
}

function scheduleIdleSweep(): void {
  if (idleTimer) return;
  const configured = Number(process.env.PI_LSP_IDLE_MS);
  const idleMs = Number.isSafeInteger(configured) && configured > 0 ? configured : 60_000;
  idleTimer = setInterval(() => {
    reapZeroLeaseSessions(idleMs);
    if (!sessionStore.size) stopIdleSweep();
  }, Math.min(5000, idleMs));
  idleTimer.unref();
}

/** Reaper closes zero-lease sessions only; leased survivors stay alive. */
export function reapZeroLeaseSessions(maxIdleMs = 60_000, now = Date.now()): string[] {
  const reaped: string[] = [];
  for (const [k, e] of [...sessionStore]) {
    if (e.leases === 0 && !e.conn.hasPendingRequests?.() && !pendingSessionAcquisitions.has(`${e.root}::${e.descriptorId}`) && now - e.lastUsed >= maxIdleMs) {
      invalidateSession(k, e.conn);
      reaped.push(k);
    }
  }
  return reaped;
}

export function _clearSessionStore(): void { stopIdleSweep(); sessionStore.clear(); }

/** Precise invalidation: exact session key, or stale fingerprints for root+descriptor. */
export function invalidateSession(key: string, expectedConn?: LSPConnection): void {
  const e = sessionStore.get(key);
  if (!e || (expectedConn && e.conn !== expectedConn)) return;
  sessionStore.delete(key);
  e.owner?.forgetConnection(e.conn);
  for (const mgr of managerCache.values()) if (mgr !== e.owner) mgr.forgetConnection(e.conn);
  void shutdownConnectionWithCap(e.conn);
}

export function invalidateStaleFingerprints(root: string, descriptorId: string, keepFingerprint: string): void {
  const canonical = canonicalProjectRoot(root);
  for (const [k, e] of [...sessionStore]) {
    if (e.root === canonical && e.descriptorId === descriptorId && e.fingerprint !== keepFingerprint && e.leases === 0) {
      invalidateSession(k, e.conn);
    }
  }
}

/** Only language-specific markers inside the requested workspace may claim a file. */
export function resolveSessionRoot(filePath: string, cwd: string): string {
  const boundary = canonicalProjectRoot(cwd);
  return findProjectRootWithin(canonicalProjectRoot(resolve(cwd, filePath)), boundary) ?? boundary;
}

/** Manager for the nested root owning filePath. */
export function cachedManagerForFile(filePath: string, cwd: string): LSPManager {
  return cachedManager(resolveSessionRoot(filePath, cwd));
}
// ── Manager cache with bounded size ──────────────────────────────────

const MAX_MANAGER_CACHE_SIZE = 5;

/** Tracks insertion order for LRU eviction */
const managerAccessOrder: string[] = [];

/** Canonical prepare-document on a specific connection */
export async function prepareDocument(
  conn: LSPConnection,
  filePath: string,
  text?: string,
  opts?: { signal?: AbortSignal; deadlineMs?: number },
): Promise<PreparedDocumentReceipt> {
  return conn.prepareDocument(filePath, text, opts);
}

export async function shutdownAllManagers(): Promise<void> {
  stopIdleSweep();
  pendingManagerEvictions.clear();
  const managers = [...managerCache.values()];
  managerCache.clear();
  managerAccessOrder.length = 0;
  if (managers.length === 0) return;
  // Managers shut down concurrently under one overall cap. Cache state is
  // cleared up front so a capped (still-closing) manager is never reused.
  const cap = shutdownCap(LSP_SHUTDOWN_ALL_CAP_MS);
  try {
    await Promise.race([
      Promise.allSettled(managers.map((mgr) => {
        try { return mgr.shutdown(); } catch { return Promise.resolve(); }
      })),
      cap.promise,
    ]);
  } finally {
    cap.cancel();
  }
}

export const managerCache = new Map<string, LSPManager>();
/** Active lease count for a manager root (sum of session leases). */
export function managerLeaseCount(root: string): number {
  const canonical = canonicalProjectRoot(root);
  let n = 0;
  for (const e of sessionStore.values()) if (e.root === canonical) n += e.leases;
  return n;
}
export function cachedManager(root: string): LSPManager {
  root = canonicalProjectRoot(root);
  let mgr = managerCache.get(root);
  if (!mgr) {
    // Lease/idle-aware eviction: evict oldest ZERO-lease manager; leased managers
    // are never evicted. When every cached manager holds a lease, refuse eviction
    // and grow past the bound rather than killing a leased manager.
    if (managerCache.size >= MAX_MANAGER_CACHE_SIZE) {
      const victim = managerAccessOrder.find((r) => !managerCache.get(r)?.busy && managerLeaseCount(r) === 0);
      if (victim) {
        const oldMgr = managerCache.get(victim);
        if (oldMgr) { oldMgr.shutdown().catch(() => {}); }
        if (managerCache.get(victim) === oldMgr) {
          managerCache.delete(victim);
          const vi = managerAccessOrder.indexOf(victim);
          if (vi !== -1) managerAccessOrder.splice(vi, 1);
        }
      }
    }
    mgr = new LSPManager(root);
    managerCache.set(root, mgr);
    managerAccessOrder.push(root);
  } else {
    // Move to end of access order (most-recently-used)
    const idx = managerAccessOrder.indexOf(root);
    if (idx !== -1) managerAccessOrder.splice(idx, 1);
    managerAccessOrder.push(root);
  }
  return mgr;
}
export function invalidateResolvedServerCacheForRoot(root: string): void {
  const prefix = `${canonicalProjectRoot(root)}:`;
  for (const key of [...resolvedServerCache.keys()]) {
    if (key.startsWith(prefix)) resolvedServerCache.delete(key);
  }
  for (const key of [...resolvedServerListCache.keys()]) {
    if (key.startsWith(prefix)) resolvedServerListCache.delete(key);
  }
}

/** Canonical roots with a deferred explicit eviction: honored once leases drain to zero. */
const pendingManagerEvictions = new Map<string, string>();

/** True when an explicit eviction for root was refused (leased) and is still deferred. */
export function isManagerEvictionPending(root: string): boolean {
  return pendingManagerEvictions.has(canonicalProjectRoot(root));
}

/** Run a deferred explicit eviction once its leases drain to zero (fire-and-forget). */
function maybeRunPendingManagerEviction(rootCanonical: string): void {
  if (!pendingManagerEvictions.has(rootCanonical)) return;
  let remaining = 0;
  for (const e of sessionStore.values()) if (e.root === rootCanonical) remaining += e.leases;
  if (remaining > 0) return;
  const victim = pendingManagerEvictions.get(rootCanonical);
  if (victim === undefined) { pendingManagerEvictions.delete(rootCanonical); return; }
  void (async () => {
    const mgr = managerCache.get(victim);
    try { await mgr?.shutdown(); } catch { /* best effort */ }
    if (managerCache.get(victim) === mgr) {
      managerCache.delete(victim);
      const idx = managerAccessOrder.indexOf(victim);
      if (idx !== -1) managerAccessOrder.splice(idx, 1);
    }
    pendingManagerEvictions.delete(rootCanonical);
  })();
}

export async function evictManagerForRoot(root: string): Promise<boolean> {
  root = canonicalProjectRoot(root);
  const mgr = managerCache.get(root);
  if (!mgr) { pendingManagerEvictions.delete(canonicalProjectRoot(root)); return true; }
  if (managerLeaseCount(root) > 0) {
    // Leased: never kill in-flight work — defer until leases drain to zero.
    pendingManagerEvictions.set(canonicalProjectRoot(root), root);
    return false;
  }
  pendingManagerEvictions.delete(canonicalProjectRoot(root));
  try { await mgr.shutdown(); } catch { /* best effort */ }
  if (managerCache.get(root) === mgr) {
    managerCache.delete(root);
    const idx = managerAccessOrder.indexOf(root);
    if (idx !== -1) managerAccessOrder.splice(idx, 1);
  }
  return true;
}

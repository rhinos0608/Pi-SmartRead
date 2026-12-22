import { GEMMA2_ENDPOINT } from "./embedding-gemma2.js";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  openSync,
  closeSync,
  mkdirSync,
  readdirSync,
  renameSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import type { ResolvedEmbeddingConfig } from "../config.js";
import { validateEmbeddingConfig } from "../config.js";
import { chunkTextAst } from "../structural/chunking.js";
import { fetchEmbeddings, type EmbedRequest, type EmbedResult } from "./embedding.js";
import { embeddingProfileId } from "./embedding-profile.js";
import { discoverFiles, type FileDiscoveryResult } from "../file-discovery.js";
import { canonicalRelative } from "../workspace/workspace-boundary.js";
import { isStateRoot } from "../workspace/state-root.js";
import { bm25Scores, computeRanks } from "../scoring.js";
import {
  SqliteVecStore,
  type Chunk as VecChunk,
  type SearchResult as VecSearchResult,
} from "./sqlite-vec-store.js";

export interface SemanticSearchResult {
  filePath: string;
  symbolKind: string;
  language: string;
  codeSnippet: string;
  lineStart: number;
  lineEnd: number;
  score: number;
}

export type SemanticSearchMode = "hybrid" | "lexical" | "semantic";

export interface SemanticSearchOptions {
  topK?: number;
  /** Project-root-relative directory prefix. */
  pathPrefix?: string;
  /** Retrieval strategy. Defaults to hybrid RRF. */
  mode?: SemanticSearchMode;
  /** Minimum cosine similarity for semantic-only results (-1 to 1). */
  minScore?: number;
  /** Project-root-relative glob to constrain candidate files before scoring. */
  fileGlob?: string;
}

export interface SemanticIndexStats {
  ready: boolean;
  updating: boolean;
  dimension: number | null;
  indexedFileCount: number;
  chunkCount: number;
  lastError?: string;
}

export class SemanticUnavailableError extends Error {
  readonly code = "SEMANTIC_UNAVAILABLE";

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SemanticUnavailableError";
  }
}

interface FileState {
  hash: string;
  mtimeMs: number;
  size: number;
  /** See incremental-index: ctime/ino close the timestamp-preserving-rewrite hole. */
  ctimeMs?: number;
  ino?: number;
}

interface SemanticMetadata {
  version: 1;
  fingerprint: string;
  dimension: number | null;
  completed: boolean;
  files: Record<string, FileState>;
}

interface CorpusChunk {
  id: number;
  filePath: string;
  symbolKind: string;
  language: string;
  codeSnippet: string;
  lineStart: number;
  lineEnd: number;
}

interface VectorStore {
  readonly chunkCount: number;
  search(queryEmbedding: Float32Array, k: number, filters?: { filePathPrefix?: string }): VecSearchResult[];
  getAllChunks(): CorpusChunk[];
  replaceFileChunks(filePath: string, chunks: VecChunk[]): void;
  deleteByFilePath(filePath: string): void;
  close(): void;
}

export interface SemanticIndexOptions {
  config?: ResolvedEmbeddingConfig | null;
  fetchEmbeddings?: (request: EmbedRequest) => Promise<EmbedResult>;
  discoverFiles?: (
    root: string,
    profile: "text",
    maxFiles: number,
    signal?: AbortSignal,
  ) => Promise<FileDiscoveryResult>;
  storeFactory?: (dbPath: string, dimension: number) => VectorStore;
  maxFiles?: number;
  maxFileBytes?: number;
}

const METADATA_VERSION = 1;
const DEFAULT_MAX_FILES = 2_000;
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const RRF_K = 60;

/** SQLite in-memory database name — the store location at non-state roots (F4). */
const MEMORY_DB_PATH = ":memory:";

/** Exact F5 GC patterns: `semantic-index-<16 hex>.{db,db-wal,db-shm,json}`. */
const STALE_INDEX_SUFFIXED_RE = /^semantic-index-([0-9a-f]{16})(?:\.db(?:-wal|-shm)?|\.json)$/;
/** Legacy pre-fingerprint files: `semantic-index.{db,db-wal,db-shm,json}`. */
const STALE_INDEX_LEGACY_RE = /^semantic-index(?:\.db(?:-wal|-shm)?|\.json)$/;

/**
 * Map a filename to its fingerprint group (`""` = legacy) for F5 GC,
 * or `null` when the name is not an index file we may ever touch.
 */
function semanticIndexFileGroup(name: string): string | null {
  const suffixed = STALE_INDEX_SUFFIXED_RE.exec(name);
  if (suffixed) return suffixed[1]!;
  if (STALE_INDEX_LEGACY_RE.test(name)) return "";
  return null;
}

function normalizeRelative(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

function isWithinPrefix(path: string, prefix: string | undefined): boolean {
  if (!prefix) return true;
  const normalizedPath = normalizeRelative(path);
  const normalizedPrefix = normalizeRelative(prefix);
  return normalizedPath === normalizedPrefix || normalizedPath.startsWith(`${normalizedPrefix}/`);
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function safeChunkId(fingerprint: string, filePath: string, chunkIndex: number, hash: string): number {
  // 13 hex digits fit below Number.MAX_SAFE_INTEGER (2^52 - 1).
  return Number.parseInt(sha256(`${fingerprint}\0${filePath}\0${chunkIndex}\0${hash}`).slice(0, 13), 16);
}

function lineAt(text: string, charOffset: number): number {
  let line = 1;
  const end = Math.max(0, Math.min(text.length, charOffset));
  for (let i = 0; i < end; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function emptyMetadata(fingerprint: string): SemanticMetadata {
  return {
    version: METADATA_VERSION,
    fingerprint,
    dimension: null,
    completed: false,
    files: {},
  };
}

function toSemanticSearchResult(
  filePath: string,
  chunk: CorpusChunk | VecSearchResult,
  score: number,
): SemanticSearchResult {
  return {
    filePath,
    symbolKind: chunk.symbolKind,
    language: chunk.language,
    codeSnippet: chunk.codeSnippet.slice(0, 400),
    lineStart: chunk.lineStart,
    lineEnd: chunk.lineEnd,
    score,
  };
}

export class SemanticIndex {
  readonly root: string;
  private readonly config: ResolvedEmbeddingConfig | null;
  private readonly fingerprint: string;
  private readonly dbPath: string;
  private readonly metadataPath: string;
  private readonly embed: (request: EmbedRequest) => Promise<EmbedResult>;
  private readonly discover: NonNullable<SemanticIndexOptions["discoverFiles"]>;
  private readonly storeFactory: NonNullable<SemanticIndexOptions["storeFactory"]>;
  private readonly maxFiles: number;
  private readonly maxFileBytes: number;
  /** True when `root` is a canonical state root (F4: otherwise memory-only). */
  private readonly persist: boolean;
  private store: VectorStore | null = null;
  private metadata: SemanticMetadata;
  private ready = false;
  private initialized = false;
  private localWarmRequested = false;
  private localWriterOwned = false;
  private localWarmTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private updatePromise: Promise<void> | null = null;
  private lastError: string | undefined;
  private pendingStalePaths = new Set<string>();

  constructor(root: string, options: SemanticIndexOptions = {}) {
    this.root = resolve(root);
    this.persist = isStateRoot(this.root);
    this.config = options.config === undefined ? validateEmbeddingConfig(this.root) : options.config;
    this.fingerprint = sha256(JSON.stringify({
      baseUrl: this.config?.baseUrl.replace(/\/+$/, "") ?? "",
      model: this.config?.model ?? "",
      embeddingProfile: embeddingProfileId(this.config?.model ?? ""),
      chunkSizeChars: this.config?.chunkSizeChars ?? 4096,
      chunkOverlapChars: this.config?.chunkOverlapChars ?? 512,
      maxChunksPerFile: this.config?.maxChunksPerFile ?? 12,
    }));
    const cacheDir = join(this.root, ".pi-smartread");
    const suffix = this.fingerprint.slice(0, 16);
    // Separate filename namespace keeps HTTP retention from touching local data.
    const prefix = this.config?.baseUrl === GEMMA2_ENDPOINT ? "semantic-local-index" : "semantic-index";
    this.dbPath = join(cacheDir, `${prefix}-${suffix}.db`);
    this.metadataPath = join(cacheDir, `${prefix}-${suffix}.json`);
    this.embed = options.fetchEmbeddings ?? fetchEmbeddings;
    this.discover = options.discoverFiles ?? discoverFiles;
    this.storeFactory = options.storeFactory ?? ((path, dimension) => new SqliteVecStore(path, dimension));
    this.maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.metadata = emptyMetadata(this.fingerprint);
  }

  /** Build the local dense index only on a semantic retrieval request. */
  warmLocalOnDemand(): void {
    if (this.config?.baseUrl !== GEMMA2_ENDPOINT || this.localWarmRequested) return;
    this.localWarmRequested = true;
    // Do not start a cold corpus rebuild in the initiating search's turn.
    this.localWarmTimer = setTimeout(() => {
      this.localWarmTimer = undefined;
      if (this.disposed) return;
      void this.initialize().then(() => this.updateIndex()).catch(() => undefined).finally(() => {
        // Retry a failed or interrupted build on a later search.
        if (!this.metadata.completed) this.localWarmRequested = false;
      });
    }, 500);
    this.localWarmTimer.unref?.();
  }

  async initialize(): Promise<void> {
    if (this.disposed) throw new SemanticUnavailableError("Semantic index is disposed");
    if (this.initialized) return;
    this.initialized = true;
    if (!this.config) return;

    this.metadata = this.readMetadata();
    const local = this.config.baseUrl === GEMMA2_ENDPOINT;
    // A local build may take many minutes. Reopen its committed partial
    // checkpoint, but do not use it for retrieval before completion.
    if (!this.metadata.completed && !local) return;
    if (this.metadata.dimension === null) {
      this.ready = this.metadata.completed; // Successfully built empty corpus only.
      return;
    }
    // F4: opening the on-disk DB can create -wal/-shm siblings, so only a
    // canonical state root may reopen persisted index state.
    if (!this.persist || !existsSync(this.dbPath)) {
      this.metadata = emptyMetadata(this.fingerprint);
      return;
    }

    try {
      this.store = this.storeFactory(this.dbPath, this.metadata.dimension);
      if (this.store.chunkCount === 0 && Object.keys(this.metadata.files).length > 0) {
        this.store.close();
        this.store = null;
        this.metadata = emptyMetadata(this.fingerprint);
        return;
      }
      this.ready = this.metadata.completed;
      // F5: the current fingerprint's index just opened successfully.
      this.gcStaleIndexFiles();
    } catch {
      this.store = null;
      this.ready = false;
      this.metadata = emptyMetadata(this.fingerprint);
    }
  }

  isAvailable(): boolean {
    return !this.disposed && this.ready && this.updatePromise === null;
  }

  getStats(): SemanticIndexStats {
    return {
      ready: this.isAvailable(),
      updating: this.updatePromise !== null,
      dimension: this.metadata.dimension,
      indexedFileCount: Object.keys(this.metadata.files).length,
      chunkCount: this.store?.chunkCount ?? 0,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  async updateIndex(signal?: AbortSignal): Promise<void> {
    if (this.disposed) throw new SemanticUnavailableError("Semantic index is disposed");
    if (!this.config) throw new SemanticUnavailableError("Embedding configuration is unavailable");
    if (!this.initialized) await this.initialize();
    if (this.updatePromise) return this.updatePromise;

    this.updatePromise = this.withLocalUpdateLock(signal).finally(() => {
      this.updatePromise = null;
    });
    return this.updatePromise;
  }

  /** A single writer per persisted local fingerprint across Pi processes. */
  private async withLocalUpdateLock(signal?: AbortSignal): Promise<void> {
    if (!this.persist || this.config?.baseUrl !== GEMMA2_ENDPOINT) return this.performUpdate(signal);
    const path = this.metadataPath + ".lock";
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    let fd: number | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      try { fd = openSync(path, "wx", 0o600); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        let stale = false;
        try {
          const owner = Number(readFileSync(path, "utf-8"));
          if (Number.isSafeInteger(owner) && owner > 0) {
            try { process.kill(owner, 0); }
            catch (e) { stale = (e as NodeJS.ErrnoException).code === "ESRCH"; }
          }
          else stale = Date.now() - statSync(path).mtimeMs > 60_000;
        } catch { /* lock is being created or has already gone */ }
        if (!stale) throw new SemanticUnavailableError("Local index is being built by another Pi session");
        try { rmSync(path, { force: true }); } catch { /* retry exclusive open */ }
      }
    }
    if (fd === undefined) throw new SemanticUnavailableError("Local index writer lock unavailable");
    try {
      writeFileSync(fd, String(process.pid));
      this.localWriterOwned = true;
      // Another process may have completed more of the build since this
      // instance initialized. Reopen its latest committed checkpoint.
      if (JSON.stringify(this.readMetadata()) !== JSON.stringify(this.metadata)) {
        this.store?.close();
        this.store = null;
        this.initialized = false;
        await this.initialize();
      }
      // A pending external edit must still invalidate its file after a
      // newer checkpoint has been loaded from another writer.
      for (const file of this.pendingStalePaths) {
        this.store?.deleteByFilePath(file);
        delete this.metadata.files[file];
        this.metadata.completed = false;
      }
      this.pendingStalePaths.clear();
      // A crash can leave committed DB rows ahead of its metadata. Such rows
      // are not trusted until the file is re-embedded.
      if (this.store && !this.metadata.completed) {
        const orphaned = new Set(this.store.getAllChunks().map(c => c.filePath).filter(p => !this.metadata.files[p]));
        for (const file of orphaned) this.store.deleteByFilePath(file);
      }
      return await this.performUpdate(signal);
    } finally {
      this.localWriterOwned = false;
      closeSync(fd);
      try { rmSync(path, { force: true }); } catch { /* stale PID recovered on restart */ }
    }
  }

  private async performUpdate(signal?: AbortSignal): Promise<void> {
    const discovery = await this.discover(this.root, "text", this.maxFiles, signal);
    const current = new Map<string, FileState>();
    const local = this.config?.baseUrl === GEMMA2_ENDPOINT;
    let lastYield = Date.now();

    for (const absolutePath of discovery.files) {
      if (this.disposed) throw new SemanticUnavailableError("Semantic index was disposed during update");
      if (signal?.aborted) throw new Error("Operation aborted");
      let stat;
      try {
        stat = statSync(absolutePath);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size > this.maxFileBytes) continue;
      // Single-flavor relative: registry root is native-flavor canonical while
      // discovered paths may be long-flavor; raw relative() escapes with ".."
      // on Windows 8.3 short/long mismatches and drops every file.
      const rel = normalizeRelative(canonicalRelative(this.root, absolutePath));
      if (!rel || rel.startsWith("../") || isAbsolute(rel)) continue;
      const previous = this.metadata.files[rel];
      const unchanged = previous && previous.mtimeMs === stat.mtimeMs && previous.size === stat.size &&
        previous.ctimeMs !== undefined && previous.ctimeMs === stat.ctimeMs &&
        previous.ino !== undefined && previous.ino === stat.ino;
      const hash = unchanged
        ? previous.hash
        : sha256(readFileSync(absolutePath));
      current.set(rel, { hash, mtimeMs: stat.mtimeMs, size: stat.size, ctimeMs: stat.ctimeMs, ino: stat.ino });
      if (local && Date.now() - lastYield >= 20) {
        await new Promise<void>(resolve => setImmediate(resolve));
        lastYield = Date.now();
      }
    }

    const nextFiles: Record<string, FileState> = { ...this.metadata.files };
    // Persist only committed rows. If the process exits after replacing rows
    // but before their checkpoint, the affected file is safely re-embedded.
    let lastCheckpoint = 0;
    const checkpoint = () => {
      if (!local || Date.now() - lastCheckpoint < 1000) return;
      const files = { ...nextFiles };
      for (const path of this.pendingStalePaths) delete files[path];
      this.metadata = { version: METADATA_VERSION, fingerprint: this.fingerprint, dimension: this.metadata.dimension, completed: false, files };
      this.writeMetadata();
      lastCheckpoint = Date.now();
    };
    for (const previousPath of Object.keys(this.metadata.files)) {
      if (current.has(previousPath)) continue;
      this.store?.deleteByFilePath(previousPath);
      delete nextFiles[previousPath];
    }

    let queue = [...current.entries()]
      .filter(([path, state]) => this.metadata.files[path]?.hash !== state.hash)
      .map(([path]) => path);
    const fullRebuild = !this.store && current.size > 0;
    if (fullRebuild) queue = [...current.keys()];
    if (local && queue.length > 0) {
      this.ready = false;
      checkpoint();
      // Save the first committed file even when inference is very fast.
      lastCheckpoint = 0;
    }

    let cursor = 0;
    let failedCount = 0;
    while (cursor < queue.length) {
      if (this.disposed) throw new SemanticUnavailableError("Semantic index was disposed during update");
      if (signal?.aborted) throw new Error("Operation aborted");
      const relPath = queue[cursor++]!;
      const state = current.get(relPath);
      if (!state) continue;

      try {
        const absolutePath = join(this.root, relPath);
        const source = readFileSync(absolutePath, "utf-8");
        const chunkResult = await chunkTextAst(source, {
          chunkSizeChars: this.config?.chunkSizeChars ?? 4096,
          chunkOverlapChars: this.config?.chunkOverlapChars ?? 512,
          maxChunksPerFile: this.config?.maxChunksPerFile ?? 12,
          filePath: absolutePath,
          compressForEmbedding: true,
          useSymbolBoundaries: true,
        });
        if (chunkResult.chunks.length === 0) {
          this.store?.deleteByFilePath(relPath);
          nextFiles[relPath] = state;
          checkpoint();
          continue;
        }

        const texts = chunkResult.chunks.map((chunk) => chunk.embeddingText ?? chunk.text);
        const embedded = await this.embed({
          baseUrl: this.config!.baseUrl,
          model: this.config!.model,
          apiKey: this.config!.apiKey,
          inputs: texts,
          inputTypes: texts.map(() => "document" as const),
          inputTitles: texts.map(() => relPath),
        });
        if (this.disposed) throw new SemanticUnavailableError("Semantic index was disposed during update");
        if (embedded.vectors.length !== texts.length || embedded.vectors.length === 0) {
          throw new Error("Embedding response count mismatch");
        }
        const dimension = embedded.vectors[0]!.length;
        if (dimension <= 0 || embedded.vectors.some((vector) => vector.length !== dimension)) {
          throw new Error("Embedding response dimension mismatch");
        }

        if (this.metadata.dimension !== null && this.metadata.dimension !== dimension) {
          this.resetStoreForDimension(dimension);
          for (const key of Object.keys(nextFiles)) delete nextFiles[key];
          queue = [...current.keys()];
          cursor = 0;
          // Fresh epoch: earlier per-file failures belong to the discarded
          // dimension and are all retried below; they must not poison completion.
          failedCount = 0;
          this.lastError = undefined;
          lastCheckpoint = 0;
          checkpoint();
          continue;
        }
        if (!this.store) {
          if (fullRebuild && this.persist) {
            try { rmSync(this.dbPath, { force: true }); } catch { /* advisory cache */ }
          }
          if (this.persist) {
            mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 });
            this.store = this.storeFactory(this.dbPath, dimension);
            // F5: the current fingerprint's index just opened successfully.
            this.gcStaleIndexFiles();
          } else {
            // F4: memory-only at non-state roots — no dir, no file.
            this.store = this.storeFactory(MEMORY_DB_PATH, dimension);
          }
          this.metadata.dimension = dimension;
        }

        const chunks: VecChunk[] = chunkResult.chunks.map((chunk, index) => ({
          id: safeChunkId(this.fingerprint, relPath, index, state.hash),
          embedding: new Float32Array(embedded.vectors[index]!),
          filePath: relPath,
          symbolKind: chunk.symbolBoundary?.type ?? "chunk",
          language: extname(relPath).slice(1).toLowerCase() || "text",
          codeSnippet: chunk.text,
          lineStart: chunk.symbolBoundary?.startLine ?? lineAt(source, chunk.startChar),
          lineEnd: chunk.symbolBoundary?.endLine ?? lineAt(source, Math.max(chunk.startChar, chunk.endChar - 1)),
        }));
        this.store.replaceFileChunks(relPath, chunks);
        nextFiles[relPath] = state;
        checkpoint();
      } catch (error) {
        // Keep previous rows/state on failure. Missing state guarantees retry next startup.
        failedCount += 1;
        this.lastError = error instanceof Error ? error.message : String(error);
      }
      // Give foreground tools/terminal I/O a scheduling turn between files.
      if (local) await new Promise<void>(resolve => setImmediate(resolve));
    }

    if (this.disposed) throw new SemanticUnavailableError("Semantic index was disposed during update");
    // Drain any files invalidated during this update so the commit
    // doesn't overwrite markFilesStale() effects.
    this.applyPendingStale(nextFiles);
    const hasFailures = failedCount > 0;
    if (!hasFailures) this.lastError = undefined;
    this.metadata = {
      version: METADATA_VERSION,
      fingerprint: this.fingerprint,
      dimension: this.metadata.dimension,
      completed: (current.size === 0 || Object.keys(nextFiles).length > 0) && !hasFailures,
      files: nextFiles,
    };
    this.writeMetadata();
    this.ready = this.metadata.completed;
  }

  async search(query: string, options: SemanticSearchOptions = {}): Promise<SemanticSearchResult[]> {
    if (!this.isAvailable()) throw new SemanticUnavailableError("Semantic index is unavailable or warming");
    if (!this.config) throw new SemanticUnavailableError("Embedding configuration is unavailable");
    const topK = Math.max(1, Math.min(100, Math.trunc(options.topK ?? 20)));
    const prefix = options.pathPrefix ? normalizeRelative(options.pathPrefix) : undefined;
    const mode = options.mode ?? "hybrid";
    const minScore = Math.max(-1, Math.min(1, options.minScore ?? -1));
    if (!this.store) return [];

    let corpus = this.store.getAllChunks().filter((chunk) => isWithinPrefix(chunk.filePath, prefix));
    if (corpus.length === 0) return [];
    // Prefix-filtered candidate count BEFORE glob narrowing. The vector store
    // only knows the prefix, not the glob, so it must be asked for enough rows
    // to cover the full prefix pool; otherwise non-glob rows consume k and
    // glob-matching rows below the artificial cutoff are silently lost.
    const prefixCandidateCount = corpus.length;

    // Glob pre-filter: constrain candidate chunks (and later semantic rows)
    // before bounded topK so cutoff happens after glob.
    let matchGlob: ((p: string) => boolean) | undefined;
    if (options.fileGlob) {
      const { minimatch } = await import("minimatch");
      const glob = normalizeRelative(options.fileGlob);
      matchGlob = (p: string) => minimatch(normalizeRelative(p), glob);
    }
    if (matchGlob) corpus = corpus.filter((chunk) => matchGlob!(chunk.filePath));
    if (corpus.length === 0) return [];

    const chunksByFile = new Map<string, CorpusChunk[]>();
    for (const chunk of corpus) {
      const list = chunksByFile.get(chunk.filePath) ?? [];
      list.push(chunk);
      chunksByFile.set(chunk.filePath, list);
    }
    const filePaths = [...chunksByFile.keys()].sort();
    const bodies = filePaths.map((path) => chunksByFile.get(path)!.map((chunk) => chunk.codeSnippet).join("\n"));
    const lexicalScores = bm25Scores(query, bodies);

    if (mode === "lexical") {
      return filePaths
        .map((filePath, index) => ({ filePath, score: lexicalScores[index] ?? 0 }))
        .filter(({ score }) => score > 0)
        .sort((a, b) => b.score - a.score || a.filePath.localeCompare(b.filePath))
        .slice(0, topK)
        .map(({ filePath, score }) => {
          const chunks = chunksByFile.get(filePath)!;
          const chunkScores = bm25Scores(query, chunks.map((chunk) => chunk.codeSnippet));
          const bestIndex = chunkScores.reduce((best, value, index) => value > (chunkScores[best] ?? -Infinity) ? index : best, 0);
          return toSemanticSearchResult(filePath, chunks[bestIndex]!, score);
        });
    }

    let queryVector: number[];
    try {
      const response = await this.embed({
        baseUrl: this.config.baseUrl,
        model: this.config.model,
        apiKey: this.config.apiKey,
        inputs: [query],
        inputTypes: ["query"],
      });
      queryVector = response.vectors[0] ?? [];
    } catch (error) {
      throw new SemanticUnavailableError("Query embedding failed", { cause: error });
    }
    if (queryVector.length === 0) throw new SemanticUnavailableError("Query embedding was empty");
    if (this.metadata.dimension !== queryVector.length) {
      this.resetStoreForDimension(queryVector.length);
      this.writeMetadata();
      throw new SemanticUnavailableError("Embedding dimension changed; semantic index scheduled for rebuild");
    }

    let semanticRows: VecSearchResult[];
    try {
      semanticRows = this.store.search(
        new Float32Array(queryVector),
        matchGlob ? prefixCandidateCount : corpus.length,
        prefix ? { filePathPrefix: prefix } : undefined,
      );
    } catch (error) {
      throw new SemanticUnavailableError("Vector search failed", { cause: error });
    }

    // Glob post-filter on semantic rows (lexical corpus already filtered above).
    if (matchGlob) semanticRows = semanticRows.filter((row) => matchGlob!(row.filePath));

    const bestSemantic = new Map<string, VecSearchResult>();
    for (const row of semanticRows) {
      const previous = bestSemantic.get(row.filePath);
      if (!previous || row.distance < previous.distance) bestSemantic.set(row.filePath, row);
    }
    const rankedSemanticRows = [...bestSemantic.values()].sort((a, b) => a.distance - b.distance || a.filePath.localeCompare(b.filePath));

    if (mode === "semantic") {
      return rankedSemanticRows
        .map((row) => ({ row, score: 1 - row.distance }))
        .filter(({ score }) => score >= minScore)
        .slice(0, topK)
        .map(({ row, score }) => toSemanticSearchResult(row.filePath, row, score));
    }

    const lexicalRanks = computeRanks(lexicalScores, filePaths);
    const semanticRankByFile = new Map(rankedSemanticRows.map((row, index) => [row.filePath, index + 1]));
    const missingRank = filePaths.length + 1;
    const ranked = filePaths.map((filePath, index) => ({
      filePath,
      lexicalScore: lexicalScores[index] ?? 0,
      score: 1 / (RRF_K + (lexicalRanks[index] ?? missingRank)) +
        1 / (RRF_K + (semanticRankByFile.get(filePath) ?? missingRank)),
    })).sort((a, b) => b.score - a.score || a.filePath.localeCompare(b.filePath)).slice(0, topK);

    return ranked.map(({ filePath, score, lexicalScore }) => {
      const semantic = bestSemantic.get(filePath);
      const chunks = chunksByFile.get(filePath)!;
      const lexicalChunkScores = bm25Scores(query, chunks.map((chunk) => chunk.codeSnippet));
      const bestLexicalIndex = lexicalChunkScores.reduce((best, value, index) => value > (lexicalChunkScores[best] ?? -Infinity) ? index : best, 0);
      const selected = lexicalScore > 0 ? chunks[bestLexicalIndex]! : (semantic ?? chunks[0]!);
      return toSemanticSearchResult(filePath, selected, score);
    });
  }

  /**
   * Mark one or more files as stale so the next updateIndex() re-indexes them.
   * Removes cached file state and vector chunks for the given paths (relative to this.root).
   * Safe to call when the index is warming or unavailable (no-op).
   */
  markFilesStale(relPaths: string[]): void {
    if (this.disposed) return;
    if (relPaths.length === 0) return;
    const otherLocalWriter = this.persist && this.config?.baseUrl === GEMMA2_ENDPOINT &&
      !this.localWriterOwned && existsSync(this.metadataPath + ".lock");
    for (const relPath of relPaths) {
      this.pendingStalePaths.add(relPath);
      // Never mutate another session's in-progress checkpoint. Retain local
      // invalidations until we acquire the writer lock.
      if (!otherLocalWriter) this.store?.deleteByFilePath(relPath);
      delete this.metadata.files[relPath];
    }
    this.metadata.completed = false;
    if (!otherLocalWriter) this.writeMetadata();
    this.ready = false;
    if (!this.updatePromise) this.localWarmRequested = false;  // Ensure ready follows completed
  }

  /**
   * Remove pending-stale entries from the given target dict (used on nextFiles
   * during commit so an in-flight update doesn't overwrite markFilesStale()).
   * Does NOT modify this.metadata.files — markFilesStale already did that.
   */
  private applyPendingStale(targetFiles: Record<string, FileState>): void {
    for (const relPath of this.pendingStalePaths) {
      delete targetFiles[relPath];
    }
    this.pendingStalePaths.clear();
  }

  dispose(): void {
    this.disposed = true;
    if (this.localWarmTimer) clearTimeout(this.localWarmTimer);
    this.localWarmTimer = undefined;
    this.initialized = false;
    this.ready = false;
    this.updatePromise = null;
    this.pendingStalePaths.clear();
    this.store?.close();
    this.store = null;
  }

  private resetStoreForDimension(dimension: number): void {
    this.store?.close();
    this.store = null;
    if (this.persist) {
      try { rmSync(this.dbPath, { force: true }); } catch { /* advisory cache */ }
    }
    this.metadata = emptyMetadata(this.fingerprint);
    this.metadata.dimension = dimension;
    this.ready = false;
  }

  private readMetadata(): SemanticMetadata {
    try {
      const parsed = JSON.parse(readFileSync(this.metadataPath, "utf-8")) as SemanticMetadata;
      if (parsed.version !== METADATA_VERSION || parsed.fingerprint !== this.fingerprint) return emptyMetadata(this.fingerprint);
      return {
        ...parsed,
        files: parsed.files ?? {},
      };
    } catch {
      return emptyMetadata(this.fingerprint);
    }
  }

  private writeMetadata(): void {
    // F4: metadata persists only at a canonical state root.
    if (!this.persist) return;
    try {
      mkdirSync(dirname(this.metadataPath), { recursive: true, mode: 0o700 });
      const temporary = this.metadataPath + "." + randomUUID() + ".tmp";
      try {
        writeFileSync(temporary, JSON.stringify(this.metadata, null, 2), { mode: 0o600 });
        renameSync(temporary, this.metadataPath);
      } finally {
        try { rmSync(temporary, { force: true }); } catch { /* advisory cache */ }
      }
    } catch {
      // Cache persistence is advisory; live index remains usable.
    }
  }

  /**
   * F5 retention: delete stale fingerprint files in the cache dir, keeping
   * the current fingerprint plus the single most recently modified other
   * fingerprint (legacy unsuffixed files count as one other fingerprint).
   * Exact filename patterns only — any other file is never touched.
   * Best-effort: every error is logged and swallowed, never thrown.
   */
  private gcStaleIndexFiles(): void {
    // The local-default migration must not delete existing server-built indexes.
    if (this.config?.baseUrl === GEMMA2_ENDPOINT) return;
    if (!this.persist) return;
    const dir = dirname(this.dbPath);
    try {
      const groups = new Map<string, { files: string[]; mtimeMs: number }>();
      for (const name of readdirSync(dir)) {
        const group = semanticIndexFileGroup(name);
        if (group === null) continue;
        let mtimeMs: number;
        try {
          mtimeMs = statSync(join(dir, name)).mtimeMs;
        } catch {
          continue; // Unreadable entry: leave it alone.
        }
        const entry = groups.get(group) ?? { files: [], mtimeMs: 0 };
        entry.files.push(name);
        entry.mtimeMs = Math.max(entry.mtimeMs, mtimeMs);
        groups.set(group, entry);
      }

      // Current fingerprint survives unconditionally.
      groups.delete(this.fingerprint.slice(0, 16));

      // Keep the single most recently modified other fingerprint
      // (lexicographic tie-break keeps the choice deterministic).
      let newest: { group: string; mtimeMs: number } | null = null;
      for (const [group, entry] of groups) {
        if (
          newest === null ||
          entry.mtimeMs > newest.mtimeMs ||
          (entry.mtimeMs === newest.mtimeMs && group < newest.group)
        ) {
          newest = { group, mtimeMs: entry.mtimeMs };
        }
      }
      if (newest) groups.delete(newest.group);

      for (const entry of groups.values()) {
        for (const name of entry.files) {
          try {
            rmSync(join(dir, name), { force: true });
          } catch (error) {
            console.warn(`SmartRead: could not remove stale semantic index file ${name}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    } catch (error) {
      console.warn(`SmartRead: semantic index cleanup failed in ${dir}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

export function pathPrefixForDirectory(projectRoot: string, directory: string): string | undefined {
  // Canonicalize both sides first: same 8.3 short/long hazard as above;
  // a spurious ".." escape throws and callers degrade to lexical fallback.
  const rel = normalizeRelative(canonicalRelative(resolve(projectRoot), resolve(directory)));
  if (!rel) return undefined;
  if (rel.startsWith("../") || isAbsolute(rel)) throw new Error("Directory is outside semantic index root");
  return rel;
}

/**
 * SmartRead `inspect` tool — structural/contextual analysis only.
 *
 * file → aggregate structural facts + quality signals.
 * directory → ranked repo map + architecture.
 * script → bounded read-only multi-hop composition.
 *
 * Exact compiler-backed semantics (definitions, references, hover, symbols,
 * hierarchy, diagnostics, refactor proposals) belong to the LSP tool.
 */
import { Type } from "@sinclair/typebox";
import { lstat, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { canonicalizeWorkspaceRoot, hashSessionFilePath, inspectionIdFor, PROTOCOL_SCHEMA_VERSION } from "@rhinos0608/pi-workspace-protocol";
import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { executeInspectV4, runGitDiff } from "./inspect.js";
import { executeTaskView } from "./inspect-task-views.js";
import { runGatherRecipe } from "./inspect-structural-gather.js";
import { DEFAULT_INSPECT_BUDGET, validateInspectTaskCompatibility, type InspectTaskView } from "./inspect-task-contract.js";
import type {
    InspectParams,
    InspectV4Input,
    InspectV4Result,
} from "./inspect-types.js";
import type { ContextGraph } from "../context-graph.js";
import {
    needsContextGraph,
    normalizeFileAnalysis,
    normalizeDirectoryAnalysis,
} from "./inspect-mode-contract.js";

const SignalsSchema = Type.Array(
    Type.Union([
        Type.Literal("complexity"),
        Type.Literal("public-api"),
        Type.Literal("reuse"),
        Type.Literal("recency"),
        Type.Literal("tests"),
        Type.Literal("deprecation"),
    ]),
    { description: "Signals to compute (default: all)." },
);

const DiffSchema = Type.Union([Type.Literal("unstaged"), Type.Literal("staged"), Type.Literal("HEAD")], {
    description: "Map git diff to affected symbols with risk classification.",
});

const FileAnalysisSchema = Type.Object(
    {
        signals: Type.Optional(SignalsSchema),
        compact: Type.Optional(Type.Boolean({ description: "Compact output (default false for file)." })),
        callDepth: Type.Optional(
            Type.Number({ minimum: 1, maximum: 5, description: "BFS call graph traversal depth (1-5, default 1)." }),
        ),
        callDirection: Type.Optional(
            Type.Union([Type.Literal("callers"), Type.Literal("callees"), Type.Literal("both")], {
                description: "Call graph traversal direction. Requires callDepth.",
            }),
        ),
        deadCode: Type.Optional(Type.Boolean({ description: "Return zero-caller functions in scope." })),
        impact: Type.Optional(Type.Boolean({ description: "Blast radius: files/symbols reachable from target." })),
        diff: Type.Optional(DiffSchema),
        graphSchema: Type.Optional(
            Type.Boolean({ description: "Return graph structure summary (node/edge counts, sample names)." }),
        ),
        hotspots: Type.Optional(Type.Boolean({ description: "Top-N functions by fan-in." })),
        routes: Type.Optional(Type.Boolean({ description: "Extract HTTP route → handler mappings." })),
    },
    { additionalProperties: false },
);

const DirectoryAnalysisSchema = Type.Object(
    {
        mapTokens: Type.Optional(
            Type.Number({ minimum: 256, maximum: 32768, description: "Token budget for directory mode (256-32768, default 4096)." }),
        ),
        focus: Type.Optional(Type.Array(Type.String(), { description: "Files/symbols to boost in directory mode." })),
        compact: Type.Optional(Type.Boolean({ description: "Compact output (default true for directory)." })),
        deadCode: Type.Optional(Type.Boolean({ description: "Return zero-caller functions in scope." })),
        diff: Type.Optional(DiffSchema),
        graphSchema: Type.Optional(
            Type.Boolean({ description: "Return graph structure summary (node/edge counts, sample names)." }),
        ),
        hotspots: Type.Optional(Type.Boolean({ description: "Top-N functions by fan-in." })),
        routes: Type.Optional(Type.Boolean({ description: "Extract HTTP route → handler mappings." })),
        clusters: Type.Optional(Type.Boolean({ description: "Run community detection on import graph." })),
        layers: Type.Optional(Type.Boolean({ description: "Derive architectural layers." })),
        boundaries: Type.Optional(Type.Boolean({ description: "Detect service boundaries from monorepo config." })),
    },
    { additionalProperties: false },
);

const ScriptBranchDescription = `WHEN:
- running a multi-hop investigation where each call's arguments depend on the previous call's result (grep a symbol, then LSP references on the hit, then graph impact on those files) that would otherwise cost 3+ sequential round trips

WHEN NOT:
- answering a single lookup that one grep, read, or inspect call already covers
- reading full file prose directly (use plain read; script mode returns a synthesized JSON result, not raw file text)

HOST API: inspect scripts call grep(pattern, opts) and read(path, opts) positionally, not with one argument object. Native codemode instead uses tools.grep({ pattern, ... }) and tools.read({ path, ... }). In inspect grep, glob is relative to opts.path (default session cwd): '*.ts' matches immediate children; '**/*.ts' recurses. grep returns shown[] hits with relFile and line (1-based); read returns contentText.

RETURNS: the script's JSON return value plus a bounded per-call audit log naming each op, its args, the path or resource touched, and its status.

EXAMPLE: {"mode":"script","script":"const g = await grep('submitReport', { path: 'src', glob: '**/*.ts', literal: true, limit: 3 }); if (!g.shown.length) return { hits: [] }; return { hits: await Promise.all(g.shown.slice(0, 3).map(async h => ({ path: h.relFile, line: h.line, source: (await read(h.relFile, { offset: h.line, limit: 8 })).contentText }))) };"}`;

// Flattened schema — providers (e.g. Console Go upstream) require a root
// JSON Schema of type "object" and reject anyOf unions at the top level.
// The three-mode XOR is enforced at runtime in execute() + rejectForeignKeys.
const InspectSchema = Type.Object(
    {
        mode: Type.Union([Type.Literal("file"), Type.Literal("directory"), Type.Literal("script")], {
            description:
                "file/directory require path. script requires read-only dependent investigation.",
        }),
        path: Type.Optional(Type.String({
            description: "File/directory target; optional script metadata anchor only. Relative host paths resolve from session cwd.",
        })),
        analysis: Type.Optional(Type.Union([FileAnalysisSchema, DirectoryAnalysisSchema], {
            description: "Mode-specific only. Cross-mode fields rejected. Use LSP for exact symbols or diagnostics.",
        })),
        script: Type.Optional(
            Type.String({
                minLength: 1,
                description: ScriptBranchDescription,
            }),
        ),
    },
    {
        additionalProperties: false,
        description:
            "Known structural targets only. Use LSP for semantic navigation.",
    },
);

export interface InspectToolOptions {
    /** Resolver to publish envelopes into on successful execution. */
    readonly resolver?: {
        publishInspection(envelope: unknown, sessionFilePath: string, workspaceRoot: string): void;
    };
    /** Returns the canonical session file path for the current session, or null if ephemeral. */
    readonly getSessionFilePath: () => string | null | undefined;
    /** ContextGraph instance or getter for graph-dependent inspect params (WP-5 DI). */
    readonly contextGraph?: ContextGraph | ((cwd: string) => ContextGraph | Promise<ContextGraph>);
    /** Shared LSP provider retained for script-mode host calls; public inspect modes do not expose LSP navigation. */
    readonly lspInspectionProvider?: import("../lsp/lsp-inspection.js").LspInspectionProvider;
    /** Construction-time opt-in for the selective inspect view/gather surface. */
    readonly affordances?: boolean;
}

const INSPECT_V4_DESCRIPTION = `Aggregate structural facts for known targets: file mode for dependencies/dependents, calls, impact, dead code, routes, diff mapping, quality signals; directory mode for maps, graph summaries, clusters, layers, boundaries, hotspots, routes. Script mode only for bounded dependent multi-hop investigations. Use LSP for definitions, references and diagnostics; read for known source.`;

const INSPECT_AFFORDANCE_DESCRIPTION = `${INSPECT_V4_DESCRIPTION} Opt-in task views provide isolated structural overviews, dependencies, architecture, change-review, and routes; gather adds bounded source corroboration. Results are discovery-only; read cited source for strong evidence.`;
const InspectAffordanceSchema = Type.Object(
    {
        ...InspectSchema.properties,
        diff: Type.Optional(DiffSchema),
        view: Type.Optional(Type.Union([
            Type.Literal("overview"), Type.Literal("dependencies"), Type.Literal("architecture"),
            Type.Literal("change-review"), Type.Literal("routes"),
        ], { description: "Select one isolated structural inspect task view." })),
        gather: Type.Optional(Type.Boolean({ description: "Run the view's bounded source-corroboration recipe." })),
    },
    { additionalProperties: false, description: "Opt-in bounded inspect task views. Results are discovery-only." },
);

const TASK_GATHER_BUDGET = Object.freeze({
    ...DEFAULT_INSPECT_BUDGET,
    stages: 4,
    candidates: 100,
    scannedFiles: 100,
    scannedBytes: 8_000_000,
    corroborationFiles: 100,
    wallMs: 15_000,
    outputBytes: 48 * 1024,
});

function legacyParamError(params: Record<string, unknown>): string | undefined {
    if (params.query !== undefined) return "inspect no longer supports query mode. Use grep('pattern').";
    if (params.symbol !== undefined)
        return "inspect no longer supports symbol mode. Symbol lookup folded into wrapped grep's AST layer.";
    if (params.action !== undefined)
        return 'inspect action param removed. Use { mode: "directory", path: "some/dir" } for repo map.';
    return undefined;
}

/** Reject keys that do not belong to this branch — the runtime half of the discriminated union. */
function rejectForeignKeys(
    raw: Record<string, unknown>,
    mode: string,
    allowed: ReadonlySet<string>,
): string | undefined {
    for (const key of Object.keys(raw)) {
        if (!allowed.has(key)) {
            return `Error: inspect param "${key}" cannot be combined with mode "${mode}"`;
        }
    }
    return undefined;
}

const FILE_MODE_KEYS: ReadonlySet<string> = new Set(["mode", "path", "analysis"]);
const DIRECTORY_MODE_KEYS: ReadonlySet<string> = new Set(["mode", "path", "analysis"]);
const SCRIPT_MODE_KEYS: ReadonlySet<string> = new Set(["mode", "path", "script"]);

function asObject(value: unknown): Record<string, unknown> | undefined {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

// Single best-effort publish path shared by all branches: the merged
// envelope is published EXACTLY once per outer tool call. The engine itself
// never publishes (publish stays exclusively in this wrapper per repo convention).
type PublishInspection = (details: InspectV4Result) => void;

function createPublisher(opts: InspectToolOptions, sessionFilePath: string): PublishInspection {
    return (details: { workspaceEvidence: { canonicalWorkspaceRoot: string } }): void => {
        if (opts.resolver) {
            try {
                opts.resolver.publishInspection(
                    details.workspaceEvidence as unknown,
                    sessionFilePath,
                    details.workspaceEvidence.canonicalWorkspaceRoot,
                );
            } catch {
                // best-effort; swallow
            }
        }
    };
}

function respondWithInspectDetails(
    details: InspectV4Result,
    toolCallId: string,
    publish: PublishInspection,
) {
    publish(details);
    const navDetails = details.navigation;
    const diagDetails = details.diagnostics;
    const extraUpstream: Record<string, unknown> = { ...(details.upstreamDetails ?? {}) };
    if (navDetails) extraUpstream.navigation = navDetails;
    if (diagDetails) extraUpstream.diagnostics = diagDetails;
    return {
        content: [{ type: "text" as const, text: details.contentText }],
        details: {
            workspaceEvidence: details.workspaceEvidence,
            mode: details.mode,
            lineCount: details.lineCount,
            byteLength: details.byteLength,
            truncated: details.truncated,
            toolCallId,
            ...(Object.keys(extraUpstream).length > 0
                ? { upstreamDetails: extraUpstream }
                : details.upstreamDetails !== undefined
                  ? { upstreamDetails: details.upstreamDetails }
                  : {}),
            ...(navDetails ? { navigation: navDetails } : {}),
            ...(diagDetails ? { diagnostics: diagDetails } : {}),
        },
    };
}

type InspectResponder = (details: InspectV4Result) => ReturnType<typeof respondWithInspectDetails>;

interface ScriptBranchArgs {
    raw: Record<string, unknown>;
    ctx: ExtensionContext;
    signal: AbortSignal | undefined;
    sessionFilePath: string;
    opts: InspectToolOptions;
    toolCallId: string;
    publish: PublishInspection;
}

function buildScriptInput(args: ScriptBranchArgs, anchorPath: string): InspectV4Input {
    const { ctx, signal, sessionFilePath, opts } = args;
    const scriptInput: InspectV4Input = {
        path: anchorPath,
        cwd: ctx.cwd,
        sessionFilePath,
        signal,
        script: args.raw.script as string,
    };
    // Script mode may call any binding, so its needs are unknowable
    // upfront: pass a lazy no-arg getter and let the engine
    // resolve/cache it on the first graph.*, impact, or
    // graphSchema host call. Nothing is built when opts carry no graph.
    if (typeof opts.contextGraph === "function") {
        const getGraph = opts.contextGraph;
        scriptInput.contextGraphGetter = () => getGraph(ctx.cwd);
    } else if (opts.contextGraph !== undefined) {
        scriptInput.contextGraph = opts.contextGraph;
    }
    if (opts.lspInspectionProvider) {
        scriptInput.lspInspectionProvider = opts.lspInspectionProvider;
    }
    return scriptInput;
}

async function executeScriptBranch(args: ScriptBranchArgs) {
    const { raw, toolCallId, publish } = args;
    const foreignErr = rejectForeignKeys(raw, "script", SCRIPT_MODE_KEYS);
    if (foreignErr) throw new Error(foreignErr);
    if (typeof raw.script !== "string" || raw.script.length === 0) {
        throw new Error('Error: inspect param "script" must be a non-empty string');
    }
    // `path` is optional in script mode: omitted anchors at cwd.
    // It is metadata only (reserved slot for a future default-dir
    // channel), not a host call cwd or default path override.
    // Per-call relative paths resolve against cwd exactly as
    // direct calls do (host bindings use ctx.cwd), so the anchor
    // is recorded on upstreamDetails.script.anchorPath and never
    // stat()'d: a script anchored at a nonexistent path still runs.
    const anchorPath = typeof raw.path === "string" && raw.path.length > 0 ? raw.path : ".";
    const scriptDetails = await executeInspectV4(buildScriptInput(args, anchorPath));
    publish(scriptDetails);
    // The engine's contentText already renders the return value
    // plus a compact call-log summary; the bounded call log rides
    // along under upstreamDetails.script so one script call never
    // hides what it inspected.
    const scriptUpstream =
        ((scriptDetails.upstreamDetails ?? {}) as Record<string, unknown>).script ?? {};
    return {
        content: [{ type: "text" as const, text: scriptDetails.contentText }],
        details: {
            workspaceEvidence: scriptDetails.workspaceEvidence,
            mode: "query",
            lineCount: scriptDetails.lineCount,
            byteLength: scriptDetails.byteLength,
            truncated: scriptDetails.truncated,
            toolCallId,
            upstreamDetails: { script: scriptUpstream },
        },
    };
}

function validateFileOrDirectoryRequest(raw: Record<string, unknown>, kind: "file" | "directory"): string {
    if (kind === "directory" && raw.architecture !== undefined) {
        throw new Error(
            'Error: inspect directory option "architecture" removed. Use "analysis" instead: { mode: "directory", path, analysis: { ... } }',
        );
    }
    const foreignErr = rejectForeignKeys(
        raw,
        kind,
        kind === "file" ? FILE_MODE_KEYS : DIRECTORY_MODE_KEYS,
    );
    if (foreignErr) throw new Error(foreignErr);
    if (typeof raw.path !== "string" || raw.path.length === 0) {
        throw new Error(`Error: inspect mode "${kind}" requires "path"`);
    }
    return raw.path;
}

function validateTaskRequest(raw: Record<string, unknown>): { view: InspectTaskView; mode: "file" | "directory"; path: string; gather: boolean } {
    if (typeof raw.view !== "string" || !["overview", "dependencies", "architecture", "change-review", "routes"].includes(raw.view)) {
        throw new Error('Error: inspect affordance requires a valid "view"');
    }
    const mode = raw.mode;
    validateInspectTaskCompatibility({
        view: raw.view as InspectTaskView,
        mode: typeof mode === "string" ? mode as "file" | "directory" | "script" : "script",
        hasAnalysis: Object.hasOwn(raw, "analysis"),
        diff: raw.diff as InspectV4Input["diff"],
        targetIsDirectory: mode === "directory",
    });
    if (mode !== "file" && mode !== "directory") throw new Error('Error: inspect view requires file or directory mode');
    if (typeof raw.path !== "string" || raw.path.length === 0) throw new Error(`Error: inspect mode "${mode}" requires "path"`);
    if (raw.gather !== undefined && typeof raw.gather !== "boolean") throw new Error('Error: inspect param "gather" must be a boolean');
    const allowed = new Set(["mode", "path", "view", "gather", "diff"]);
    const foreign = rejectForeignKeys(raw, mode, allowed);
    if (foreign) throw new Error(foreign);
    if (raw.diff !== undefined && !["unstaged", "staged", "HEAD"].includes(String(raw.diff))) throw new Error('Error: inspect param "diff" must be unstaged, staged, or HEAD');
    return { view: raw.view as InspectTaskView, mode, path: raw.path, gather: raw.gather === true };
}

function discoveryEvidence(cwd: string, sessionFilePath: string) {
    const sessionId = hashSessionFilePath(sessionFilePath);
    const canonicalWorkspaceRoot = canonicalizeWorkspaceRoot(cwd);
    return {
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        inspectionId: inspectionIdFor({ sessionId, workspaceRoot: canonicalWorkspaceRoot, resources: [] }),
        sessionId,
        workspaceRoot: cwd,
        canonicalWorkspaceRoot,
        createdAt: new Date().toISOString(),
        resources: [],
        mode: "query" as const,
    };
}

function respondDiscoveryOnly(
    text: string,
    mode: "file" | "directory",
    upstreamDetails: Record<string, unknown>,
    cwd: string,
    sessionFilePath: string,
    toolCallId: string,
    publish: PublishInspection,
) {
    const details = {
        mode,
        contentText: text,
        workspaceEvidence: discoveryEvidence(cwd, sessionFilePath),
        lineCount: text === "" ? 0 : text.split("\n").length,
        byteLength: Buffer.byteLength(text, "utf8"),
        truncated: false,
        upstreamDetails,
    } as InspectV4Result;
    return respondWithInspectDetails(details, toolCallId, publish);
}

async function executeTaskAffordance(
    raw: Record<string, unknown>,
    args: ScriptBranchArgs,
    viewRequest: ReturnType<typeof validateTaskRequest>,
) {
    const { ctx, signal, sessionFilePath, toolCallId, publish } = args;
    const absolutePath = resolve(ctx.cwd, viewRequest.path);
    const stat = await lstat(absolutePath);
    const targetIsDirectory = stat.isDirectory();
    validateInspectTaskCompatibility({
        view: viewRequest.view,
        mode: viewRequest.mode,
        hasAnalysis: false,
        diff: raw.diff as InspectV4Input["diff"],
        targetIsDirectory,
    });
    const canonicalPath = await realpath(absolutePath);
    if (viewRequest.gather) {
        const gather = await runGatherRecipe(viewRequest.view, {
            mode: viewRequest.mode,
            root: canonicalPath,
            budget: TASK_GATHER_BUDGET,
            limits: { maxDirs: 500, maxEntries: 5000, maxDepth: 25, maxFiles: 100, maxBytesPerFile: 1_000_000, maxTotalBytes: 8_000_000 },
            signal,
            ...(raw.diff ? { diffProvider: async () => {
                const changes = await runGitDiff(raw.diff as NonNullable<InspectV4Input["diff"]>, canonicalPath);
                if (changes === null) throw new Error("git diff unavailable");
                return changes.flatMap((change) => change.changedLineRanges.map((range) =>
                    `+++ b/${change.file}\n@@ -1,1 +${range.startLine},${Math.max(1, range.endLine - range.startLine + 1)} @@`,
                )).join("\n");
            } } : {}),
        });
        const text = JSON.stringify(gather, null, 2);
        return respondDiscoveryOnly(text, viewRequest.mode, { gather }, ctx.cwd, sessionFilePath, toolCallId, publish);
    }
    const task = await executeTaskView({
        view: viewRequest.view,
        mode: viewRequest.mode,
        path: canonicalPath,
        cwd: ctx.cwd,
        ...(raw.diff ? { diff: raw.diff as NonNullable<InspectV4Input["diff"]> } : {}),
        signal,
    });
    const text = `${task.text}\n\nStatus: ${task.status}; coverage: ${task.coverage}`;
    return respondDiscoveryOnly(text, viewRequest.mode, { inspectTask: task }, ctx.cwd, sessionFilePath, toolCallId, publish);
}

function parseAnalysisBag(raw: Record<string, unknown>, kind: "file" | "directory"): Partial<InspectV4Input> {
    const bag = asObject(raw.analysis ?? {});
    if (!bag) {
        throw new Error(`Error: inspect mode "${kind}" option "analysis" must be an object`);
    }
    return kind === "file" ? normalizeFileAnalysis(bag) : normalizeDirectoryAnalysis(bag);
}

interface FileOrDirectoryBranchArgs {
    raw: Record<string, unknown>;
    kind: "file" | "directory";
    ctx: ExtensionContext;
    signal: AbortSignal | undefined;
    sessionFilePath: string;
    resolveGraph: () => Promise<ContextGraph | undefined>;
    respond: InspectResponder;
}

async function attachContextGraph(
    input: InspectV4Input,
    args: FileOrDirectoryBranchArgs,
    normalized: Partial<InspectV4Input>,
): Promise<void> {
    if (!needsContextGraph(args.kind, normalized)) return;
    // getSharedContextGraphAsync can rethrow a raw native
    // tree-sitter/parser error from the graph build; every
    // downstream consumer of input.contextGraph already
    // renders a "not available" fallback when it is
    // undefined, so leave it unset here (same graceful
    // degradation as "no DI graph registered").
    try {
        input.contextGraph = await args.resolveGraph();
    } catch (e) {
        if (args.signal?.aborted) throw e;
        // leave contextGraph undefined — downstream falls back
    }
}

async function executeFileOrDirectoryBranch(args: FileOrDirectoryBranchArgs) {
    const { raw, kind, ctx, signal, sessionFilePath, respond } = args;
    const targetPath = validateFileOrDirectoryRequest(raw, kind);
    const normalized = parseAnalysisBag(raw, kind);
    const { resolveInspectV4Mode } = await import("./inspect.js");
    const resolvedMode = resolveInspectV4Mode({ path: targetPath, cwd: ctx.cwd, sessionFilePath, signal });
    if (resolvedMode !== kind) {
        throw new Error(
            `Error: inspect mode "${kind}" requires a ${kind} target (got ${resolvedMode}: ${targetPath})`,
        );
    }
    // Build input WITHOUT resolving the async contextGraph getter yet —
    // only graph-dependent options pay for the shared graph build.
    // Invalid option requests return their error above without
    // invoking the graph getter.
    const inspectInput: InspectV4Input = {
        path: targetPath,
        cwd: ctx.cwd,
        sessionFilePath,
        signal,
        ...normalized,
    };
    await attachContextGraph(inspectInput, args, normalized);
    return respond(await executeInspectV4(inspectInput));
}

/** Compatibility for an actually observed misplaced compact boolean.
 * Preserve the one canonical analysis.compact schema and branch semantics.
 */
export function prepareInspectCompactArgs(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("inspect: request must be an object");
    const input = value as Record<string, unknown>;
    if (!Object.hasOwn(input, "compact")) return input;
    function copy(o: unknown, label: string): Record<string, unknown> {
        if (!o || typeof o !== "object" || Array.isArray(o) ||
            ![Object.prototype, null].includes(Object.getPrototypeOf(o))) throw new Error("inspect: " + label + " must be plain JSON object");
        const result: Record<string, unknown> = Object.create(null);
        for (const k of Reflect.ownKeys(o)) {
            if (typeof k !== "string") throw new Error("inspect: " + label + " must contain only JSON fields");
            const d = Object.getOwnPropertyDescriptor(o,k);
            if (!d || !("value" in d) || !d.enumerable) throw new Error("inspect: " + label + " must contain only JSON fields");
            result[k] = d.value;
        }
        return result;
    }
    const out = copy(input, "request");
    if ((out.mode !== "file" && out.mode !== "directory") || Object.hasOwn(out, "view") || Object.hasOwn(out, "gather")) {
        throw new Error("inspect: compact belongs in analysis for file/directory mode only");
    }
    if (typeof out.compact !== "boolean") throw new Error("inspect: compact must be boolean");
    const analysis = Object.hasOwn(out, "analysis") ? copy(out.analysis,"analysis") : {};
    if (Object.hasOwn(analysis, "compact") && analysis.compact !== out.compact) throw new Error("inspect: conflicting compact values; use analysis.compact");
    analysis.compact = out.compact;
    out.analysis = analysis;
    delete out.compact;
    return out;
}

export function createInspectV4Tool(opts: InspectToolOptions): ToolDefinition {
    const affordances = opts.affordances === true;
    const directInputCompat = process.env.PI_SMARTREAD_DIRECT_INPUT_COMPAT !== "0";
    return {
        name: "inspect",
        label: "inspect",
        description: affordances ? INSPECT_AFFORDANCE_DESCRIPTION : INSPECT_V4_DESCRIPTION,
        parameters: (affordances ? InspectAffordanceSchema : InspectSchema) as unknown as Record<string, unknown>,
        ...(directInputCompat ? { prepareArguments: prepareInspectCompactArgs } : {}),
        async execute(
            toolCallId: string,
            params: InspectParams & Record<string, unknown>,
            signal: AbortSignal | undefined,
            _onUpdate: unknown,
            ctx: ExtensionContext,
        ) {
            // Migration errors for legacy params
            const normalizedParams = directInputCompat ? prepareInspectCompactArgs(params) : params;
            const legacyErr = legacyParamError(normalizedParams);
            if (legacyErr) throw new Error(legacyErr);

            const sessionFilePath = opts.getSessionFilePath() ?? sessionFileFromContext(ctx);
            if (typeof sessionFilePath !== "string" || sessionFilePath.length === 0) {
                throw new Error("inspect: no real session file (in-memory/ephemeral identity rejected)");
            }
            const publish = createPublisher(opts, sessionFilePath);
            const respond: InspectResponder = (details) =>
                respondWithInspectDetails(details, toolCallId, publish);
            const raw = normalizedParams as Record<string, unknown>;
            if (affordances && (raw.view !== undefined || raw.gather !== undefined)) {
                if (raw.view === undefined) throw new Error('Error: inspect "gather" requires a "view"');
                const request = validateTaskRequest(raw);
                return executeTaskAffordance(raw, { raw, ctx, signal, sessionFilePath, opts, toolCallId, publish }, request);
            }
            switch (raw.mode) {
                case "script":
                    return executeScriptBranch({ raw, ctx, signal, sessionFilePath, opts, toolCallId, publish });
                case "file":
                case "directory": {
                    const kind = raw.mode as "file" | "directory";
                    const resolveGraph = async (): Promise<ContextGraph | undefined> =>
                        typeof opts.contextGraph === "function" ? opts.contextGraph(ctx.cwd) : opts.contextGraph;
                    return executeFileOrDirectoryBranch({
                        raw, kind, ctx, signal, sessionFilePath, resolveGraph, respond,
                    });
                }
                default:
                    throw new Error(
                        'Error: inspect requires "mode" to be one of "file" | "directory" | "script"',
                    );
            }
        },
    };
}

/** @deprecated Use createInspectV4Tool. Kept for backward compat until callers update. */
export const createInspectTool = createInspectV4Tool;

/**
 * Default factory: get session file path from a ExtensionAPI + ctx.
 * The actual session file path is available on `ctx.sessionManager.getSessionFile()`.
 */
export function sessionFileFromContext(ctx: ExtensionContext): string | null {
    try {
        const sm = (ctx as { sessionManager?: { getSessionFile?: () => string | undefined } }).sessionManager;
        if (!sm || typeof sm.getSessionFile !== "function") return null;
        const p = sm.getSessionFile();
        if (typeof p !== "string" || p.length === 0) return null;
        return p;
    } catch {
        return null;
    }
}

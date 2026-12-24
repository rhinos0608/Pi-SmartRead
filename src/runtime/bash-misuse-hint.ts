/**
 * Pure bash-misuse classifier. No I/O, no exec, no file reads.
 *
 * Each detection carries a stable semantic category id (never rendered text)
 * so the result pipeline can dedupe advisories to one per category per Pi
 * session via HintDeduper.
 */

const MAX_COMMAND_LENGTH = 4000;

const SEARCH_BINARIES = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack"]);
const TEST_RUNNERS = new Set([
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "vitest",
  "node",
  "cargo",
  "go",
  "make",
  "tsc",
  "eslint",
]);
const GIT_WRITE_OK = new Set([
  "status",
  "diff",
  "commit",
  "add",
  "push",
  "pull",
  "checkout",
  "branch",
  "rebase",
  "stash",
]);
const FILE_READERS = new Set(["cat", "head", "tail"]);
/**
 * Commands whose stdout is live/remote output rather than repo file content.
 * A search binary fed by one of these is filtering command output, not
 * searching the workspace, so the search/read advice would be a false hint.
 */
const OUTPUT_PRODUCERS = new Set([
  "gh", "glab", "docker", "kubectl", "curl", "wget", "ssh",
  "jq", "echo", "printf", "sort", "uniq", "cut", "awk", "sed",
  "node", "python", "python3", "tar",
  // Process/table output and piped stdin readers filter command output;
  // a search fed by one of these is not a workspace search.
  "ps", "ls", "cat", "head", "tail",
]);

/** Stable semantic hint category ids for session-scoped dedup. */
export const BASH_HINT_IDS = {
  grepSearch: "bash.grep-search",
  semanticSymbol: "bash.semantic-symbol",
  fileRead: "bash.file-read",
  linePrintSed: "bash.line-print-sed",
  linePrintAwk: "bash.line-print-awk",
  fileFind: "bash.file-find",
  dirScan: "bash.dir-scan",
  scriptChase: "bash.script-chase",
  pythonScan: "bash.python-scan",
} as const;

export interface BashMisuseHint {
  /** Stable semantic category id; safe dedup key. Never derived from rendered text. */
  id: string;
  /** Fully formatted "\n\n[SmartRead hint] …" footer, appended verbatim. */
  text: string;
}

interface Segment {
  argv: string[];
  hadRedirection: boolean;
  pipeFromPrev: boolean;
  chainedToPrev: boolean;
}

function basename(cmd: string): string {
  const parts = cmd.split("/");
  return parts[parts.length - 1] ?? cmd;
}

function isEnvAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function isSafePatternLiteral(pattern: string): boolean {
  return pattern.length > 0 && pattern.length <= 60 && /^[\w.:/\-]+$/.test(pattern);
}

function isSafePathLiteral(path: string): boolean {
  if (path.length === 0 || path.length > 200) return false;
  if (/["\\\n\r]/.test(path)) return false;
  for (let i = 0; i < path.length; i += 1) {
    const code = path.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

function formatReadPath(file: string | undefined): string {
  if (file !== undefined && isSafePathLiteral(file)) return `"${file}"`;
  return `"src/file.ts"`;
}

function grepHint(pattern?: string): string {
  const call = pattern !== undefined && isSafePatternLiteral(pattern)
    ? `grep({ pattern: "${pattern}" })`
    : `grep({ pattern: "symbol" })`;
  return `\n\n[SmartRead hint] Use ${call} instead of shell search. grep accepts pattern or queries (not both); narrow with path/glob/literal/perQueryLimit/contextLines and use graphFilter/structural when appropriate. Use LSP for exact semantic definitions, references, types, hierarchy, or diagnostics.`;
}

function semanticSymbolHint(): string {
  return `\n\n[SmartRead hint] Use grep({ pattern: "symbol" }) for broad textual discovery or LSP({ operation: "workspaceSymbols", query: "symbol" }) for semantic workspace symbols. For exact references use LSP({ operation: "findReferences", path: "src/file.ts", position: { line: 0, character: 0 }, includeDeclaration: true }). LSP positions are 0-based; workspaceSymbols requires query and does not accept path.`;
}

/** Lex + split into pipeline segments. Returns null on fail-closed input. */
function lexSegments(command: string): Segment[] | null {
  const segments: Segment[] = [];
  let argv: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let hadRedirection = false;
  let pipeFromPrev = false;
  let chainedToPrev = false;
  let pendingPipe = false;
  let pendingChain = false;
  let tokenStarted = false;

  const pushToken = (): void => {
    if (tokenStarted) {
      argv.push(current);
      current = "";
      tokenStarted = false;
    }
  };
  const pushSegment = (): void => {
    pushToken();
    if (argv.length > 0 || hadRedirection) {
      segments.push({ argv, hadRedirection, pipeFromPrev, chainedToPrev });
    }
    argv = [];
    hadRedirection = false;
    pipeFromPrev = pendingPipe;
    chainedToPrev = pendingChain;
    pendingPipe = false;
    pendingChain = false;
  };

  const failClosed = (): null => {
    if (inSingle || inDouble || escaped) return null;
    return null;
  };

  let i = 0;
  const n = command.length;
  while (i < n) {
    const ch = command[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      i += 1;
      continue;
    }
    if (ch === "\\") {
      if (!inSingle) {
        escaped = true;
        tokenStarted = true;
        i += 1;
        continue;
      }
      current += ch;
      tokenStarted = true;
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      tokenStarted = true;
      i += 1;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      tokenStarted = true;
      i += 1;
      continue;
    }
    if (inSingle || inDouble) {
      current += ch;
      i += 1;
      continue;
    }
    // Unquoted metacharacter checks (fail-closed).
    if (ch === "`") return failClosed();
    if (ch === "$" && (command[i + 1] === "(" || command[i + 1] === "{")) return null;
    if (ch === "<" && command[i + 1] === "<") return null;
    if (ch === "|" && command[i + 1] === "|") {
      pendingPipe = false;
      pendingChain = true;
      pushSegment();
      i += 2;
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      pendingPipe = false;
      pendingChain = true;
      pushSegment();
      i += 2;
      continue;
    }
    if (ch === "|") {
      pendingPipe = true;
      pendingChain = true;
      pushSegment();
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "\n") {
      pendingPipe = false;
      pendingChain = false;
      pushSegment();
      i += 1;
      continue;
    }
    if (ch === ">") {
      // Allow fd-duplication forms like 2>&1, 1>&2, >&2.
      const rest = command.slice(i);
      const dup = rest.match(/^(\d*)>&\d+/);
      if (dup) {
        i += dup[0].length;
        continue;
      }
      hadRedirection = true;
      pushToken();
      i += command[i + 1] === ">" ? 2 : 1;
      continue;
    }
    if (ch === "<") {
      // Single < is redirection; << already rejected above.
      hadRedirection = true;
      pushToken();
      i += 1;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      pushToken();
      i += 1;
      continue;
    }
    current += ch;
    tokenStarted = true;
    i += 1;
  }
  if (inSingle || inDouble || escaped) return null;
  pushSegment();
  return segments.filter((s) => s.argv.length > 0 || s.hadRedirection);
}

function stripWrapper(argv: string[]): string[] | null {
  let tokens = [...argv];
  // Leading cd … chains are pre-stripped at the segment level by the caller;
  // here handle env assignments + prefixes + one bash -lc wrapper.
  while (tokens.length > 0 && isEnvAssignment(tokens[0]!)) tokens = tokens.slice(1);
  while (tokens.length > 0 && ["env", "time", "command"].includes(basename(tokens[0]!))) {
    tokens = tokens.slice(1);
    while (tokens.length > 0 && isEnvAssignment(tokens[0]!)) tokens = tokens.slice(1);
  }
  if (
    tokens.length >= 3 &&
    basename(tokens[0]!) === "bash" &&
    (tokens[1] === "-lc" || tokens[1] === "-c")
  ) {
    const inner = tokens.slice(2).join(" ");
    const innerSegments = lexSegments(inner);
    if (!innerSegments || innerSegments.length !== 1) return null;
    return innerSegments[0]!.argv;
  }
  if (tokens.length >= 2 && basename(tokens[0]!) === "bash" && tokens[1]!.startsWith("-")) {
    return null;
  }
  return tokens;
}

function findHint(args: string[], shellName = "find"): string {
  const nameIdx = args.indexOf("-name");
  const candidate = nameIdx >= 0 ? args[nameIdx + 1] : undefined;
  const call = candidate !== undefined && /^[A-Za-z0-9_.*?!\-[\]{}!/]+$/.test(candidate) && candidate.length <= 60
    ? `find({ pattern: "${candidate}" })`
    : `find({ pattern: "*.ts" })`;
  return `\n\n[SmartRead hint] Use ${call} instead of shell ${shellName}. find locates files and directories by glob, name fragment, or natural-language description; use grep for line-level content search.`;
}

/**
 * Transient output targets: log files and /tmp paths carry command/log
 * output, not repo content, so read-tool advice on them would be noise.
 */
function isTransientOutputTarget(file: string): boolean {
  if (basename(file).endsWith(".log")) return true;
  const normalized = file.replace(/\\/g, "/");
  return normalized === "/tmp" || normalized.startsWith("/tmp/") || normalized.startsWith("tmp/");
}

const HINT_FOOTER_PREFIX = "\n\n[SmartRead hint] ";

/** Dedicated footer terminators; must track every hint template in this file. */
const HINT_FOOTER_SUFFIXES: readonly string[] = [
  "hierarchy, or diagnostics.", // grepHint
  "does not accept path.", // semanticSymbolHint
  "line-level content search.", // findHint
  "in one call.", // scriptChase
  "file scans.", // pythonScan
  "shell file printing.", // fileRead
  "sed -n line printing.", // linePrintSed
  "awk line printing.", // linePrintAwk
  "exhaustive listing is needed.", // dirScan
];

/**
 * True only for the exact dedicated hint footers this module emits.
 * Arbitrary stdout that merely contains the "[SmartRead hint]" substring
 * (e.g. a file being displayed) is NOT a trusted already-hinted marker.
 */
export function isBashMisuseHintFooter(text: string): boolean {
  if (typeof text !== "string") return false;
  if (!text.startsWith(HINT_FOOTER_PREFIX)) return false;
  return HINT_FOOTER_SUFFIXES.some((suffix) => text.endsWith(suffix));
}
function prevSegmentOf(parsed: Segment[], seg: Segment): Segment | undefined {
  const idx = parsed.indexOf(seg);
  return idx > 0 ? parsed[idx - 1] : undefined;
}

/**
 * True when a piped search segment is filtering command output (test runners,
 * remote/CLI producers, or `git diff|show|log`-style output) instead of
 * searching workspace content. `git grep` stays a real search.
 */
function isExemptSearchProducer(prev: Segment | undefined): boolean {
  if (!prev || prev.argv.length === 0) return false;
  const exe = basename(prev.argv[0]!);
  if (TEST_RUNNERS.has(exe) || OUTPUT_PRODUCERS.has(exe)) return true;
  if (exe === "git") return prev.argv[1] !== "grep";
  return false;
}

function firstPattern(argv: string[]): string | undefined {
  for (const token of argv.slice(1)) {
    if (token.startsWith("-")) continue;
    return token;
  }
  return undefined;
}

function isDeclPattern(pattern: string): boolean {
  return /^(function|class|interface|type|def|const|fn|struct)\s+\w+/.test(pattern) ||
    /^[A-Z][A-Za-z]*[a-z][A-Za-z0-9_]*$/.test(pattern);
}

/** Backward-compatible text-only surface: fully formatted footer or null. */
export function detectBashMisuseHint(
  command: string,
  exitCode?: number,
  _output?: string,
): string | null {
  return classifyBashMisuse(command, exitCode, _output)?.text ?? null;
}

/** Id-carrying surface used by the result pipeline for session-scoped dedup. */
export function detectBashMisuseHintWithId(
  command: string,
  exitCode?: number,
  _output?: string,
): BashMisuseHint | null {
  return classifyBashMisuse(command, exitCode, _output);
}

function classifyBashMisuse(
  command: string,
  exitCode?: number,
  _output?: string,
): BashMisuseHint | null {
  void _output;
  if (exitCode === 126 || exitCode === 127) return null;
  if (command.length > MAX_COMMAND_LENGTH) return null;
  if (command.trim() === "") return null;

  const rawSegments = lexSegments(command);
  if (!rawSegments) return null;

  // Pre-strip leading `cd … &&` chains: drop leading segments that are only `cd`.
  let segments = rawSegments;
  while (
    segments.length > 1 &&
    segments[0]!.argv.length > 0 &&
    basename(segments[0]!.argv[0]!) === "cd"
  ) {
    segments = segments.slice(1).map((s, idx) =>
      idx === 0 ? { ...s, pipeFromPrev: false, chainedToPrev: false } : s,
    );
  }

  const parsed: Segment[] = [];
  for (const seg of segments) {
    if (seg.argv.length === 0) continue;
    const stripped = stripWrapper(seg.argv);
    if (stripped === null || stripped.length === 0) continue;
    parsed.push({ ...seg, argv: stripped });
  }
  if (parsed.length === 0) return null;

  const executableOf = (seg: Segment): string => basename(seg.argv[0]!);

  // Suppression + exemption pre-pass per segment.
  const live: Segment[] = [];
  for (const seg of parsed) {
    const exe = executableOf(seg);
    if (seg.hadRedirection) continue;
    if (exe === "tee" || exe === "rm") continue;
    if (exe === "sed" && seg.argv.includes("-i")) continue;
    if (exe === "git" && seg.argv[1] === "log" && seg.argv.includes("-S")) continue;
    if (TEST_RUNNERS.has(exe)) continue;
    if (exe === "git" && seg.argv[1] !== undefined && GIT_WRITE_OK.has(seg.argv[1]!)) continue;
    // Drop search segments that filter command stdout (`runner … | grep …`,
    // `gh … | grep …`, `git diff … | grep …`): that is output filtering, not
    // workspace search, so the search advice would be a false hint.
    if (SEARCH_BINARIES.has(exe) && seg.pipeFromPrev && isExemptSearchProducer(prevSegmentOf(parsed, seg))) {
      continue;
    }
    live.push(seg);
  }
  if (live.length === 0) return null;

  // Dependent pipeline/chase: 3+ dependent segments feeding discovered paths
  // into further searches (not independent `rg a && rg b`).
  if (live.length >= 3) {
    let discoveryCount = 0;
    let consumerCount = 0;
    for (let sIdx = 0; sIdx < live.length; sIdx += 1) {
      const dseg = live[sIdx]!;
      const exe = executableOf(dseg);
      const args = dseg.argv.slice(1).join(" ");
      const isDiscovery =
        SEARCH_BINARIES.has(exe) ||
        (exe === "find") ||
        (exe === "git" && dseg.argv[1] === "grep") ||
        ((exe === "ls" || exe === "tree") && /-R|--files/.test(args)) ||
        (exe === "xargs");
      const isConsumer =
        (exe === "xargs") ||
        SEARCH_BINARIES.has(exe) ||
        FILE_READERS.has(exe) ||
        (exe === "sed" && dseg.argv.includes("-n")) ||
        (exe === "awk") ||
        (dseg.pipeFromPrev && (exe === "cat" || exe === "head" || exe === "tail"));
      if (isDiscovery && (sIdx === 0 || dseg.pipeFromPrev || dseg.chainedToPrev)) discoveryCount += 1;
      if (isConsumer && (dseg.pipeFromPrev || dseg.chainedToPrev)) consumerCount += 1;
    }
    const allChained = live.slice(1).every((s) => s.pipeFromPrev || s.chainedToPrev);
    if (allChained && discoveryCount >= 1 && consumerCount >= 2) {
      return {
        id: BASH_HINT_IDS.scriptChase,
        text: `\n\n[SmartRead hint] Chain feeds discovered paths into further searches. Use inspect({ mode: "script", script: "..." }) for the dependent chase in one call.`,
      };
    }
  }

  // find -exec grep/rg OR find | xargs grep/rg.
  for (let idx = 0; idx < live.length; idx += 1) {
    const seg = live[idx]!;
    const exe = executableOf(seg);
    if (exe === "find") {
      const args = seg.argv.slice(1);
      const execIdx = args.indexOf("-exec");
      if (execIdx >= 0 && args.slice(execIdx).some((t) => SEARCH_BINARIES.has(basename(t)))) {
        return { id: BASH_HINT_IDS.grepSearch, text: grepHint(undefined) };
      }
      const next = live[idx + 1];
      if (
        next &&
        next.pipeFromPrev &&
        basename(next.argv[0]!) === "xargs" &&
        next.argv.slice(1).some((t) => SEARCH_BINARIES.has(basename(t)))
      ) {
        return { id: BASH_HINT_IDS.grepSearch, text: grepHint(undefined) };
      }
    }
  }

  for (const seg of live) {
    const exe = executableOf(seg);
    const args = seg.argv.slice(1);

    if (exe === "git" && seg.argv[1] === "grep") {
      const pattern = firstPattern(["git", ...args.slice(1)]);
      if (pattern !== undefined && isDeclPattern(pattern)) {
        return { id: BASH_HINT_IDS.semanticSymbol, text: semanticSymbolHint() };
      }
      return { id: BASH_HINT_IDS.grepSearch, text: grepHint(pattern) };
    }

    if (SEARCH_BINARIES.has(exe)) {
      const pattern = firstPattern(seg.argv);
      if (pattern !== undefined && isDeclPattern(pattern)) {
        return { id: BASH_HINT_IDS.semanticSymbol, text: semanticSymbolHint() };
      }
      return { id: BASH_HINT_IDS.grepSearch, text: grepHint(pattern) };
    }

    if ((exe === "python" || exe === "python3") && args.includes("-c")) {
      const code = args.join(" ");
      // python -c file edits/writes are not scans; the read-side advice would be wrong.
      const isWriteCode =
        code.includes(".write(") ||
        /\.write_text\s*\(/.test(code) ||
        /open\([^)]*,\s*['"][wax]/.test(code);
      if (
        !isWriteCode &&
        (code.includes("open(") ||
          code.includes("ast.parse") ||
          code.includes("rglob") ||
          (code.includes("pathlib") && code.includes("re")) ||
          (code.includes("os.walk")))
      ) {
        return {
          id: BASH_HINT_IDS.pythonScan,
          text: `\n\n[SmartRead hint] Use grep({ pattern: "symbol" }) or inspect({ mode: "file", path: "..." }) instead of python -c file scans.`,
        };
      }
      continue;
    }

    if (FILE_READERS.has(exe) && args.length > 0) {
      // Piped stdin is command output, not a file read (`cmd | head`,
      // `git diff | tail`); only direct reads get the read-tool advice.
      if (seg.pipeFromPrev) continue;
      // `tail -f` follows live output; it is not a file read.
      if (exe === "tail" && (args.includes("-f") || args.includes("--follow"))) continue;
      const file = [...args].reverse().find((t) => !t.startsWith("-"));
      if (file !== undefined) {
        // Log/tmp targets carry output, not repo content.
        if (isTransientOutputTarget(file)) continue;
        return { id: BASH_HINT_IDS.fileRead, text: `\n\n[SmartRead hint] Use read({ path: ${formatReadPath(file)} }) instead of shell file printing.` };
      }
      continue;
    }
    if (exe === "sed" && args.includes("-n")) {
      // `cmd | sed -n …` filters command output; only file-targeted sed -n is a read.
      if (seg.pipeFromPrev) continue;
      // `sed -n 's/x/y/p'` is a substitution program, not line-range printing.
      if (args.some((t) => t.startsWith("s/"))) continue;
      const file = args[args.length - 1]!;
      if (!file.startsWith("-")) {
        return { id: BASH_HINT_IDS.linePrintSed, text: `\n\n[SmartRead hint] Use read({ path: ${formatReadPath(file)}, offset: 1, limit: 50 }) instead of sed -n line printing.` };
      }
      return { id: BASH_HINT_IDS.linePrintSed, text: `\n\n[SmartRead hint] Use read({ path: "file", offset: 1, limit: 50 }) instead of sed -n line printing.` };
    }
    if (exe === "awk" && /print/.test(args.join(" "))) {
      if (seg.pipeFromPrev) continue;
      // Accumulation (`sum += $1`) is aggregation over input, not line printing.
      if (args.join(" ").includes("+=")) continue;
      const file = [...args].reverse().find((t) => !t.startsWith("-") && t !== "print" && !t.includes("{"));
      if (file !== undefined) {
        return { id: BASH_HINT_IDS.linePrintAwk, text: `\n\n[SmartRead hint] Use read({ path: ${formatReadPath(file)} }) instead of awk line printing.` };
      }
      return { id: BASH_HINT_IDS.linePrintAwk, text: `\n\n[SmartRead hint] Use read({ path: "file" }) instead of awk line printing.` };
    }

    if ((exe === "fd" || exe === "fdfind") && args.length > 0) {
      return { id: BASH_HINT_IDS.fileFind, text: findHint(args, "fd") };
    }

    if (exe === "find" && !args.includes("-delete") && (args.includes("-name") || args.includes("-type"))) {
      return { id: BASH_HINT_IDS.fileFind, text: findHint(args) };
    }

    if (
      // `-r` on ls is reverse sort, not recursion; only -R/--recursive scan.
      (exe === "ls" && (args.includes("-R") || args.includes("--recursive"))) ||
      (exe === "tree")
    ) {
      return { id: BASH_HINT_IDS.dirScan, text: `\n\n[SmartRead hint] Use inspect({ mode: "directory", path: "." }) for repo scans. Shell listing is fine when an exhaustive listing is needed.` };
    }
  }

  return null;
}

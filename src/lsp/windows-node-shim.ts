import { existsSync, readFileSync } from "node:fs";
import { win32 } from "node:path";
import { resolveLspNodeRuntime } from "./node-runtime.js";

type Launch = { command: string; args: string[] };
type ShimIO = { exists: (path: string) => boolean; read: (path: string) => string };
const defaultIo: ShimIO = { exists: existsSync, read: p => readFileSync(p, "utf8") };

/**
 * Standard npm Windows shims need a shell if executed directly. Launch their
 * actual Node entrypoint instead, preserving literal argv and owning the real
 * language server process rather than a cmd.exe wrapper.
 */
export function normalizeWindowsNodeShim(command: string, args: string[], cwd: string,
  env: NodeJS.ProcessEnv, platform = process.platform, node: string | null = resolveLspNodeRuntime(env) ?? null,
  io: ShimIO = defaultIo): Launch {
  const original = { command, args };
  if (platform !== "win32") return original;
  const ext = win32.extname(command).toLowerCase();
  if (ext && ext !== ".cmd" && ext !== ".bat") return original;
  const pathEntry = Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] ?? "";
  const explicit = win32.isAbsolute(command) || command.includes("/") || command.includes("\\");
  const bases = explicit ? [win32.resolve(cwd, command)] :
    pathEntry.split(";").filter(Boolean).map(dir => win32.join(dir.replace(/^"|"$/g, ""), command));
  let shim: string | undefined;
  for (const base of bases) {
    if (ext) {
      if (io.exists(base)) { shim = base; break; }
      continue;
    }
    if (io.exists(base + ".exe") || io.exists(base + ".com")) return original;
    if (io.exists(base + ".cmd")) { shim = base + ".cmd"; break; }
    if (io.exists(base + ".bat")) { shim = base + ".bat"; break; }
  }
  if (!shim) return original;
  try {
    const content = io.read(shim);
    // Recognize npm cmd-shim's standard dp0/_prog assignment and final invocation,
    // not arbitrary batch programs or shell expressions.
    if (content.length > 16384 || !/^SET dp0=%~dp0\r?$/mi.test(content) ||
        !/SET "_prog=node"/i.test(content)) return original;
    const match = /"%_prog%"\s+"%dp0%[\\/]([^"\r\n]+\.(?:mjs|cjs|js))"\s+%\*\s*$/mi.exec(content);
    if (!match || !match[1] || /%/.test(match[1])) return original;
    const script = win32.resolve(win32.dirname(shim), match[1]);
    if (!io.exists(script) || !node) return original;
    return { command: node, args: [script, ...args] };
  } catch { return original; }
}

import { accessSync, constants, statSync } from "node:fs";
import { posix, win32 } from "node:path";

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch { return false; }
}

/**
 * Pi may be a compiled Bun executable, not a Node interpreter. Running an
 * .mjs broker or npm's JS shim through that executable relaunches Pi.
 * Prefer the actual current Node interpreter when identifiable; otherwise
 * resolve the first executable Node on the inherited absolute PATH.
 */
export function resolveLspNodeRuntime(
  env: NodeJS.ProcessEnv,
  execPath = process.execPath,
  platform = process.platform,
  isBun = Boolean(process.versions.bun),
  executable: (path: string) => boolean = isExecutable,
): string | undefined {
  const windows = platform === "win32";
  const paths = windows ? win32 : posix;
  const leaf = paths.basename(execPath);
  const name = windows ? leaf.toLowerCase() : leaf;
  const expected = windows ? ["node.exe"] : ["node", "nodejs"];
  if (!isBun && paths.isAbsolute(execPath) && expected.includes(name) && executable(execPath)) return execPath;
  const pathEntry = windows
    ? Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] ?? ""
    : env.PATH ?? "";
  for (const entry of pathEntry.split(windows ? ";" : ":")) {
    const dir = windows ? entry.replace(/^"|"$/g, "") : entry;
    // Never search the current workspace implicitly via an empty/relative entry.
    if (!paths.isAbsolute(dir)) continue;
    for (const binary of expected) {
      const candidate = paths.join(dir, binary);
      if (executable(candidate)) return candidate;
    }
  }
  return undefined;
}

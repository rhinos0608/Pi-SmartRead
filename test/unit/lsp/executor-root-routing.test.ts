/**
 * Root routing for strict path-bearing LSP requests.
 *
 * Public Pi `LSP` calls from a parent session root (for example a home
 * directory) must find a nested Rust Cargo root for read-only document ops,
 * while explicit workspaces, paths outside the session scope, symlink
 * escapes, and unrelated languages retain their existing behavior.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { executeLspOperation, type ExecutorConnection, type ExecutorDeps } from "../../../src/lsp/lsp-executor.js";
import type { PreparedDocumentReceipt } from "../../../src/lsp/lsp-document-store.js";

const cleanupRoots: string[] = [];

function tempRoot(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanupRoots.push(dir);
  return dir;
}

function writeRustCrate(parent: string, name = "rust-workspace"): { crateRoot: string; mainFile: string } {
  const crateRoot = join(parent, name);
  mkdirSync(join(crateRoot, "src"), { recursive: true });
  writeFileSync(join(crateRoot, "Cargo.toml"), "[package]\nname = \"routing-fixture\"\nversion = \"0.1.0\"\nedition = \"2021\"\n");
  const mainFile = join(crateRoot, "src", "main.rs");
  writeFileSync(mainFile, "fn add(a: i32, b: i32) -> i32 {\n    a + b\n}\n\nfn main() {\n    println!(\"{}\", add(40, 2));\n}\n");
  return { crateRoot, mainFile };
}

function writeTypeScriptPackage(parent: string, name = "web"): { file: string } {
  const pkgRoot = join(parent, name);
  mkdirSync(join(pkgRoot, "src"), { recursive: true });
  writeFileSync(join(pkgRoot, "package.json"), "{\"name\":\"routing-web\"}\n");
  const file = join(pkgRoot, "src", "index.ts");
  writeFileSync(file, "export function add(a: number, b: number): number { return a + b; }\n");
  return { file };
}

function receipt(canonicalPath: string, projectRoot: string): PreparedDocumentReceipt {
  return {
    canonicalPath,
    uri: `file://${canonicalPath}`,
    version: 1,
    textHash: "test-hash",
    mutationGeneration: 1,
    submissionStamp: 1,
    syncConfig: { openClose: true, change: "full" },
    connectionId: "routing-conn",
    transportId: "routing-transport",
    storeId: "routing-store",
    stateId: "routing-state",
    descriptorId: "routing-server",
    projectRoot,
    positionEncoding: "utf-8",
  };
}

function documentSymbolsResult() {
  return [{
    name: "add",
    kind: 12,
    range: { start: { line: 0, character: 0 }, end: { line: 2, character: 1 } },
    selectionRange: { start: { line: 0, character: 3 }, end: { line: 0, character: 6 } },
  }];
}

function fakeConnection(args: {
  languageId: string;
  projectRoot?: string;
  symbols?: unknown;
  onPrepare?: (filePath: string) => void;
}): ExecutorConnection {
  const languageIds = [args.languageId];
  return {
    descriptorId: "routing-server",
    name: "routing-server",
    languageId: args.languageId,
    languageIds,
    ...(args.projectRoot !== undefined ? { projectRoot: args.projectRoot } : {}),
    getNegotiatedEncoding: () => "utf-8",
    getCapabilityRegistry: () => ({ can: () => true }),
    prepareDocument: async (filePath?: string) => {
      const resolved = filePath ?? "";
      args.onPrepare?.(resolved);
      return receipt(resolved, args.projectRoot ?? resolved);
    },
    request: async () => (args.symbols === undefined ? documentSymbolsResult() : args.symbols),
  };
}

function managerRecordingRoots(conn: ExecutorConnection): { roots: string[]; getManager: ExecutorDeps["getManager"] } {
  const roots: string[] = [];
  return {
    roots,
    getManager: (root: string) => {
      roots.push(root);
      return { getServer: async () => conn };
    },
  };
}

async function runDocumentSymbols(args: {
  cwd: string;
  path?: string;
  workspace?: string;
  languageId?: string;
  operation?: string;
  projectRoot?: string;
  extra?: Record<string, unknown>;
}) {
  let preparedPath = "";
  const conn = fakeConnection({
    languageId: args.languageId ?? "rust",
    ...(args.projectRoot !== undefined ? { projectRoot: args.projectRoot } : {}),
    onPrepare: (filePath) => { preparedPath = filePath; },
  });
  const manager = managerRecordingRoots(conn);
  const env = await executeLspOperation(
    {
      operation: args.operation ?? "documentSymbols",
      ...(args.path !== undefined ? { path: args.path } : {}),
      ...(args.workspace !== undefined ? { workspace: args.workspace } : {}),
      ...args.extra,
    } as never,
    { cwd: args.cwd, getManager: manager.getManager },
  );
  return { env, preparedPath, managerRoots: manager.roots };
}

afterEach(() => {
  for (const dir of cleanupRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("strict LSP root routing for nested Rust Cargo projects", () => {
  it("retargets path-bearing Rust documentSymbols from the parent session root to the nested Cargo root", async () => {
    const sessionRoot = tempRoot("lsp-rust-parent-");
    const { crateRoot, mainFile } = writeRustCrate(sessionRoot);
    const { env, preparedPath, managerRoots } = await runDocumentSymbols({
      cwd: sessionRoot,
      path: "rust-workspace/src/main.rs",
    });

    expect(env.status).toBe("ok");
    expect(managerRoots).toEqual([crateRoot]);
    expect(preparedPath).toBe(mainFile);
    expect(env.server?.projectRoot).toBe(crateRoot);
    expect(env.server?.descriptorId).toBe("routing-server");
    expect(env.server?.languageId).toBe("rust");
    expect(Array.isArray(env.result)).toBe(true);
  });

  it("keeps an explicit parent workspace authoritative even when the path contains a nested Cargo marker", async () => {
    const sessionRoot = tempRoot("lsp-rust-explicit-parent-");
    const { mainFile } = writeRustCrate(sessionRoot);
    const { env, preparedPath, managerRoots } = await runDocumentSymbols({
      cwd: sessionRoot,
      workspace: sessionRoot,
      path: "rust-workspace/src/main.rs",
    });

    expect(env.status).toBe("ok");
    expect(managerRoots).toEqual([resolve(sessionRoot)]);
    expect(preparedPath).toBe(mainFile);
  });

  it("uses an explicit nested Rust workspace with a relative path", async () => {
    const sessionRoot = tempRoot("lsp-rust-explicit-nested-");
    const { crateRoot, mainFile } = writeRustCrate(sessionRoot);
    const { env, preparedPath, managerRoots } = await runDocumentSymbols({
      cwd: sessionRoot,
      workspace: crateRoot,
      path: "src/main.rs",
    });

    expect(env.status).toBe("ok");
    expect(managerRoots).toEqual([resolve(crateRoot)]);
    expect(preparedPath).toBe(mainFile);
  });

  it("keeps the session root when a Rust path has no Cargo marker", async () => {
    const sessionRoot = tempRoot("lsp-rust-no-marker-");
    mkdirSync(join(sessionRoot, "plain", "src"), { recursive: true });
    const mainFile = join(sessionRoot, "plain", "src", "main.rs");
    writeFileSync(mainFile, "fn main() {}\n");
    const { env, preparedPath, managerRoots } = await runDocumentSymbols({
      cwd: sessionRoot,
      path: "plain/src/main.rs",
    });

    expect(env.status).toBe("ok");
    expect(managerRoots).toEqual([resolve(sessionRoot)]);
    expect(preparedPath).toBe(mainFile);
  });

  it("does not derive a root from a path outside the session scope", async () => {
    const sessionRoot = tempRoot("lsp-rust-inside-scope-");
    const outsideRoot = tempRoot("lsp-rust-outside-scope-");
    const { mainFile: outsideFile } = writeRustCrate(outsideRoot);
    const { env, preparedPath, managerRoots } = await runDocumentSymbols({
      cwd: sessionRoot,
      path: outsideFile,
    });

    expect(env.status).toBe("ok");
    expect(managerRoots).toEqual([resolve(sessionRoot)]);
    expect(preparedPath).toBe(outsideFile);
  });

  it("does not derive a root from a relative path escaping the session root", async () => {
    const sessionParent = tempRoot("lsp-rust-escape-parent-");
    const sessionRoot = join(sessionParent, "session");
    mkdirSync(sessionRoot, { recursive: true });
    const { crateRoot, mainFile } = writeRustCrate(sessionParent, "outside-crate");
    const relativeEscape = join("..", "outside-crate", "src", "main.rs");
    const { env, preparedPath, managerRoots } = await runDocumentSymbols({
      cwd: sessionRoot,
      path: relativeEscape,
    });

    expect(env.status).toBe("ok");
    expect(managerRoots).toEqual([resolve(sessionRoot)]);
    expect(preparedPath).toBe(mainFile);
    expect(crateRoot).not.toBe(sessionRoot);
  });

  it("does not follow a symlink escaping the session root to derive a Rust root", async () => {
    if (process.platform === "win32") return;
    const sessionRoot = tempRoot("lsp-rust-symlink-session-");
    const outsideRoot = tempRoot("lsp-rust-symlink-outside-");
    writeRustCrate(outsideRoot, "outside-crate");
    symlinkSync(join(outsideRoot, "outside-crate"), join(sessionRoot, "escape"), "dir");
    const { env, managerRoots } = await runDocumentSymbols({
      cwd: sessionRoot,
      path: "escape/src/main.rs",
    });

    expect(env.status).toBe("ok");
    expect(managerRoots).toEqual([resolve(sessionRoot)]);
  });

  it("resolves a symlinked in-scope Cargo path to its canonical nested root and path", async () => {
    if (process.platform === "win32") return;
    const sessionRoot = tempRoot("lsp-rust-symlink-inside-");
    const { crateRoot, mainFile } = writeRustCrate(sessionRoot);
    symlinkSync(crateRoot, join(sessionRoot, "alias"), "dir");
    const { env, preparedPath, managerRoots } = await runDocumentSymbols({
      cwd: sessionRoot,
      path: "alias/src/main.rs",
    });

    expect(env.status).toBe("ok");
    expect(managerRoots).toEqual([crateRoot]);
    expect(preparedPath).toBe(mainFile);
  });

  it("retargets implicit TypeScript reads to the nearest nested package root", async () => {
    const sessionRoot = tempRoot("lsp-ts-parent-");
    const { file } = writeTypeScriptPackage(sessionRoot);
    const packageRoot = join(sessionRoot, "web");
    const { env, preparedPath, managerRoots } = await runDocumentSymbols({
      cwd: sessionRoot,
      path: "web/src/index.ts",
      languageId: "typescript",
    });

    expect(env.status).toBe("ok");
    expect(managerRoots).toEqual([packageRoot]);
    expect(preparedPath).toBe(file);
    expect(env.server?.projectRoot).toBe(packageRoot);
  });

  it("keeps the package cwd as the root for TypeScript files under nested src", async () => {
    const sessionRoot = tempRoot("lsp-ts-package-cwd-");
    const { file } = writeTypeScriptPackage(sessionRoot, "package");
    const packageRoot = join(sessionRoot, "package");
    const { env, managerRoots } = await runDocumentSymbols({
      cwd: packageRoot,
      path: "src/index.ts",
      languageId: "typescript",
    });

    expect(env.status).toBe("ok");
    expect(managerRoots).toEqual([packageRoot]);
    expect(env.server?.projectRoot).toBe(packageRoot);
    expect(file).toBe(join(packageRoot, "src", "index.ts"));
  });

  it("does not treat an unrelated ancestor marker as a project root", async () => {
    const parentRoot = tempRoot("lsp-ts-unrelated-ancestor-");
    writeFileSync(join(parentRoot, "package.json"), "{}\n");
    const sessionRoot = join(parentRoot, "workspace");
    const containingDirectory = join(sessionRoot, "src");
    mkdirSync(containingDirectory, { recursive: true });
    const file = join(containingDirectory, "index.ts");
    writeFileSync(file, "export const value = 1;\\n");
    const { env, preparedPath, managerRoots } = await runDocumentSymbols({
      cwd: sessionRoot,
      path: "src/index.ts",
      languageId: "typescript",
    });

    expect(env.status).toBe("ok");
    expect(managerRoots).toEqual([containingDirectory]);
    expect(preparedPath).toBe(file);
  });

  it("retargets implicit JavaScript reads to the nearest nested package root", async () => {
    const sessionRoot = tempRoot("lsp-js-parent-");
    const packageRoot = join(sessionRoot, "web");
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(join(packageRoot, "package.json"), "{}\n");
    const file = join(packageRoot, "index.js");
    writeFileSync(file, "export const value = 1;\n");
    const { env, preparedPath, managerRoots } = await runDocumentSymbols({
      cwd: sessionRoot,
      path: "web/index.js",
      languageId: "javascript",
    });

    expect(env.status).toBe("ok");
    expect(managerRoots).toEqual([packageRoot]);
    expect(preparedPath).toBe(file);
  });

  it("keeps Rust hierarchy preparation on the caller root for pathless follow-up continuity", async () => {
    const sessionRoot = tempRoot("lsp-rust-hierarchy-prep-");
    writeRustCrate(sessionRoot);
    const { managerRoots } = await runDocumentSymbols({
      cwd: sessionRoot,
      path: "rust-workspace/src/main.rs",
      languageId: "rust",
      operation: "prepareCallHierarchy",
      extra: { position: { line: 0, character: 0 } },
    });

    expect(managerRoots).toEqual([resolve(sessionRoot)]);
  });

  it("keeps TypeScript hierarchy preparation on the current root for safe pathless followups", async () => {
    const sessionRoot = tempRoot("lsp-ts-hierarchy-prep-");
    writeTypeScriptPackage(sessionRoot);
    const { managerRoots } = await runDocumentSymbols({
      cwd: sessionRoot,
      path: "web/src/index.ts",
      languageId: "typescript",
      operation: "prepareCallHierarchy",
      extra: { position: { line: 0, character: 0 } },
    });

    expect(managerRoots).toEqual([resolve(sessionRoot)]);
  });

  it("does not spawn for pathless TypeScript hierarchy followups carrying a nested item URI", async () => {
    const sessionRoot = tempRoot("lsp-ts-hierarchy-pathless-");
    const { file } = writeTypeScriptPackage(sessionRoot);
    const acquire = vi.fn(async () => { throw new Error("pathless hierarchy followups must not spawn"); });
    const getServer = vi.fn(async () => { throw new Error("pathless hierarchy followups must not acquire"); });
    const env = await executeLspOperation(
      { operation: "incomingCalls", item: { name: "add", uri: `file://${file}` } },
      { cwd: sessionRoot, acquire, getManager: () => ({ getServer }) },
    );

    expect(env.status).toBe("unavailable");
    expect(acquire).not.toHaveBeenCalled();
    expect(getServer).not.toHaveBeenCalled();
  });

  it("keeps an explicit TypeScript workspace authoritative over a nested package", async () => {
    const sessionRoot = tempRoot("lsp-ts-explicit-parent-");
    const { file } = writeTypeScriptPackage(sessionRoot);
    const { env, preparedPath, managerRoots } = await runDocumentSymbols({
      cwd: sessionRoot,
      workspace: sessionRoot,
      path: "web/src/index.ts",
      languageId: "typescript",
    });

    expect(env.status).toBe("ok");
    expect(managerRoots).toEqual([resolve(sessionRoot)]);
    expect(preparedPath).toBe(file);
  });

  it("uses the nested Python project for implicit reads", async () => {
    const sessionRoot = tempRoot("lsp-python-parent-");
    const projectRoot = join(sessionRoot, "service");
    mkdirSync(projectRoot, { recursive: true });
    writeFileSync(join(projectRoot, "pyproject.toml"), "[project]\nname = \"fixture\"\n");
    const file = join(projectRoot, "app.py");
    writeFileSync(file, "def value(): return 1\n");
    const { env, preparedPath, managerRoots } = await runDocumentSymbols({
      cwd: sessionRoot,
      path: "service/app.py",
      languageId: "python",
    });

    expect(env.status).toBe("ok");
    expect(managerRoots).toEqual([resolve(projectRoot)]);
    expect(preparedPath).toBe(file);
  });

  it("uses the standalone file's containing directory when TypeScript has no project marker", async () => {
    const sessionRoot = tempRoot("lsp-ts-standalone-");
    const containingDirectory = join(sessionRoot, "scratch");
    mkdirSync(containingDirectory, { recursive: true });
    const file = join(containingDirectory, "index.ts");
    writeFileSync(file, "export const value = 1;\n");
    const { env, preparedPath, managerRoots } = await runDocumentSymbols({
      cwd: sessionRoot,
      path: "scratch/index.ts",
      languageId: "typescript",
    });

    expect(env.status).toBe("ok");
    expect(managerRoots).toEqual([containingDirectory]);
    expect(preparedPath).toBe(file);
  });

  it("does not change proposal/action routing semantics (rename keeps the session root)", async () => {
    const sessionRoot = tempRoot("lsp-rust-rename-");
    writeRustCrate(sessionRoot);
    const { managerRoots } = await runDocumentSymbols({
      cwd: sessionRoot,
      path: "rust-workspace/src/main.rs",
      operation: "rename",
      extra: { position: { line: 0, character: 3 }, newName: "plus" },
    });

    expect(managerRoots).toEqual([resolve(sessionRoot)]);
  });

  it("keeps pathless workspaceSymbols on the session root without guessing a nested Cargo root", async () => {
    const sessionRoot = tempRoot("lsp-rust-pathless-");
    writeRustCrate(sessionRoot);
    const workspaceSymbol = vi.fn(async () => []);
    const getServer = vi.fn(async () => { throw new Error("pathless workspaceSymbols must not acquire a path server"); });
    const getManager = vi.fn(() => ({ getServer, workspaceSymbol }));

    const env = await executeLspOperation(
      { operation: "workspaceSymbols", query: "add" },
      { cwd: sessionRoot, getManager },
    );

    expect(getManager).toHaveBeenCalledWith(resolve(sessionRoot));
    expect(getServer).not.toHaveBeenCalled();
    expect(workspaceSymbol).toHaveBeenCalledWith("add");
    expect(env.status).toBe("empty");
    expect(env.server?.projectRoot).toBe(resolve(sessionRoot));
  });
});

it("routes C++ include fragments with fallback flags and explains unmapped text", async () => {
  const cwd = tempRoot("lsp-fragment-");
  const acquire = vi.fn(async () => null);
  const deps = { cwd, acquire };
  await executeLspOperation({ operation: "documentSymbols", path: "engine/metal/src/engine/loop.inc" }, deps);
  expect(acquire).toHaveBeenCalledWith(expect.any(String), "cpp", expect.objectContaining({
    initializationOptions: { fallbackFlags: ["-xc++"] },
  }));
  const shader = await executeLspOperation({ operation: "documentSymbols", path: "notes.txt" }, deps);
  expect(shader.error?.code).toBe("unmapped-file");
  expect(acquire).toHaveBeenCalledTimes(1);
});

it("routes historical Pi source types without treating all .txt files as CMake", async () => {
  const cwd = tempRoot("lsp-routing-");
  const { detectLanguageId } = await import("../../../src/language-intelligence/language-intelligence-runtime.js");
  const { detectLanguageFromExtension } = await import("../../../src/lsp/lsp-types.js");
  for (const [file, language] of Object.entries({
    "a.cjs": "javascript", "a.mjs": "javascript", "a.js": "javascript", "a.ts": "typescript",
    "a.cpp": "cpp", "a.hpp": "cpp", "engine/metal/src/loop.inc": "cpp",
    "a.metal": "metal", "CMakeLists.txt": "cmake", "module.cmake": "cmake", "a.txt": null,
    "a.py": "python", "a.rs": "rust",
  })) {
    expect(detectLanguageId(join(cwd, file)), file).toBe(language);
    expect(detectLanguageFromExtension(join(cwd, file)), file).toBe(language);
  }
});

describe("external installed package routing", () => {
  it.each(["pi", "@scope/pi"])("routes absolute JS hover to %s and preserves explicit scope", async name => {
    const cwd = tempRoot("lsp-home-");
    const pkg = join(tempRoot("lsp-global-"), "node_modules", name);
    mkdirSync(join(pkg, "dist"), { recursive: true });
    const path = join(pkg, "dist", "index.js");
    writeFileSync(path, "export const value = 1;");
    const args = { cwd, path, operation: "hover", languageId: "javascript",
      extra: { position: { line: 0, character: 14 } } };
    expect((await runDocumentSymbols(args)).managerRoots).toEqual([cwd]);
    writeFileSync(join(pkg, "package.json"), "{}");
    expect((await runDocumentSymbols(args)).managerRoots).toEqual([pkg]);
    expect((await runDocumentSymbols({ ...args, workspace: cwd })).managerRoots).toEqual([cwd]);
    const acquire = vi.fn(async () => null);
    await executeLspOperation({ operation: "hover", path, position: { line: 0, character: 14 } }, { cwd, acquire });
    expect(acquire).toHaveBeenCalledWith(pkg, "javascript", expect.objectContaining({ knownFilePath: path, allowInstall: false }));
  });
});

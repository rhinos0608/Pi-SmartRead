import { describe, expect, it } from "vitest";
import { resolveLspNodeRuntime } from "../../../src/lsp/node-runtime.js";

describe("LSP Node runtime", () => {
  it("keeps the real current Node interpreter", () => {
    expect(resolveLspNodeRuntime({ PATH: "/external/bin" }, "/actual/bin/node", "darwin", false, () => true))
      .toBe("/actual/bin/node");
  });

  it("uses the first executable absolute PATH Node for a compiled Pi-Bolt host", () => {
    const actual = "/opt/homebrew/bin/node";
    const checks: string[] = [];
    const resolver = (path: string) => { checks.push(path); return path === actual; };
    expect(resolveLspNodeRuntime({ PATH: ":relative:/missing/bin:/opt/homebrew/bin:/other" },
      "/Users/me/.pi/bolt/pi", "darwin", true, resolver)).toBe(actual);
    expect(checks).not.toContain("/Users/me/.pi/bolt/pi");
    expect(checks.every(path => path.startsWith("/"))).toBe(true);
  });

  it("resolves case-insensitive Windows Path with literal spaces, never the Pi executable", () => {
    const actual = "C:\\Program Files\\nodejs\\node.exe";
    const checks: string[] = [];
    expect(resolveLspNodeRuntime({ Path: ';"C:\\Program Files\\nodejs";relative' },
      "C:\\Users\\Admin\\.pi\\pi-bolt.exe", "win32", true, path => {
        checks.push(path); return path === actual;
      })).toBe(actual);
    expect(checks).toEqual([actual]);
  });

  it("does not choose Bun or fall back to Pi when Node is absent", () => {
    expect(resolveLspNodeRuntime({ PATH: "/bin" }, "/bin/bun", "darwin", true, () => false)).toBeUndefined();
    expect(resolveLspNodeRuntime({ PATH: "" }, "/bin/node", "darwin", true, () => true)).toBeUndefined();
  });
});

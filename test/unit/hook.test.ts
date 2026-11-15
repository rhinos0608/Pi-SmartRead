/**
 * Tests for the SmartRead hook system.
 *
 * Covers:
 *   - wrapBuiltinReadTool: enrichment wrapping preserves read behavior
 *   - registerSessionHooks: event subscriptions at startup
 *   - Contextual enrichment appends annotations to read results
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { createExtendedReadTool, registerSessionHooks, resetSessionState } from "../../src/hook.js";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";

// ── Helpers ───────────────────────────────────────────────────────

function makeMockContext(cwd: string): ExtensionToolContext {
  return { cwd, tools: [], executeTool: async () => { throw new Error("unavailable in test"); } } as unknown as ExtensionToolContext;
}

function makeMockAPI(): {
  api: ExtensionAPI;
  handlers: Record<string, (...args: unknown[]) => unknown>;
} {
  const handlers: Record<string, (...args: unknown[]) => unknown> = {};
  const api = {
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      handlers[event] = handler;
    },
    registerTool: () => {},
  } as unknown as ExtensionAPI;
  return { api, handlers };
}

describe("createExtendedReadTool", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "hook-wbr-test-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns a ToolDefinition with name 'read'", () => {
    const tool = createExtendedReadTool();
    expect(tool.name).toBe("read");
    expect(typeof tool.execute).toBe("function");
  });

  it("delegates to the underlying read tool", async () => {
    writeFileSync(join(tmpDir, "hello.ts"), "export const x = 1;\n");

    const tool = createExtendedReadTool();
    const result = await tool.execute(
      "cid-1",
      { path: "hello.ts" },
      undefined,
      undefined,
      makeMockContext(tmpDir),
    );

    expect(result).toBeDefined();
    const content = result as { content: { type: string; text: string }[] };
    expect(content?.content?.[0]?.text).toContain("export const x = 1");
  });

  it("anchors reads from selector-based line windows using absolute line numbers", async () => {
    writeFileSync(join(tmpDir, "hello.ts"), "one\ntwo\nthree\n");

    const tool = createExtendedReadTool();
    const result = await tool.execute(
      "cid-selector",
      { path: "hello.ts:2-3" },
      undefined,
      undefined,
      makeMockContext(tmpDir),
    );

    const text = (result as { content: { text: string }[] }).content[0]?.text ?? "";
    expect(text).toMatch(/^2[a-z]{2}\|two/m);
    expect(text).toMatch(/^3[a-z]{2}\|three/m);
  });

  it("respects raw reads without injecting anchors or context", async () => {
    writeFileSync(join(tmpDir, "hello.ts"), "one\ntwo\nthree\n");

    const tool = createExtendedReadTool();
    const result = await tool.execute(
      "cid-raw",
      { path: "hello.ts:raw" },
      undefined,
      undefined,
      makeMockContext(tmpDir),
    );

    const text = (result as { content: { text: string }[] }).content[0]?.text ?? "";
    expect(text).toContain("one\ntwo\nthree");
    expect(text).not.toMatch(/^\d+[a-z]{0,2}\|/m);
    expect(text).not.toContain("🔍 Context for");
  });

  it("preserves read metadata (name, label, description)", () => {
    const tool = createExtendedReadTool();
    expect(tool.name).toBe("read");
    expect(tool.label).toBeDefined();
    expect(tool.description).toContain("Read already-known source content with strong workspace evidence");
    expect(tool.description).toContain("Use grep to discover files/text");
    expect(tool.description).toContain("LSP for definitions/references");
  });

  it("does not reuse session git cache for nested project reads", async () => {
    const outer = realpathSync(tmpDir);
    writeFileSync(join(outer, "package.json"), '{"name":"outer-project"}\n');
    const nested = join(outer, "nested");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "package.json"), '{"name":"nested-project"}\n');
    writeFileSync(join(nested, "nested.ts"), "export const nested = true;\n");
    execFileSync("git", ["init"], { cwd: nested, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: nested, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "test"], { cwd: nested, stdio: "ignore" });
    execFileSync("git", ["add", "."], { cwd: nested, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "nested project commit"], { cwd: nested, stdio: "ignore" });

    const { api, handlers } = makeMockAPI();
    registerSessionHooks(api);
    await handlers.session_start!({ type: "session_start", reason: "startup" }, makeMockContext(outer));

    const result = await createExtendedReadTool().execute(
      "nested-cache",
      { path: "nested/nested.ts" },
      undefined,
      undefined,
      makeMockContext(outer),
    );
    const text = (result as { content: { type: string; text: string }[] }).content[0]?.text ?? "";
    expect(text).toContain("Recent commits:");
    expect(text).toContain("nested project commit");
  });

  it("enriches reads with contextual annotations for source files", async () => {
    // Create a minimal repo-like structure with import relationships
    writeFileSync(join(tmpDir, "package.json"), '{"name":"hook-read-fixture"}\n');
    mkdirSync(join(tmpDir, "src"), { recursive: true });
    writeFileSync(
      join(tmpDir, "src", "a.ts"),
      'import { b } from "./b";\n\nexport function a() { return b(); }\n',
    );
    writeFileSync(
      join(tmpDir, "src", "b.ts"),
      'import { c } from "./c";\n\nexport function b() { return c(); }\n',
    );
    writeFileSync(
      join(tmpDir, "src", "c.ts"),
      "export function c() { return 42; }\n",
    );

    const tool = createExtendedReadTool();

    // Read src/a.ts — should get enrichment showing it imports b.ts
    const result = await tool.execute(
      "cid-1",
      { path: "src/a.ts" },
      undefined,
      undefined,
      makeMockContext(tmpDir),
    );

    const text = (result as { content: { text: string }[] }).content[0]?.text;
    expect(text).toContain("export function a()");
    // Context annotations should be appended
    expect(text).toContain("🔍 Context for");
    expect(text).toContain("Nearby:");
    expect(text).toContain("src/b.ts");
  });
});

describe("registerSessionHooks", () => {
  beforeEach(() => {
    resetSessionState();
  });
  it("subscribes to session_start, before_agent_start, and session_shutdown", () => {
    const { api, handlers } = makeMockAPI();

    registerSessionHooks(api);

    expect(handlers.session_start).toBeDefined();
    expect(handlers.before_agent_start).toBeDefined();
    expect(handlers.session_shutdown).toBeDefined();
  });

  it("session_start handler fires on startup reason and triggers map generation", async () => {
    const { api, handlers } = makeMockAPI();

    registerSessionHooks(api);

    // Simulate session_start with reason=startup
    await handlers.session_start!(
      { type: "session_start", reason: "startup" },
      makeMockContext(process.cwd()),
    );

    // Map generation should be pending in the module cache
    // (We can't easily inspect the module-level cache, but we verify no crash)
    // The handler should not throw
  });

  it("session_start handler does nothing for non-startup reasons", async () => {
    const { api, handlers } = makeMockAPI();

    registerHooksWithSpy(api, handlers);

    // Simulate session_start with reason=reload
    await handlers.session_start!(
      { type: "session_start", reason: "reload" },
      makeMockContext(process.cwd()),
    );
    // Should not throw — no-op path
  });

  it("before_agent_start sets stable sections on every run without returning systemPrompt", async () => {
    const { api, handlers } = makeMockAPI();
    registerSessionHooks(api);

    const projectDir = mkdtempSync(join(tmpdir(), "hook-map-test-"));
    writeFileSync(join(projectDir, "package.json"), '{"name":"hook-map-test"}\n');
    writeFileSync(join(projectDir, "index.ts"), "export const ready = true;\n");

    try {
      // First trigger session_start to prime the cache with a deliberately
      // tiny project. Using the whole checkout makes this latency-bound test
      // race the 750ms production startup budget under full-suite load.
      await handlers.session_start!(
        { type: "session_start", reason: "startup" },
        makeMockContext(projectDir),
      );

      // session_start does not await map generation, and before_agent_start
      // waits at most 750ms for it. On a slow runner the first call can miss
      // the map, so call again until the cached map is ready.
      let sections: Record<string, string> = {};
      const deadline = Date.now() + 12_000;
      do {
        sections = {};
        const result = await handlers.before_agent_start!(
          {
            type: "before_agent_start",
            systemPrompt: "You are a helpful agent.",
            prompt: "hi",
            systemPromptOptions: { sections },
          },
          makeMockContext(projectDir),
        );
        // No forced systemPrompt replacement on the sections path
        expect(result).toBeUndefined();
      } while (sections["smartread_repo_map"] === undefined && Date.now() < deadline);

      // Repo map section is set; the tool guide is no longer injected here
      expect(sections["smartread_repo_map"]).toContain("index.ts");
      expect(Object.values(sections).join("\n")).not.toContain("SmartRead Tool Guide");
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  }, 15_000);

  it("before_agent_start sets sections on every run (no first-run-only gate)", async () => {
    const { api, handlers } = makeMockAPI();
    registerSessionHooks(api);

    // Tiny isolated project so map + git generation settles well within the
    // 750ms production startup budget deterministically (the whole checkout
    // races the budget under full-suite load). Per E1-B/E3 sections are
    // stable once resolved: a section may appear on a later run if still
    // pending, but must never change content or disappear.
    const projectDir = mkdtempSync(join(tmpdir(), "hook-sections-stable-"));
    writeFileSync(join(projectDir, "package.json"), '{"name":"hook-sections-stable"}\n');
    writeFileSync(join(projectDir, "index.ts"), "export const ready = true;\n");
    execFileSync("git", ["init"], { cwd: projectDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: projectDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "test"], { cwd: projectDir, stdio: "ignore" });
    execFileSync("git", ["add", "."], { cwd: projectDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: projectDir, stdio: "ignore" });

    try {
      // Prime cache
      await handlers.session_start!(
        { type: "session_start", reason: "startup" },
        makeMockContext(projectDir),
      );

      const runSections = async (): Promise<Record<string, string>> => {
        const sections: Record<string, string> = {};
        const result = await handlers.before_agent_start!(
          {
            type: "before_agent_start",
            systemPrompt: "You are a helpful agent.",
            prompt: "hi",
            systemPromptOptions: { sections },
          },
          makeMockContext(projectDir),
        );
        expect(result).toBeUndefined();
        return sections;
      };

      // First call sets sections without returning a replacement
      let settled = await runSections();

      // Later runs may only ADD a section whose generation was still pending;
      // a section already present must never change or disappear. Slow runners
      // (Windows git) can need several runs, so poll until both sections exist.
      const deadline = Date.now() + 12_000;
      while (
        (settled["smartread_repo_map"] === undefined || settled["smartread_git_context"] === undefined)
        && Date.now() < deadline
      ) {
        const next = await runSections();
        for (const key of Object.keys(settled)) {
          expect(next[key]).toBe(settled[key]);
        }
        settled = next;
      }
      expect(settled["smartread_repo_map"]).toContain("index.ts");
      expect(settled["smartread_git_context"]).toBeDefined();

      // Once generation has settled, a further run must reproduce the
      // sections exactly (stable for the rest of the session).
      expect(await runSections()).toEqual(settled);
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  }, 20_000);

  it("before_agent_start falls back to one-time systemPrompt on hosts without sections", async () => {
    const { api, handlers } = makeMockAPI();
    registerSessionHooks(api);

    // Prime cache
    await handlers.session_start!(
      { type: "session_start", reason: "startup" },
      makeMockContext(process.cwd()),
    );

    // Legacy host: no systemPromptOptions on the event. First run appends
    // map/git/microagents but never the tool guide.
    const first = (await handlers.before_agent_start!(
      { type: "before_agent_start", systemPrompt: "You are a helpful agent.", prompt: "hi" },
      makeMockContext(process.cwd()),
    )) as { systemPrompt?: string } | undefined;
    expect(first?.systemPrompt).toContain("You are a helpful agent.");
    expect(first?.systemPrompt).not.toContain("SmartRead Tool Guide");

    // Second run returns undefined (already injected)
    const second = await handlers.before_agent_start!(
      { type: "before_agent_start", systemPrompt: "You are a helpful agent.", prompt: "hi" },
      makeMockContext(process.cwd()),
    );
    expect(second).toBeUndefined();
  });

  it("session_shutdown resets injection flag so the legacy fallback injects again", async () => {
    const { api, handlers } = makeMockAPI();
    registerSessionHooks(api);

    // Prime and inject
    await handlers.session_start!(
      { type: "session_start", reason: "startup" },
      makeMockContext(process.cwd()),
    );
    await handlers.before_agent_start!(
      { type: "before_agent_start", systemPrompt: "You are a helpful agent.", prompt: "hi" },
      makeMockContext(process.cwd()),
    );

    // Shutdown
    await handlers.session_shutdown!(
      { type: "session_shutdown", reason: "quit" },
      makeMockContext(process.cwd()),
    );

    // Next before_agent_start should inject again
    const result = await handlers.before_agent_start!(
      { type: "before_agent_start", systemPrompt: "You are a helpful agent.", prompt: "hi" },
      makeMockContext(process.cwd()),
    );
    expect(result as { systemPrompt?: string } | undefined).toBeDefined();
  });
});

// ── Helper to observe handler registration ────────────────────────

function registerHooksWithSpy(
  _api: ExtensionAPI,
  handlers: Record<string, (...args: unknown[]) => unknown>,
): void {
  const spyApi = {
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      handlers[event] = handler;
    },
  } as unknown as ExtensionAPI;
  registerSessionHooks(spyApi);
}

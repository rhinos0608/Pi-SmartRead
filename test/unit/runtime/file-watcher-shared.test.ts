import { it, expect } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const original = fs.watch;
fs.watch = (...args) => {
  const handle = original(...args);
  process.send("open");
  handle.on("close", () => process.connected && process.send("close"));
  return handle;
};
syncBuiltinESMExports();
delete process.env.VITEST;
delete process.env.FILE_WATCHER_MODE;
const { startWatching } = await import("./src/runtime/file-watcher.ts");
const stop = startWatching(process.argv[1], paths => process.send(paths), { debounceMs: 30 });
process.on("message", () => { stop(); process.disconnect(); });
`;

it.skipIf(process.platform !== "darwin")("shares native events and recovers after owner death", async () => {
  const root = mkdtempSync(join(tmpdir(), "smartread-watch-"));
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "build"));
  const children = Array.from({ length: 3 }, () => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, root], {
      env: { ...process.env, NODE_ENV: "development" },
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const state = { child, opened: false, active: false, paths: [] as string[] };
    child.on("message", msg => {
      if (Array.isArray(msg)) state.paths.push(...msg);
      if (msg === "open") state.opened = state.active = true;
      if (msg === "close") state.active = false;
    });
    return state;
  });
  try {
    await expect.poll(() => children.every(c => c.opened) && children.filter(c => c.active).length === 1,
      { timeout: 5000 }).toBe(true);
    writeFileSync(join(root, "build", "ignored.ts"), "ignored");
    writeFileSync(join(root, "src", "one.ts"), "one");
    await expect.poll(() => children.every(c => c.paths.includes("src/one.ts"))).toBe(true);
    const owner = children.find(c => c.active)!;
    owner.child.kill("SIGKILL");
    const remaining = children.filter(c => c !== owner);
    await expect.poll(() => remaining.filter(c => c.active).length).toBe(1);
    writeFileSync(join(root, "src", "two.ts"), "two");
    await expect.poll(() => remaining.every(c => c.paths.includes("src/two.ts"))).toBe(true);
    expect(children.flatMap(c => c.paths)).not.toContain("build/ignored.ts");
    for (const c of remaining) c.child.send("stop");
    await expect.poll(() => remaining.every(c => c.child.exitCode === 0)).toBe(true);
  } finally {
    for (const c of children) if (c.child.connected) c.child.kill();
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);

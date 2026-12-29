import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

// Mirror only the child-process lifecycle used by LSPConnection. Disconnecting
// this socket must never signal the language server owned by the broker.
export class SharedTransport extends EventEmitter {
  readonly stderr = null;
  readonly signalCode = null;
  exitCode: number | null = null;
  get stdout() { return this.stdin; }
  constructor(readonly stdin: Socket) {
    super();
    stdin.once("close", () => {
      this.exitCode = 0;
      this.emit("exit");
    });
  }
  kill(_signal?: string) { this.stdin.destroy(); }
  unref() { this.stdin.unref(); }
}

export async function connectBroker(script: string, key: string, command: string, args: string[],
  cwd: string, env: NodeJS.ProcessEnv, cancelled: () => boolean, nodeRuntime: string): Promise<SharedTransport> {
  const windows = process.platform === "win32";
  const dir = "/tmp/pi-lsp-" + process.getuid?.();
  if (!windows) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw Error("Unsafe socket directory");
  }
  const endpoint = windows ? String.raw`\\.\pipe\pi-lsp-${key}` : dir + "/" + key + ".sock";
  let launched: ReturnType<typeof spawn> | undefined;
  let failedPolls = 0;
  for (let attempt = 0; attempt < 100 && !cancelled(); attempt++) {
    const prior = windows ? undefined : lstatSync(endpoint, { throwIfNoEntry: false });
    const socket = createConnection(endpoint);
    try {
      await once(socket, "connect");
      if (cancelled()) {
        socket.destroy();
        break;
      }
      return new SharedTransport(socket);
    } catch (error) {
      socket.destroy();
      const code = (error as NodeJS.ErrnoException).code;
      if (!["ENOENT", "ECONNREFUSED", "EPIPE", "EBUSY"].includes(code ?? "")) throw error;
      // If our broker process exits unsuccessfully before binding, another
      // few socket polls allow a concurrent valid broker to win the race.
      // Do not spin for the entire 4-second window or launch more doomed
      // processes. A normal zero exit can be the EADDRINUSE loser.
      if (launched && ((typeof launched.exitCode === "number" && launched.exitCode !== 0) || launched.signalCode != null)) {
        if (++failedPolls >= 3) throw Error("Shared LSP broker exited before listening");
      }
      if (attempt % 25 === 0 && !cancelled()) {
        if (code === "ECONNREFUSED" && prior?.isSocket() &&
            lstatSync(endpoint, { throwIfNoEntry: false })?.ino === prior.ino) {
          try { unlinkSync(endpoint); } catch { /* another client removed the stale socket */ }
        }
        const child = spawn(nodeRuntime, [script, endpoint, command, ...args],
          { detached: true, stdio: "ignore", cwd, env });
        launched = child;
        failedPolls = 0;
        child.unref();
        await once(child, "spawn");
      }
      await delay(40);
    }
  }
  throw Error("Cannot connect to shared LSP");
}

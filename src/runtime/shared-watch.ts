import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { isAbsolute, normalize, sep } from "node:path";

type Publish = (paths: string[]) => void;
type Subscribe = (publish: Publish) => () => void;

// One socket per physical workspace. Binding elects the owner even when Pi
// starts several children simultaneously. Never listen on a network port.
export function sharedWatch(root: string, receive: Publish, subscribe: Subscribe): () => void {
  let endpoint: string;
  try {
    const dir = "/tmp/pi-smartread-" + process.getuid!();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const info = lstatSync(dir);
    if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o077)) {
      throw new Error("unsafe socket directory");
    }
    endpoint = dir + "/" + createHash("sha256").update(realpathSync(root)).digest("hex").slice(0, 40) + ".sock";
  } catch {
    return subscribe(receive);
  }

  const peers = new Set<Socket>();
  let server: Server | undefined;
  let client: Socket | undefined;
  let stopped = false;
  let retries = 0;
  let timer: NodeJS.Timeout | undefined;

  function publish(paths: string[]) {
    if (stopped) return;
    if (peers.size) {
      const data = JSON.stringify(paths) + "\n";
      for (const peer of peers) {
        if (peer.writableLength > 4_194_304) peer.destroy();
        else peer.write(data);
      }
    }
    receive(paths);
  }

  // Cover startup and owner handoff until the new owner confirms readiness.
  let local: (() => void) | undefined = subscribe(publish);

  function elect() {
    if (stopped) return;
    const candidate = createServer(peer => {
      if (stopped) return void peer.destroy();
      peers.add(peer);
      peer.unref();
      peer.on("error", () => peer.destroy());
      peer.once("close", () => peers.delete(peer));
      peer.write("[]\n");
      peer.resume();
    });
    candidate.once("error", (error: NodeJS.ErrnoException) => {
      if (stopped || error.code !== "EADDRINUSE") return;
      follow();
    });
    candidate.listen(endpoint, () => {
      if (stopped) candidate.close();
      else server = candidate;
    });
    candidate.unref();
  }

  function follow() {
    let inode: number | undefined;
    try { inode = lstatSync(endpoint).ino; } catch { /* owner exiting */ }
    const socket = client = createConnection(endpoint);
    socket.unref();
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let end: number;
      while (!stopped && (end = buffer.indexOf("\n")) >= 0) {
        let paths: unknown;
        try { paths = JSON.parse(buffer.slice(0, end)); }
        catch { return void socket.destroy(); }
        buffer = buffer.slice(end + 1);
        if (!Array.isArray(paths) || !paths.every(p =>
          typeof p === "string" && p && !isAbsolute(p) && !p.split(sep).includes("..") && normalize(p) === p
        )) return void socket.destroy();
        retries = 0;
        local?.();
        local = undefined;
        if (paths.length) receive(paths);
      }
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (stopped || error.code !== "ECONNREFUSED") return;
      // SIGKILL can leave a stale socket. Avoid removing a replacement.
      try {
        const stat = lstatSync(endpoint);
        if (stat.isSocket() && stat.ino === inode) unlinkSync(endpoint);
      } catch { /* another follower recovered it */ }
    });
    socket.once("close", () => {
      if (stopped) return;
      local ??= subscribe(publish);
      if (++retries <= 5) timer = setTimeout(elect, 25 * retries + Math.random() * 50).unref();
    });
  }

  elect();
  return () => {
    stopped = true;
    clearTimeout(timer);
    server?.close();
    client?.destroy();
    for (const peer of peers) peer.destroy();
    local?.();
  };
}

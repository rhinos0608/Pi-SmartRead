import { realpathSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { LSPConnection } from "../../../src/lsp/lsp-connection.js";

// Each connection opens an independent broker socket. The server returns its
// real pid so in-process manager deduplication cannot satisfy this test.
const fixture = String.raw`
let buf = "", text, opens = 0, cancelled = [];
function send(msg) {
  const body = JSON.stringify({ jsonrpc:"2.0", ...msg });
  process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body);
}
process.stdin.setEncoding("utf8").on("data", chunk => {
  buf += chunk;
  while (buf.includes("\r\n\r\n")) {
    const start = buf.indexOf("\r\n\r\n") + 4;
    const end = start + Number(buf.match(/Length: (\d+)/)[1]);
    if (buf.length < end) break;
    const {id, method, params} = JSON.parse(buf.slice(start,end));
    buf = buf.slice(end);
    if (method === "initialize") send({ id, result: { capabilities: { textDocumentSync: 1 } } });
    if (method === "shutdown") send({ id, result: null });
    if (method === "exit") process.exit();
    if (method === "textDocument/didOpen" || method === "textDocument/didChange") {
      const doc = params.textDocument;
      if (doc.text !== undefined) opens++;
      text = doc.text ?? params.contentChanges[0].text;
      send({method:"textDocument/publishDiagnostics", params:{uri:doc.uri,version:doc.version,
        diagnostics:[{message:text,severity:1,range:{start:{line:0,character:0},end:{line:0,character:1}}}]}});
    }
    if (method === "$/cancelRequest") cancelled.push(params.id);
    if (method === "reload") {
      const stale = {id:"old",method:"textDocument/definition"};
      const live = {id:"active",method:"textDocument/hover"};
      send({id:10,method:"client/registerCapability",params:{registrations:[stale,live]}});
      send({id:11,method:"client/unregisterCapability",params:{unregisterations:[stale]}});
      send({id,result:true});
    }
    if (method === "state") send({id,result:{pid:process.pid,brokerPid:process.ppid,text,opens,cancelled}});
    if (method === "delay") setTimeout(() => send({id,result:cancelled.includes(id) ? "cancelled" : params}),150);
  }
});
`;

type FixtureState = { pid: number; brokerPid: number; text: string; opens: number; cancelled: number[] };
function fixtureState(client: LSPConnection, seen: Set<number>): Promise<FixtureState> {
  return (client.request("state", {}) as Promise<FixtureState>).then(state => {
    seen.add(state.pid);
    seen.add(state.brokerPid);
    return state;
  });
}

async function retireFixtures(root: string, seen: Set<number>) {
  // The broker deliberately stays alive for 1.5 seconds after its final
  // socket closes. Its cwd (and the server cwd) pins the workspace directory
  // on Windows. Wait for those exact processes, not a blanket sleep or kill.
  await vi.waitFor(() => {
    for (const pid of seen) expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  }, { timeout: 6000 });
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

it("shares disk snapshots, routes colliding IDs and splits before edits", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-shared-")));
  const file = join(root, "main.txt");
  writeFileSync(file, "disk");
  const a = new LSPConnection(), b = new LSPConnection();
  const seen = new Set<number>();
  vi.stubEnv("PI_LSP_SHARED", "1");
  try {
    await Promise.all([a,b].map(c => c.start(process.execPath, ["-e", fixture], root, { sharingKey: root })));
    await a.openFile(file);
    await vi.waitFor(() => expect(a.getDiagnostics(file)[0]?.message).toBe("disk"));
    await b.openFile(file);
    await vi.waitFor(() => expect(b.getDiagnostics(file)[0]?.message).toBe("disk"));
    const state = (c:LSPConnection) => fixtureState(c, seen);
    const initial = await state(a);
    expect(await state(b)).toEqual(initial);
    expect(initial).toMatchObject({ opens:1, text:"disk" });
    const controller = new AbortController();
    const abort = expect(a.request("delay", "a", {signal:controller.signal})).rejects.toMatchObject({name:"AbortError"});
    const other = b.request("delay", "b");
    await new Promise(resolve => setTimeout(resolve, 35));
    controller.abort();
    await abort;
    expect(await other).toBe("b");
    expect((await state(b)).cancelled).toHaveLength(1);
    await a.didChange(file, "private");
    expect((await state(a)).pid).not.toBe(initial.pid);
    expect((await state(a)).text).toBe("private");
    expect(a.getDiagnostics(file)[0]?.message).toBe("private");
    expect(b.getDiagnostics(file)[0]?.message).toBe("disk");
    await a.shutdown();
    expect(await state(b)).toMatchObject({pid:initial.pid,text:"disk"});
  } finally {
    await Promise.all([a.shutdown(),b.shutdown()]);
    vi.unstubAllEnvs();
    await retireFixtures(root, seen);
  }
}, 15000);

it("keeps a survivor live and isolates an unsaved first open and a different configuration", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-lsp-owner-")));
  const file = join(root, "main.txt");
  writeFileSync(file, "disk");
  const first = new LSPConnection(), survivor = new LSPConnection();
  const dirty = new LSPConnection(), different = new LSPConnection();
  const clients = [first, survivor, dirty, different];
  const seen = new Set<number>();
  const state = (c: LSPConnection) => fixtureState(c, seen);
  vi.stubEnv("PI_LSP_SHARED", "1");
  try {
    for (const c of clients) {
      await c.start(process.execPath, ["-e", fixture], root, { sharingKey: c === different ? root + "-other" : root });
    }
    await first.openFile(file);
    await survivor.openFile(file);
    const original = await state(first);
    await first.shutdown();
    expect(await state(survivor)).toEqual(original);
    expect((await state(different)).pid).not.toBe(original.pid);
    await dirty.prepareDocument(file, "unsaved");
    expect((await state(dirty)).text).toBe("unsaved");
    expect((await state(dirty)).pid).not.toBe(original.pid);
    expect(await state(survivor)).toEqual(original);
  } finally {
    await Promise.all(clients.map(c => c.shutdown()));
    vi.unstubAllEnvs();
    await retireFixtures(root, seen);
  }
}, 15000);

it("replays only active registrations after reloads and releases the last server", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-lsp-reload-")));
  const first = new LSPConnection(), late = new LSPConnection();
  const seen = new Set<number>();
  vi.stubEnv("PI_LSP_SHARED", "1");
  try {
    await first.start(process.execPath, ["-e", fixture], root, { sharingKey: root });
    for (let n = 0; n < 20; n++) await first.request("reload", {});
    const frames = vi.spyOn(late as unknown as { handleServerRequest(msg: unknown): void }, "handleServerRequest");
    await late.start(process.execPath, ["-e", fixture], root, { sharingKey: root });
    const { pid } = await fixtureState(late, seen);
    expect(frames).toHaveBeenCalledTimes(1);
    expect(late.getCapabilityRegistry()?.liveDynamicFeatures()).toEqual(new Set(["hover"]));
    await first.shutdown();
    expect(await late.request("state", {})).toMatchObject({ pid });
    await late.shutdown();
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" })), { timeout: 5000 });
  } finally {
    await Promise.all([first.shutdown(), late.shutdown()]);
    vi.unstubAllEnvs();
    await retireFixtures(root, seen);
  }
}, 15000);


it("releases the broker and forcibly retires a backend that ignores shutdown", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-lsp-stubborn-")));
  const client = new LSPConnection();
  const seen = new Set<number>();
  vi.stubEnv("PI_LSP_SHARED", "1");
  try {
    const ignoresShutdown = fixture.replace(
      'if (method === "shutdown") send({ id, result: null });',
      'if (method === "shutdown") {}',
    );
    await client.start(process.execPath, ["-e", ignoresShutdown], root, { sharingKey: root });
    await fixtureState(client, seen);
  } finally {
    await client.shutdown();
    vi.unstubAllEnvs();
    await retireFixtures(root, seen);
  }
}, 15000);

it("stops polling promptly when the broker interpreter exits unsuccessfully", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-lsp-failed-broker-")));
  const script = join(root, "failed.mjs");
  writeFileSync(script, "process.exit(9);");
  const { connectBroker } = await import("../../../src/lsp/shared-transport.js");
  const { randomUUID } = await import("node:crypto");
  try {
    const start = performance.now();
    await expect(connectBroker(script, randomUUID(), process.execPath, [], root, process.env,
      () => false, process.execPath)).rejects.toThrow("Shared LSP broker exited before listening");
    expect(performance.now() - start).toBeLessThan(3500);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}, 6000);

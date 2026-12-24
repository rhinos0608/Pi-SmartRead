// Standalone workspace broker. Pi clients attach directly over a local socket.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const [, , endpoint, command, ...args] = process.argv;

function send(stream, msg) {
  if (!stream.writable) return;
  const body = JSON.stringify({ jsonrpc: "2.0", ...msg });
  stream.write("Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body);
}

function frames(stream, accept, fail) {
  let buffer = Buffer.alloc(0);
  stream.on("data", chunk => {
    try {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > 50 * 1024 ** 2) return fail();
      for (;;) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        const match = /^Content-Length:\s*(\d+)/im.exec(buffer.toString("ascii", 0, end));
        if (!match) return fail();
        const next = end + 4 + Number(match[1]);
        if (buffer.length < next) return;
        const msg = JSON.parse(buffer.toString("utf8", end + 4, next));
        buffer = buffer.subarray(next);
        accept(msg);
      }
    } catch { fail(); }
  });
}

let shared;
let sequence = 0;
class Backend {
  clients = new Set();
  pending = new Map();
  documents = new Map();
  registrations = new Map();
  queue = [];

  constructor(init) {
    const child = this.child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"] });
    const fail = () => {
      for (const client of this.clients) client.socket.destroy();
      for (const { client, id } of this.pending.values())
        client.send({ id, error: { code: -32603, message: "Language server exited" } });
      this.pending.clear();
      this.stop();
    };
    child.on("error", fail).on("exit", fail);
    child.stdin.on("error", fail);
    frames(child.stdout, msg => this.receive(msg), fail);
    this.write({ ...init, id: 0, params: { ...init.params, processId: process.pid } });
  }

  write(msg) { send(this.child.stdin, msg); }

  attach(client, initial) {
    this.clients.add(client);
    client.backend = this;
    if (initial) {
      client.initId = client.init.id;
      if (this.ready) this.welcome(client);
    }
  }

  welcome(client) {
    if (client.initId !== undefined) {
      client.send({ ...this.ready, id: client.initId });
      delete client.initId;
    }
  }

  receive(msg) {
    if (!msg.method) {
      if (msg.id === -1 && this.stopping) {
        this.write({ method: "exit" });
        this.child.stdin.end();
        return;
      }
      if (msg.id === 0) {
        this.ready = msg;
        for (const client of this.clients) this.welcome(client);
        if (msg.error) return;
        this.write({ method: "initialized", params: {} });
        for (const frame of this.queue) this.write(frame);
        this.queue = [];
        return;
      }
      const request = this.pending.get(msg.id);
      if (!request) return;
      this.pending.delete(msg.id);
      request.client.requests.delete(request.id);
      request.client.send({ ...msg, id: request.id });
      if (!this.clients.size) this.stop();
      return;
    }
    if (msg.method === "textDocument/publishDiagnostics") {
      const doc = this.documents.get(msg.params.uri);
      if (doc && this === shared && msg.params.version != null && msg.params.version !== doc.doc.version) return;
      if (doc) doc.diagnostics = msg;
      for (const client of this.clients)
        if (client.docs.has(msg.params.uri) || this !== shared) client.send(msg);
      return;
    }
    if (msg.id === undefined) {
      for (const client of this.clients) client.send(msg);
      return;
    }
    const registration = ["client/registerCapability", "client/unregisterCapability"].includes(msg.method);
    // Late joiners need only live capabilities. Keeping the entire event
    // history retains every watcher glob and selector across project reloads.
    if (registration) {
      const adding = msg.method === "client/registerCapability";
      const entries = adding ? msg.params?.registrations :
        (msg.params?.unregisterations ?? msg.params?.unregistrations);
      if (Array.isArray(entries)) for (const entry of entries) {
        if (typeof entry?.id !== "string") continue;
        if (adding) this.registrations.set(entry.id, entry);
        else this.registrations.delete(entry.id);
      }
    }
    const broadcast = registration || msg.method === "window/workDoneProgress/create" ||
      msg.method === "workspace/diagnostic/refresh";
    if (msg.method === "workspace/applyEdit" && this.clients.size !== 1) {
      this.write({ id: msg.id, result: { applied: false, failureReason: "Ambiguous session" } });
      return;
    }
    let first = true;
    for (const client of this.clients) {
      const id = "server-" + ++sequence;
      if (first) client.callbacks.set(id, { backend: this, id: msg.id });
      client.send({ ...msg, id });
      first = false;
      if (!broadcast) break;
    }
  }

  forward(msg) {
    if (this.ready) this.write(msg);
    else this.queue.push(msg);
  }

  closeDoc(client, uri) {
    if (![...this.clients].some(other => other !== client && other.docs.has(uri))) {
      this.documents.delete(uri);
      this.forward({ method: "textDocument/didClose", params: { textDocument: { uri } } });
    }
  }

  detach(client) {
    this.clients.delete(client);
    for (const uri of client.docs.keys()) this.closeDoc(client, uri);
    if (this.clients.size) return;
    if (shared === this) shared = undefined;
    if (!this.pending.size) this.stop();
    else setTimeout(() => this.stop(), 30000).unref();
  }

  stop() {
    if (this.stopping) return;
    this.stopping = true;
    if (shared === this) shared = undefined;
    const child = this.child;
    if (child.exitCode !== null || child.signalCode) return;
    this.write({ method: "shutdown", id: -1, params: {} });

    setTimeout(() => child.kill(), 1200).unref();
    setTimeout(() => child.kill("SIGKILL"), 2500).unref();
  }
}

function onDisk(doc) {
  try { return readFileSync(fileURLToPath(doc.uri), "utf8") === doc.text; }
  catch { return false; }
}

class Client {
  docs = new Map();
  requests = new Map();
  callbacks = new Map();

  constructor(socket) {
    this.socket = socket;
    socket.on("error", () => socket.destroy());
    frames(socket, msg => this.receive(msg), () => socket.destroy());
    socket.on("close", () => {
      for (const { backend, id } of this.requests.values()) {
        backend.forward({ method: "$/cancelRequest", params: { id } });
        backend.pending.delete(id);
      }
      for (const { backend, id } of this.callbacks.values())
        backend.write({ id, error: { code: -32800, message: "Client disconnected" } });
      this.backend?.detach(this);
    });
  }

  send(msg) { send(this.socket, msg); }

  // Before the first mutation all retained frames are complete didOpen
  // snapshots. Replay those before forwarding even an incremental edit.
  isolate() {
    if (this.backend !== shared) return;
    if (shared.clients.size === 1) {
      shared = undefined;
      return;
    }
    shared.detach(this);
    new Backend(this.init).attach(this, false);
    if (this.config) this.backend.forward(this.config);
    for (const frame of this.docs.values()) this.backend.forward(frame);
  }

  receive(msg) {
    const { method, id, params } = msg;
    if (method === "initialize") {
      if (this.backend) return this.socket.destroy();
      this.init = msg;
      shared ??= new Backend(msg);
      shared.attach(this, true);
      return;
    }
    if (!this.backend) return this.socket.destroy();
    if (!method) {
      const route = this.callbacks.get(id);
      this.callbacks.delete(id);
      if (route) route.backend.write({ ...msg, id: route.id });
      return;
    }
    if (method === "shutdown") return this.send({ id, result: null });
    if (method === "exit") return this.socket.end();
    if (method === "initialized") {
      if (this.backend.registrations.size) {
        this.send({ method: "client/registerCapability", id: "replay-" + ++sequence,
          params: { registrations: [...this.backend.registrations.values()] } });
      }
      return;
    }
    if (method === "$/cancelRequest") {
      const route = this.requests.get(params.id);
      if (route) {
        route.backend.forward({ ...msg, params: { id: route.id } });
        route.backend.pending.delete(route.id);
        this.requests.delete(params.id);
        if (!route.backend.clients.size && !route.backend.pending.size) route.backend.stop();
      }
      return;
    }
    if (method === "workspace/didChangeConfiguration") {
      if (this.config) this.isolate();
      this.config = msg;
      if (this.backend.configured && this.backend === shared) return;
      this.backend.configured = true;
    }
    if (method === "textDocument/didOpen") {
      const doc = params.textDocument;
      const cached = this.backend.documents.get(doc.uri);
      if (this.backend === shared && (!onDisk(doc) ||
          (cached && JSON.stringify(cached.doc) !== JSON.stringify(doc)))) this.isolate();
      this.docs.set(doc.uri, msg);
      if (this.backend.documents.has(doc.uri)) {
        if (cached?.diagnostics) this.send(cached.diagnostics);
        return;
      }
      this.backend.documents.set(doc.uri, { doc });
    }
    if (method === "textDocument/didClose") {
      this.docs.delete(params.textDocument.uri);
      this.backend.closeDoc(this, params.textDocument.uri);
      return;
    }
    if (["textDocument/didChange", "workspace/didChangeWorkspaceFolders", "workspace/executeCommand"].includes(method))
      this.isolate();
    if (id !== undefined) {
      const wireId = ++sequence;
      this.requests.set(id, { backend: this.backend, id: wireId });
      this.backend.pending.set(wireId, { client: this, id });
      this.backend.forward({ ...msg, id: wireId });
    } else this.backend.forward(msg);
  }
}

function serve() {
  let idle;
  const sockets = new Set();
  function retire() {
    idle = setTimeout(() => server.close(), 1500);
  }
  const server = createServer(socket => {
    clearTimeout(idle);
    sockets.add(socket);
    new Client(socket);
    socket.on("close", () => {
      sockets.delete(socket);
      if (!sockets.size) retire();
    });
  });
  server.on("error", error => {
    if (error.code !== "EADDRINUSE") throw error;
  });
  server.listen(endpoint, retire);
}

serve();

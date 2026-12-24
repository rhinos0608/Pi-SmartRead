import { expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { validateEmbeddingConfig } from "../../../src/config.js";
import { GEMMA2_ENDPOINT, GEMMA2_MODEL } from "../../../src/indexing/embedding-gemma2.js";
import { fetchEmbeddings } from "../../../src/indexing/embedding.js";
import { SemanticIndex } from "../../../src/indexing/semantic-index.js";
import { runSemanticChannel } from "../../../src/search/deep-search-semantic.js";
it.runIf(process.env.RUN_GEMMA2_TESTS === "1")("runs real local semantic retrieval and uses distinct index identity with network blocked", async () => {
  const root = mkdtempSync(join(tmpdir(), "smartread-gemma2-"));
  const token = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network blocked"));
  const symbol = Symbol.for("pi.local-embeddings.embeddinggemma2.worker.v2");
  const store = globalThis as any;
  vi.stubEnv("PI_SMARTREAD_EMBEDDING_PROVIDER", "local");
  vi.stubEnv("PI_SMARTREAD_EMBEDDING_BASE_URL", "https://example.invalid");
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture" }));
  const index = new SemanticIndex(root);
  try {
    const good = join(root, "auth.ts"), bad = join(root, "colors.ts");
    writeFileSync(good, "export function verifySessionToken(token: string) { if (!token) throw new Error('missing credentials'); return token.length > 20; }");
    writeFileSync(bad, "export function hexToRGB(color: string) { return color.slice(1).match(/../g); }");
    const cfg = validateEmbeddingConfig(root)!;
    expect(cfg.baseUrl).toBe(GEMMA2_ENDPOINT);
    expect(cfg.model).toBe(GEMMA2_MODEL);
    await index.initialize();
    expect(store[symbol]?.size ?? 0).toBe(0);
    const dense = await fetchEmbeddings({ ...cfg, inputs: ["<|image|> token parser", "validate session credentials"], inputTypes: ["document", "query"] });
    expect(dense.vectors).toHaveLength(2);
    expect(dense.vectors[0]).toHaveLength(768);
    expect(Math.hypot(...dense.vectors[0]!)).toBeCloseTo(1, 5);
    const pooled = process.env.PI_EMBED_POOL !== "0" && existsSync(join(homedir(), ".pi/local-embeddings/pool-v1/worker.mjs"));
    expect(store[symbol]?.size ?? 0).toBe(pooled ? 0 : 1);
    const result = await runSemanticChannel("check whether login credentials are valid", root, [good, bad], 2, undefined, {cwd: root} as any);
    expect(result.candidates[0]?.file).toBe("auth.ts");
    expect(result.candidates[0]?.snippet).toContain("semantic=");
    mkdirSync(join(root, ".pi-smartread"), {recursive: true});
    const prior = ["0000000000000001", "0000000000000002"].map(s => join(root, ".pi-smartread", "semantic-index-" + s + ".db"));
    for (const p of prior) writeFileSync(p, "old HTTP index");
    await index.updateIndex();
    expect(prior.every(p => existsSync(p))).toBe(true);
    expect(index.getStats().dimension).toBe(768);
    expect((await index.search("validate credentials", { topK: 2 }))[0]?.filePath).toBe("auth.ts");
    expect(token).not.toHaveBeenCalled();
    // A local endpoint+revision produces a different persistent namespace than HTTP.
    const remote = new SemanticIndex(root, { config: { baseUrl: "http://localhost:1234/v1", model: "text-embedding-embeddinggemma-300m" } });
    expect((index as any).fingerprint).not.toBe((remote as any).fingerprint);
    expect((index as any).dbPath).toContain("semantic-local-index-");
    const localDbPath = (index as any).dbPath;
    expect(existsSync(localDbPath)).toBe(true);
    (remote as any).gcStaleIndexFiles();
    expect(existsSync(localDbPath)).toBe(true);
    remote.dispose();
  } finally {
    index.dispose(); token.mockRestore(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

it("supports explicit HTTP embeddings using a loopback-only mock server", async () => {
  const { createServer } = await import("node:http");
  const root = mkdtempSync(join(tmpdir(), "smartread-http-"));
  let received: any;
  const server = createServer(async (req, res) => {
    const body: Buffer[] = [];
    for await (const c of req) body.push(c);
    received = { path: req.url, body: JSON.parse(Buffer.concat(body).toString()) };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ embedding: [1, 0, 0] }] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    vi.stubEnv("PI_SMARTREAD_EMBEDDING_PROVIDER", "http");
    vi.stubEnv("PI_SMARTREAD_EMBEDDING_BASE_URL", "http://127.0.0.1:" + (server.address() as any).port + "/v1");
    vi.stubEnv("PI_SMARTREAD_EMBEDDING_MODEL", "mock");
    const config = validateEmbeddingConfig(root)!;
    const result = await fetchEmbeddings({ ...config, inputs: ["abc"] });
    expect(result.vectors).toEqual([[1, 0, 0]]);
    expect(received).toEqual({ path: "/v1/embeddings", body: { model: "mock", input: ["abc"] } });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    vi.unstubAllEnvs(); rmSync(root, {recursive:true,force:true});
  }
});

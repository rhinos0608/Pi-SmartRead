import { homedir } from "node:os";
import { resolve } from "node:path";

export const GEMMA2_REVISION = "daa72c51243991dfcaf9f9137d2c573d8f7790c0";
export const GEMMA2_MODEL = "embeddinggemma-2-q8@" + GEMMA2_REVISION + ":code-v2:768";
export const GEMMA2_PATH = resolve(homedir(), ".pi/local-embeddings/embeddinggemma-2-q8");
// This endpoint identity is non-network: it travels through existing cache/index
// fingerprints and the embedding request boundary, never through fetch().
export const GEMMA2_ENDPOINT = "onnx-local:" + GEMMA2_PATH;
const key = JSON.stringify([GEMMA2_PATH, "q8", GEMMA2_REVISION]);
type Runtime = { model: any; tokenizer: any };
const symbol = Symbol.for("pi.local-embeddings.embeddinggemma2.v1");
const registry = () => {
  const global = globalThis as unknown as Record<symbol, Map<string, Promise<Runtime>>>;
  return global[symbol] ??= new Map();
};
async function runtime(): Promise<Runtime> {
  const map = registry();
  const existing = map.get(key);
  if (existing) return existing;
  const pending = (async () => {
    const { AutoConfig, AutoModel, AutoTokenizer } = await import("@huggingface/transformers");
    const config = await AutoConfig.from_pretrained(GEMMA2_PATH, { local_files_only: true });
    Object.assign(config, { vision_config: null, audio_config: null });
    const tokenizer = await AutoTokenizer.from_pretrained(GEMMA2_PATH, { local_files_only: true });
    const model = await AutoModel.from_pretrained(GEMMA2_PATH, {
      config, device: "cpu", dtype: "q8", local_files_only: true,
      session_options: { intraOpNumThreads: 4, interOpNumThreads: 1 },
    });
    return { model, tokenizer };
  })();
  map.set(key, pending);
  try { return await pending; }
  catch (error) { if (map.get(key) === pending) map.delete(key); throw error; }
}
const queueSymbol = Symbol.for("pi.local-embeddings.embeddinggemma2.queue.v1");
function getQueue() {
  const g = globalThis as unknown as Record<symbol, { tail: Promise<unknown> }>;
  return g[queueSymbol] ??= { tail: Promise.resolve() };
}
/** Local inference has no HTTP timeout; each bounded ONNX batch runs to
 * completion. The shared queue advances on failure and yields between batches,
 * so Atlas requests are not starved by a long SmartRead index operation. */
export async function embedGemma2(inputs: string[]): Promise<number[][]> {
  if (!inputs.length) return [];
  const vectors: number[][] = [];
  for (let i = 0; i < inputs.length; i += 4) {
    const batch = inputs.slice(i, i + 4).map(text => text.replace(/<\|(image|video|audio)\|>/g, "< |$1| >"));
    const queue = getQueue();
    const task = queue.tail.catch(() => undefined).then(async () => {
      const { model, tokenizer } = await runtime();
      const tokens = await tokenizer(batch, { padding: true, truncation: true, max_length: 2048 });
      const output = await model(tokens);
      const tensor = output.sentence_embedding;
      if (!tensor || tensor.dims.length !== 2 || tensor.dims[0] !== batch.length || tensor.dims[1] !== 768) {
        throw new Error("EmbeddingGemma 2 returned invalid sentence_embedding shape");
      }
      const rows: number[][] = [];
      for (let j = 0; j < batch.length; j++) {
        const vector = Array.from(tensor.data.slice(j * 768, (j + 1) * 768)) as number[];
        const norm = Math.hypot(...vector);
        if (!Number.isFinite(norm) || norm <= 0) throw new Error("Invalid EmbeddingGemma 2 vector");
        rows.push(vector.map(x => x / norm));
      }
      return rows;
    });
    queue.tail = task;
    vectors.push(...await task);
  }
  return vectors;
}

/** Render-only compaction of identical, already-rendered lexical/regex context rows.
 * No filesystem, hit ranking, query selection, evidence, or source reinterpretation. */
import type { GrepHit } from "./grep-cascade.js";

interface Row { readonly line: number; readonly text: string; readonly key: string }
/** Only native lexical/regex numbered snippets. Do not parse AST/symbol/semantic,
 * BM25 indexed bodies, mixed provenance, malformed or ambiguous row formats. */
function numberedRows(hit: GrepHit): Row[] | undefined {
    if (!hit.snippet || !hit.file || !hit.relFile || !hit.engines.length || !hit.engines.every(e=>e==="lexical"||e==="regex")) return;
    const rows: Row[]=[];
    for (const text of hit.snippet.split("\n")) {
        const match=/^ {4} *([1-9][0-9]*) \| [^\n]*$/.exec(text);
        if (!match) return;
        const line=Number(match[1]);
        if (!Number.isSafeInteger(line) || line<1 || (rows.length && rows[rows.length-1]!.line+1!==line)) return;
        // Exact producer row identity; never resolve path aliases or cross files.
        const key=JSON.stringify([hit.file,hit.relFile,line]);
        rows.push({line,text,key});
    }
    if (!rows.some(r=>r.line===hit.line) || rows[rows.length-1]?.line!==hit.endLine) return;
    return rows;
}
function ranges(lines: readonly number[]): string {
    const runs: Array<[number,number]>=[];
    for (const line of lines) {
        const prev=runs[runs.length-1];
        if (prev && prev[1]+1===line) prev[1]=line;
        else runs.push([line,line]);
    }
    return runs.map(([a,b])=>a===b?`L${a}`:`L${a}-${b}`).join(", ");
}
/** Keep every original hit header and its own matched row; replace duplicate
 * context only with an explicit pointer to byte-identical rows already rendered
 * above under the same file. Pointer is last, so numbered lines remain readable
 * to line-oriented consumers. Any differing rendered version of a coordinate
 * disables sharing for that coordinate across the entire result. A prefix output
 * guard can never leave a dangling pointer because its owner is earlier. */
export function compactGrepContextSnippets(hits: readonly GrepHit[]): string[] {
    const plans=hits.map(numberedRows);
    const versions=new Map<string,string>(), conflicts=new Set<string>();
    for (const plan of plans) for (const r of plan??[]) {
        const previous=versions.get(r.key);
        if (previous!==undefined && previous!==r.text) conflicts.add(r.key);
        else versions.set(r.key,r.text);
    }
    const emitted=new Map<string,string>();
    return hits.map((hit,i)=>{
        const plan=plans[i];
        if (!plan) return hit.snippet;
        const reused=plan.filter(r=>r.line!==hit.line && !conflicts.has(r.key) && emitted.get(r.key)===r.text);
        if (reused.length) {
            const omitted=new Set(reused.map(r=>r.key));
            const kept=plan.filter(r=>!omitted.has(r.key));
            const candidate=[...kept.map(r=>r.text),`    [same displayed context above: ${ranges(reused.map(r=>r.line))}]`].join("\n");
            if (Buffer.byteLength(candidate,"utf8")<Buffer.byteLength(hit.snippet,"utf8")) {
                for (const r of kept) if (!conflicts.has(r.key)) emitted.set(r.key,r.text);
                return candidate;
            }
        }
        for (const r of plan) if (!conflicts.has(r.key)) emitted.set(r.key,r.text);
        return hit.snippet;
    });
}

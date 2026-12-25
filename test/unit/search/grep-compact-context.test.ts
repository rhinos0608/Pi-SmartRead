import { describe,it,expect,beforeEach,afterEach,vi } from "vitest";
import { mkdtempSync,rmSync,writeFileSync,mkdirSync,realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compactGrepContextSnippets } from "../../../src/search/grep-compact-context.js";
import type { GrepHit } from "../../../src/search/grep-cascade.js";
import { createGrepTool, _enforceGrepOutputGuardForTests } from "../../../src/search/grep-tool.js";
const row=(n:number,text=`context row ${n} ${"long repeated byte-identical source text ".repeat(4)}`)=>`    ${String(n).padStart(4," ")} | ${text}`;
function hit(line:number,endLine:number,start:number,overrides:Partial<GrepHit>={}):GrepHit{return {file:"/repo/a.ts",relFile:"a.ts",line,endLine,name:"symbol",kind:"text",snippet:Array.from({length:endLine-start+1},(_,i)=>row(start+i)).join("\n"),engines:["lexical"],score:0,...overrides};}
const bytes=(s:string)=>Buffer.byteLength(s,"utf8");
describe("render-only numbered context compaction",()=>{
 it("keeps ranked headers external, matched row local and all unique displayed rows; only identical prior context is replaced",()=>{
  const a=hit(2,4,1),b=hit(3,5,2),snapshot=JSON.stringify([a,b]);const [x,y]=compactGrepContextSnippets([a,b]);expect(x).toBe(a.snippet);expect(y).toContain(row(3));expect(y).toContain(row(5));expect(y).toContain("[same displayed context above: L2, L4]");expect(y).not.toContain(row(2));expect(y).not.toContain(row(4));expect(bytes(y!)).toBeLessThan(bytes(b.snippet));expect(JSON.stringify([a,b])).toBe(snapshot);
 });
 it("never shares cross-file, alias display, adjacency-only, zero context or short unprofitable context",()=>{
  const a=hit(2,3,1);const alternatives=[hit(2,3,1,{file:"/repo/b.ts",relFile:"b.ts"}),hit(2,3,1,{relFile:"alias/a.ts"}),hit(4,5,4),hit(2,2,2),hit(2,3,1,{snippet:[row(1,"x"),row(2,"y"),row(3,"z")].join("\n")})];for(const b of alternatives)expect(compactGrepContextSnippets([a,b])).toEqual([a.snippet,b.snippet]);
  const q=hit(1,2,1,{snippet:[row(1,"x"),row(2,"y")].join("\n")}),w=hit(2,2,1,{snippet:[row(1,"x"),row(2,"y")].join("\n")});expect(compactGrepContextSnippets([q,w])).toEqual([q.snippet,w.snippet]);
 });
 it("does not parse raw/symbol/semantic/BM25 or mixed engines, malformed numbering or missing matched row",()=>{
  const a=hit(2,4,1);for(const engines of [["symbol"],["semantic"],["bm25"],["lexical","symbol"],["ast-grep"]]){const b=hit(3,5,2,{engines});expect(compactGrepContextSnippets([a,b])).toEqual([a.snippet,b.snippet]);}
  for(const snippet of [row(2)+"\nraw code\n"+row(4),row(2)+"\n"+row(4),row(2)+"\n"+row(3)+"\n",row(4)+"\n"+row(5)]){const b=hit(3,5,2,{snippet});expect(compactGrepContextSnippets([a,b])).toEqual([a.snippet,b.snippet]);}
 });
 it("same coordinate with inconsistent rendered bytes never shares that coordinate",()=>{
  const a=hit(2,4,1),b=hit(3,5,2,{snippet:[row(2,"changed long row ".repeat(20)),row(3),row(4),row(5)].join("\n")});const out=compactGrepContextSnippets([a,b]);expect(out[0]).toContain(row(2));expect(out[1]).toContain(row(2,"changed long row ".repeat(20)));expect(out[1]).not.toContain("above: L2");expect(out[1]).toContain(row(3));
 });
 it("prefix output guard can never leave visible pointer to an unrendered prior owner",()=>{
  const a=hit(2,4,1),b=hit(3,5,2);const compact=compactGrepContextSnippets([a,b]);const body="a.ts L2-4\n"+compact[0]+"\na.ts L3-5\n"+compact[1];expect(body).toContain("same displayed context above");
  const before=_enforceGrepOutputGuardForTests("x\n".repeat(1994)+body);expect(before.outputTruncated).toBe(true);expect(before.text).not.toContain("same displayed context above");
  const after=_enforceGrepOutputGuardForTests(body+"\n"+"x\n".repeat(2100));expect(after.outputTruncated).toBe(true);expect(after.text).toContain("same displayed context above");expect(after.text.indexOf(row(2))).toBeGreaterThanOrEqual(0);expect(after.text.indexOf(row(2))).toBeLessThan(after.text.indexOf("same displayed context above"));
 });
});
let cwd:string,session:string;
beforeEach(()=>{cwd=realpathSync(mkdtempSync(join(tmpdir(),"grep-compact-")));session=join(cwd,"session.jsonl");writeFileSync(session,"");mkdirSync(join(cwd,"src"));const lines=Array.from({length:25},(_,i)=>`const context_${i+1} = "${"surrounding explanatory text ".repeat(8)}";`);for(const [i,word] of [[7,"TOKEN_ALPHA"],[9,"TOKEN_BETA"],[11,"TOKEN_ALPHA"],[13,"TOKEN_BETA"]] as const)lines[i]=`export const ${word} = "${"matched source row ".repeat(8)}";`;lines[8]=`const longContext = "${"x".repeat(800)}";`;writeFileSync(join(cwd,"src/a.ts"),lines.join("\n")+"\n");writeFileSync(join(cwd,"src/b.ts"),"export const UNIQUE_ONLY = 1;\n");vi.stubEnv("PI_SMARTREAD_JUDGE_MODE","off");});
afterEach(()=>{rmSync(cwd,{recursive:true,force:true});vi.unstubAllEnvs()});
const rendered=(r:any)=>r.content[0].text as string;
const normalize=(x:any):any=>Array.isArray(x)?x.map(normalize):x&&typeof x==="object"?Object.fromEntries(Object.entries(x).filter(([k])=>!["createdAt","elapsedMs"].includes(k)).map(([k,v])=>[k,normalize(v)])):x;
const cleanText=(s:string)=>s.replace(/\b\d+(?:\.\d+)?(?:ms|s)\b/g,"<time>");
function headers(s:string):string[]{return s.split("\n").filter(l=>/^src\/[^ ]+  L\d+/.test(l));}
describe("actual ordinary grep rendering fixed selectors",()=>{
 it("same literal and forced-regex hits/metadata, exact source rows and smaller output; zero-context and unrelated controls unchanged",async()=>{
  const old=createGrepTool({getSessionFilePath:()=>session});const next=createGrepTool({getSessionFilePath:()=>session,compactContextForCall:()=>true});
  const selectors=[{pattern:"TOKEN_",literal:true,path:"src/a.ts",contextLines:4},{pattern:"TOKEN_(ALPHA|BETA)",regex:true,path:"src/a.ts",contextLines:8},{queries:[{pattern:"TOKEN_ALPHA",literal:true},{pattern:"TOKEN_BETA",literal:true},{pattern:"TOKEN_ALPHA",literal:true}],path:"src/a.ts",contextLines:4},{pattern:"TOKEN_",literal:true,path:"src/a.ts",contextLines:0},{pattern:"UNIQUE_ONLY",literal:true,path:"src/b.ts",contextLines:2}];
  for(const [i,p] of selectors.entries()){const a=await old.execute("fixed",p,undefined,undefined,{cwd} as any),b=await next.execute("fixed",p,undefined,undefined,{cwd} as any);expect(normalize(b.details)).toEqual(normalize(a.details));expect(headers(rendered(b))).toEqual(headers(rendered(a)));if(i<3){expect(bytes(cleanText(rendered(b)))).toBeLessThan(bytes(cleanText(rendered(a))));expect(rendered(b)).toContain("same displayed context above");expect(rendered(b)).toContain("[truncated");}else expect(cleanText(rendered(b))).toBe(cleanText(rendered(a)));}
 });
});

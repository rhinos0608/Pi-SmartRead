import { describe,it,expect,vi } from "vitest";
import { TopLevelGrepLineage, registerTopLevelGrepLineage } from "../../../src/search/grep-top-level-lineage.js";
import { createGrepTool } from "../../../src/search/grep-tool.js";
import { mkdtempSync,rmSync,writeFileSync,realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const ctx=(id="session-A")=>({sessionManager:{getSessionId:()=>id}});
const event=(id="id-1",name="grep")=>({toolCallId:id,toolName:name});
describe("native positive top-level grep lineage",()=>{
 it("requires current session+observed call; consumes once; never uses ID slash",()=>{
  const g=new TopLevelGrepLineage();expect(g.consume("x",ctx())).toBe(false);g.note(event("unstarted"),ctx());expect(g.consume("unstarted",ctx())).toBe(false);g.start(ctx());expect(g.consume("unknown",ctx())).toBe(false);
  g.note(event("provider/slash-id"),ctx());expect(g.consume("provider/slash-id",ctx())).toBe(true);expect(g.consume("provider/slash-id",ctx())).toBe(false);
  g.note({...event("nested-no-slash"),parentToolCallId:"parent"},ctx());expect(g.consume("nested-no-slash",ctx())).toBe(false);
  for(const parent of [null,undefined,""]) {g.note({...event("ambiguous"),parentToolCallId:parent},ctx());expect(g.consume("ambiguous",ctx())).toBe(false);}
  g.note(event("other","read"),ctx());expect(g.consume("other",ctx())).toBe(false);g.note(event("wrong-session"),ctx("B"));expect(g.consume("wrong-session",ctx())).toBe(false);
 });
 it("TTL, bounded eviction, consume on cancellation, clear result and lifecycle",()=>{
  let now=0;const g=new TopLevelGrepLineage(()=>now,10,2);g.start(ctx());g.note(event("a"),ctx());now=1;g.note(event("b"),ctx());now=2;g.note(event("c"),ctx());expect(g.consume("a",ctx())).toBe(false);expect(g.consume("b",ctx())).toBe(true);now=12;expect(g.consume("c",ctx())).toBe(false);
  g.note(event("cancelled"),ctx());const ab=new AbortController();ab.abort();expect(g.consume("cancelled",ctx(),ab.signal)).toBe(false);expect(g.consume("cancelled",ctx())).toBe(false);
  g.note(event("blocked"),ctx());g.result(event("blocked"),ctx());expect(g.consume("blocked",ctx())).toBe(false);
  g.note(event("old-turn"),ctx());g.clear();expect(g.consume("old-turn",ctx())).toBe(false);
  g.note(event("old-session"),ctx());g.start(ctx("B"));expect(g.consume("old-session",ctx("B"))).toBe(false);g.note(event("new-session"),ctx("B"));expect(g.consume("new-session",ctx("B"))).toBe(true);
  g.note(event("shutdown"),ctx("B"));g.shutdown();expect(g.consume("shutdown",ctx("B"))).toBe(false);
 });
 it("registers hooks without affecting result and fails closed on unknown context",()=>{
  const handlers=new Map<string,Function>();const gate=registerTopLevelGrepLineage({on:(name:string,fn:Function)=>handlers.set(name,fn)} as any);
  expect(gate("unknown",ctx())).toBe(false);handlers.get("session_start")!({},ctx());expect(handlers.get("tool_call")!(event("top"),ctx())).toBeUndefined();expect(gate("top",ctx())).toBe(true);
  handlers.get("tool_call")!({...event("nested"),parentToolCallId:"parent"},ctx());expect(gate("nested",ctx())).toBe(false);
  handlers.get("tool_call")!(event("no-ctx"),undefined);expect(gate("no-ctx",ctx())).toBe(false);handlers.get("tool_call")!(event("clear"),ctx());handlers.get("agent_end")!();expect(gate("clear",ctx())).toBe(false);
 });
 it("actual grep no gate/unknown/nested stays byte exact; known top-level only compacts",async()=>{
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),"grep-lineage-")));const session=join(cwd,"session.jsonl");writeFileSync(session,"");const lines=Array.from({length:20},(_,i)=>`${i===4||i===6?"TOKEN":"context"} ${"long matched context row ".repeat(8)} ${i}`);writeFileSync(join(cwd,"fixture.txt"),lines.join("\n"));vi.stubEnv("PI_SMARTREAD_JUDGE_MODE","off");
  try{const g=new TopLevelGrepLineage();const context={cwd,sessionManager:{getSessionId:()=>"session-A",getSessionFile:()=>session}};g.start(context);const base=createGrepTool({getSessionFilePath:()=>session}), tool=createGrepTool({getSessionFilePath:()=>session,compactContextForCall:(id,c,s)=>g.consume(id,c,s)});const params={pattern:"TOKEN",path:"fixture.txt",literal:true,contextLines:4};const exec=(t:any,id:string)=>t.execute(id,params,undefined,undefined,context);const normalize=(r:any)=>r.content[0].text.replace(/\b\d+(?:\.\d+)?s\b/g,"<elapsed>");const reference=normalize(await exec(base,"base"));expect(normalize(await exec(tool,"no-hook"))).toBe(reference);g.note({...event("nested"),parentToolCallId:"outer"},context);expect(normalize(await exec(tool,"nested"))).toBe(reference);g.note(event("top"),context);const compact=normalize(await exec(tool,"top"));expect(compact).toContain("same displayed context above");expect(Buffer.byteLength(compact)).toBeLessThan(Buffer.byteLength(reference));expect(normalize(await exec(tool,"top"))).toBe(reference);
  }finally{vi.unstubAllEnvs();rmSync(cwd,{recursive:true,force:true});}
 });
});

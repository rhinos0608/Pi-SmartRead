import { describe,it,expect,beforeEach,afterEach,vi } from "vitest";
import { mkdtempSync,mkdirSync,writeFileSync,rmSync,realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createInspectV4Tool,prepareInspectCompactArgs } from "../../../src/inspect/inspect-tool.js";
import { createExtendedReadTool } from "../../../src/hook.js";
import { Value } from "@sinclair/typebox/value";
let cwd:string,sessionFilePath:string;
beforeEach(()=>{
 cwd=realpathSync(mkdtempSync(join(tmpdir(),"sr-d2c-")));sessionFilePath=join(cwd,"session.jsonl");writeFileSync(sessionFilePath,"");
 mkdirSync(join(cwd,"src"),{recursive:true});
 for(let i=0;i<2;i++)writeFileSync(join(cwd,"src","a"+i+".ts"),"export const NEEDLE = 0;\n");
 vi.stubEnv("PI_SMARTREAD_DIRECT_INPUT_COMPAT","0");
});
afterEach(()=>{vi.unstubAllEnvs();rmSync(cwd,{recursive:true,force:true})});
const enable=()=>vi.stubEnv("PI_SMARTREAD_DIRECT_INPUT_COMPAT",undefined);
const opts=()=>({getSessionFilePath:()=>sessionFilePath});
const exec=(t:any,p:any,signal?:AbortSignal)=>t.execute("d2c",p,signal,undefined,{cwd,sessionManager:{getSessionFile:()=>sessionFilePath}});
describe("Direct input compatibility",()=>{
 it("compact alias strictly maps only existing supported branch; schema omits duplicate",async()=>{
  const off=createInspectV4Tool(opts());enable();const t=createInspectV4Tool(opts());
  expect(t.prepareArguments).toBeDefined();expect(off.prepareArguments).toBeUndefined();expect(t.parameters).toEqual(off.parameters);
  const original={mode:"file",path:"src/a0.ts",compact:true};expect(prepareInspectCompactArgs(original)).not.toBe(original);expect(original).toHaveProperty("compact",true);
  const getter=vi.fn(()=>true);expect(()=>prepareInspectCompactArgs(Object.defineProperty({mode:"file"},"compact",{get:getter,enumerable:true}))).toThrow();expect(getter).not.toHaveBeenCalled();
  expect(prepareInspectCompactArgs({mode:"file",path:"src/a0.ts",compact:false})).toEqual({mode:"file",path:"src/a0.ts",analysis:{compact:false}});
  expect(prepareInspectCompactArgs({mode:"directory",path:"src",compact:true,analysis:{compact:true,mapTokens:512}})).toEqual({mode:"directory",path:"src",analysis:{compact:true,mapTokens:512}});
  for(const p of [{mode:"script",compact:true,script:"return 1"},{mode:"directory",compact:true,view:"overview"},{mode:"directory",compact:"true"},{mode:"directory",compact:false,analysis:{compact:true}},{mode:"directory",compact:true,analysis:null}])expect(()=>prepareInspectCompactArgs(p)).toThrow();
  const a=await exec(t,{mode:"file",path:"src/a0.ts",compact:true});const b=await exec(t,{mode:"file",path:"src/a0.ts",analysis:{compact:true}});
  expect(a.content).toEqual(b.content);
 });
 it("read schema accepts whole strings and ranges, rejects invalid unions, runtime still enforces mode XOR and strict objects",async()=>{
  const off=createExtendedReadTool();enable();const t=createExtendedReadTool();
  expect(Value.Check(off.parameters as any,{paths:["a"]})).toBe(false);
  expect(Value.Check(t.parameters as any,{paths:["a",{path:"b",offset:2,limit:3}]})).toBe(true);
  expect(Value.Check(t.parameters as any,{paths:[{path:"b",bad:1}]})).toBe(false);
  for(const p of [{paths:[" "]},{paths:[{path:" "}]},{paths:[{path:"a",bad:1}]},{paths:[{path:"a",offset:0}]},{paths:["a"],path:"b"},{paths:["a"],offset:1}])await expect(exec(t,p)).rejects.toThrow();
 });
});

import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunBudget } from "../../../src/script-mode/run-budget.js";
import { buildHostBindings } from "../../../src/script-mode/host-bindings.js";
import { runInSandbox } from "../../../src/script-mode/sandbox.js";

describe("script bridge cancellation boundary",()=>{
    it("does not resume guest after a successfully completed real guarded grep aborts before promise settlement",async()=>{
        const cwd=realpathSync(mkdtempSync(join(tmpdir(),"script-abort-race-")));
        const sessionFilePath=join(cwd,"session.jsonl");
        writeFileSync(sessionFilePath,"");
        writeFileSync(join(cwd,"source.ts"),"export const EXACT_ABORT_TOKEN = 1;\n");
        const outer=new AbortController();
        const budget=new RunBudget({deadlineMs:5000},outer.signal);
        const actual=buildHostBindings({budget,cwd,sessionFilePath});
        let completed=0,readDispatches=0;
        // Precisely orchestrate cancellation at a real completed host call;
        // both operations otherwise use the normal compute and guarded API.
        const host={
            ...actual,
            grep:async(...args:unknown[])=>{
                const result=await actual.grep(...args);
                completed++;outer.abort();return result;
            },
            read:async(...args:unknown[])=>{
                readDispatches++;return actual.read(...args);
            }
        };
        try {
            const result=await runInSandbox({
                script:"const g=await grep('EXACT_ABORT_TOKEN',{path:'source.ts',literal:true}); return await read(g.shown[0].relFile);",
                host,signal:budget.signal,timeoutMs:5000
            });
            expect(result.status).toBe("degraded");
            expect(result.errorKind).toBe("aborted");
            expect(completed).toBe(1);
            expect(readDispatches).toBe(0);
            expect(result.evidences.length).toBe(1);
            expect(budget.acceptedTotalCalls).toBe(1);
            expect(budget.callLog.map(c=>[c.op,c.status])).toEqual([["grep","ok"]]);
        } finally {
            budget.dispose();rmSync(cwd,{recursive:true,force:true});
        }
    });
});

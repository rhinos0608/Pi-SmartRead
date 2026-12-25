/** Positive native hook lineage for direct model grep only. No ID-shape assumptions.
 * Unknown session/call, nested parent, expired, cancelled or already consumed => no compaction. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
const TTL_MS=60_000;
const MAX_MARKERS=256;
function sessionId(ctx: unknown): string|undefined {
    try {
        const id=(ctx as {sessionManager?:{getSessionId?:()=>unknown}}|undefined)?.sessionManager?.getSessionId?.();
        return typeof id==="string" && id.length>0 ? id : undefined;
    } catch { return undefined; }
}
export type GrepCompactCallGate = (toolCallId: string, ctx: unknown, signal?: AbortSignal)=>boolean;
export class TopLevelGrepLineage {
    private session: string|undefined;
    private readonly markers=new Map<string,number>();
    constructor(private readonly now:()=>number=Date.now,private readonly ttlMs=TTL_MS,private readonly maxMarkers=MAX_MARKERS) {}
    start(ctx: unknown): void { this.markers.clear(); this.session=sessionId(ctx); }
    shutdown(): void { this.markers.clear(); this.session=undefined; }
    clear(): void { this.markers.clear(); }
    private prune(now:number): void {
        for (const [id,expires] of this.markers) if (expires<=now) this.markers.delete(id);
    }
    note(event: unknown, ctx: unknown): void {
        if (!event || typeof event!=="object") return;
        const e=event as {toolName?:unknown;toolCallId?:unknown;parentToolCallId?:unknown};
        if (e.toolName!=="grep" || typeof e.toolCallId!=="string" || !e.toolCallId) return;
        // Record only positive, current-session top-level hook observations.
        // Native Pi's parentToolCallId is present for nested calls; even null or
        // undefined as an own property is ambiguous and fails closed.
        this.markers.delete(e.toolCallId);
        if (!this.session || sessionId(ctx)!==this.session || "parentToolCallId" in e) return;
        const now=this.now();this.prune(now);
        if (this.maxMarkers<=0) return;
        while(this.markers.size>=this.maxMarkers) {
            const first=this.markers.keys().next().value;if(first===undefined)break;this.markers.delete(first);
        }
        this.markers.set(e.toolCallId,now+this.ttlMs);
    }
    result(event: unknown,ctx: unknown): void {
        if (!event || typeof event!=="object" || !this.session || sessionId(ctx)!==this.session) return;
        const e=event as {toolName?:unknown;toolCallId?:unknown};
        if (e.toolName==="grep"&&typeof e.toolCallId==="string") this.markers.delete(e.toolCallId);
    }
    consume(toolCallId:string,ctx:unknown,signal?:AbortSignal): boolean {
        const expiry=this.markers.get(toolCallId);this.markers.delete(toolCallId);
        const now=this.now();this.prune(now);
        return !signal?.aborted && !!this.session && sessionId(ctx)===this.session && expiry!==undefined && expiry>now;
    }
}
/** Register only for the explicit renderer flag; unknown event context means the
 * gate never grants. Actual native Pi-Bolt proof covers top/nested lineage. */
export function registerTopLevelGrepLineage(pi: ExtensionAPI): GrepCompactCallGate {
    const state=new TopLevelGrepLineage();
    pi.on("session_start",(_event,ctx)=>{state.start(ctx);});
    pi.on("session_shutdown",()=>{state.shutdown();});
    pi.on("agent_end",()=>{state.clear();});
    pi.on("tool_call",(event,ctx)=>{try { state.note(event,ctx); } catch { state.clear(); }});
    pi.on("tool_result",(event,ctx)=>{try { state.result(event,ctx); } catch { state.clear(); }});
    return (id,ctx,signal)=>state.consume(id,ctx,signal);
}

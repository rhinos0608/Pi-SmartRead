import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resetSessionState } from "../../src/hook.js";

export interface IndexHarness {
  registered: { name: string; execute: unknown }[];
  handlers: Record<string, (...args: any[]) => any>;
  api: ExtensionAPI;
}

type RegisterExtension = (pi: ExtensionAPI) => void | Promise<void>;

/** Mock native Pi's ordered multi-handler event dispatch for activation tests. */
export function createFixtureEventHandlers() {
  const handlers: Record<string, (...args: any[]) => any> = {};
  // Native Pi keeps all event listeners in registration order. In
  // particular, a passive lineage observer must not replace the result pipeline.
  const listeners = new Map<string, Array<(...args: any[]) => any>>();
  const registerListener = (event: string, handler: (...args: any[]) => any): void => {
    const list = listeners.get(event) ?? [];
    list.push(handler);
    listeners.set(event, list);
    if (event === "tool_result") {
      handlers[event] = async (input: any, ctx: any) => {
        const current = { ...input };
        let modified = false;
        for (const fn of [...list]) {
          const patch = await fn(current, ctx);
          if (!patch) continue;
          if (patch.content !== undefined) {
            current.content = patch.content;
            if (patch.structuredContent === undefined) delete current.structuredContent;
            modified = true;
          }
          for (const key of ["details", "structuredContent", "isError", "usage"]) {
            if (patch[key] !== undefined) {
              current[key] = patch[key];
              modified = true;
            }
          }
        }
        // The host merges the SDK patch back into the full tool-result message.
        // Existing assertions consume that message, including toolCallId/toolName.
        return modified ? current : undefined;
      };
      return;
    }
    handlers[event] = (...args: any[]) => {
      const pending = [...list];
      const step = (index: number, previous: any): any => {
        if (index === pending.length) return previous;
        const next = (value: any): any => {
          if (event === "tool_call" && value?.block) return value;
          return step(index + 1, value === undefined ? previous : value);
        };
        const value = pending[index]!(...args);
        return value && typeof value.then === "function" ? Promise.resolve(value).then(next) : next(value);
      };
      return step(0, undefined);
    };
  };
  return { handlers, registerListener };
}

/** Shared makeApi fixture: fresh session state + dynamic import + registered/handlers capture. */
export async function setupExtension(): Promise<IndexHarness> {
  resetSessionState();
  const mod = await import("../../src/index.js");
  const registerExtension = mod.default as unknown as RegisterExtension;
  const registered: { name: string; execute: unknown }[] = [];
  const { handlers, registerListener } = createFixtureEventHandlers();
  const api = {
    registerTool: (definition: { name: string; execute: unknown }) => {
      registered.push(definition);
    },
    on: registerListener,
  } as unknown as ExtensionAPI;
  await (registerExtension as RegisterExtension)(api);
  return { registered, handlers, api };
}

import { describe, expect, it, vi } from "vitest";
import { createScriptModeLoader } from "../../../src/script-mode/load-script-mode.js";

describe("script-mode cold module singleflight", () => {
    it("shares exactly one pending import and retains loaded exports", async () => {
        let finish!: (value: {executeScriptMode: () => string}) => void;
        const importer = vi.fn(() => new Promise<{executeScriptMode: () => string}>(resolve => { finish = resolve; }));
        const load = createScriptModeLoader(importer);
        const first = load(), second = load(), third = load();
        expect(first).toBe(second);
        expect(second).toBe(third);
        expect(importer).not.toHaveBeenCalled();
        await Promise.resolve();
        expect(importer).toHaveBeenCalledTimes(1);
        const exports = { executeScriptMode: () => "ready" };
        finish(exports);
        expect(await Promise.all([first,second,third])).toEqual([exports,exports,exports]);
        expect(load()).toBe(first);
        expect((await load()).executeScriptMode()).toBe("ready");
        expect(importer).toHaveBeenCalledTimes(1);
    });

    it("rejects all waiters together, then allows a shared successful retry", async () => {
        const failure = new Error("transient module import failure");
        const importer = vi.fn<() => Promise<string>>().mockRejectedValueOnce(failure).mockResolvedValueOnce("ready");
        const load = createScriptModeLoader(importer);
        const a = load(), b = load();
        expect(a).toBe(b);
        expect(await Promise.allSettled([a,b])).toEqual([{status:"rejected",reason:failure},{status:"rejected",reason:failure}]);
        const retry = load();
        expect(retry).not.toBe(a);
        expect(load()).toBe(retry);
        expect(await retry).toBe("ready");
        expect(importer).toHaveBeenCalledTimes(2);
    });

    it("clears synchronous importer throws without poisoning future calls", async () => {
        let attempts = 0;
        const load = createScriptModeLoader(() => {
            if (++attempts === 1) throw new Error("sync failure");
            return Promise.resolve("ready");
        });
        await expect(load()).rejects.toThrow("sync failure");
        await expect(load()).resolves.toBe("ready");
        expect(attempts).toBe(2);
    });
});

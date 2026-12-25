/** Share only the initial lazy module import, never script execution.
 * Native Pi's Jiti can expose partially evaluated exports to concurrent cold
 * importers. The module-local promise contains no session or workspace data.
 */
export function createScriptModeLoader<T>(importer: () => Promise<T>): () => Promise<T> {
    let pending: Promise<T> | undefined;
    return () => {
        if (pending) return pending;
        // Install the promise before import starts, including synchronous
        // throws and reentrant loader callbacks.
        const current: Promise<T> = Promise.resolve().then(importer).catch((error: unknown) => {
            if (pending === current) pending = undefined;
            throw error;
        });
        pending = current;
        return current;
    };
}

export const loadScriptMode = createScriptModeLoader(() => import("./index.js"));

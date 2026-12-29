import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Parallel workers
    pool: "forks",
    // 45s test timeout
    testTimeout: 45_000,
    // Setup file for optional dependency checks
    setupFiles: [],
    // Legacy HTTP/BM25 mocks opt into the HTTP provider; local default is tested explicitly.
    // Unit fixtures mock the server process directly. Broker tests opt in explicitly.
    env: { PI_SMARTREAD_EMBEDDING_PROVIDER: "http", PI_LSP_SHARED: process.env.PI_LSP_SHARED ?? "0" },
    // Environment
    environment: "node",
    // Include test files
    include: ["test/**/*.test.ts"],
  },
});

// 
// OPTIMIZATION NOTE (test.mcpServer.keepAlive):
// For MCP server tests, consider pooling a single long-lived server process
// across tests instead of spawning one per test. This would cut MCP test
// time from ~4s per spawn (tsx cold boot) to ~0.1s per request dispatch.
// Re-add poolOptions.forks.singleFork = true and share the server instance
// via module-level state when keepAlive mode is enabled.
// 

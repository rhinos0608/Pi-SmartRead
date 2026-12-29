import { expect, it } from "vitest";
import { lspApplyChangedPaths, mutationResourcesForTool } from "../../src/extension-result-pipeline.js";

it("does not invalidate prior reads for LSP lookups or rejected proposals", () => {
  for (const operation of ["hover", "documentSymbols", "goToDefinition", "findReferences", "applyProposal"]) {
    const changed = lspApplyChangedPaths({ apply: { status: "rejected", changedFiles: ["a.ts"] } });
    expect(mutationResourcesForTool("LSP", { operation, path: "a.ts" }, changed)).toEqual([]);
  }
});

it("invalidates only files changed by an applied proposal", () => {
  const changed = lspApplyChangedPaths({ apply: { status: "applied", changedFiles: ["b.ts"] } });
  const resources = mutationResourcesForTool("LSP", { path: "a.ts" }, changed);
  expect(resources).toHaveLength(1);
  expect(resources[0]?.key).toMatch(/\/b\.ts$/);
});

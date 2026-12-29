import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
afterEach(() => vi.unstubAllEnvs());
import { createSkillTool } from "../../../src/runtime/skill-tool.js";
import { toExtensionContext } from "../../../src/types.js";

async function makeProjectSkill(): Promise<{ root: string; skillDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "smartread-skill-"));
  const skillDir = join(root, ".pi", "skills", "answer-helper");
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    join(skillDir, "SKILL.md"),
    [
      "---",
      "name: answer-helper",
      "description: Helps answer project questions with precise context.",
      "---",
      "# Answer Helper",
      "Use narrow context first.",
    ].join("\n"),
  );
  await writeFile(join(skillDir, "notes.md"), "Extra notes");
  return { root, skillDir };
}

describe("skill tool", () => {
  it("lists project skills without smartread-prefixed naming", async () => {
    const { root } = await makeProjectSkill();
    const tool = createSkillTool();

    const result = await tool.execute("skill-1", { action: "list" }, undefined, undefined, toExtensionContext(root));
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";

    expect(tool.name).toBe("skill");
    expect(text).toContain("answer-helper");
    expect(text).not.toContain("smartread_");
  });

  it("searches and reads skill files by ergonomic name", async () => {
    const { root } = await makeProjectSkill();
    const tool = createSkillTool();

    const search = await tool.execute("skill-2", { action: "search", query: "project questions" }, undefined, undefined, toExtensionContext(root));
    const searchText = search.content[0]?.type === "text" ? search.content[0].text : "";
    expect(searchText).toContain("answer-helper");

    const read = await tool.execute("skill-3", { name: "answer", file: "notes.md" }, undefined, undefined, toExtensionContext(root));
    const readText = read.content[0]?.type === "text" ? read.content[0].text : "";
    expect(readText).toContain("<skill name=\"answer-helper\"");
    expect(readText).toContain("Extra notes");
  });
});

describe("skill metadata and configured agent directory", () => {
  it("indexes YAML literal and folded descriptions, rather than the block scalar marker", async () => {
    const { root, skillDir } = await makeProjectSkill();
    await writeFile(join(skillDir, "SKILL.md"), "---\nname: answer-helper\ndescription: |\n  Analyse a quokka latency regression.\n  Reproduce using a deterministic trace.\n---\n# Answer Helper\nUse narrow context first.\n");
    const tool = createSkillTool();
    const result = await tool.execute("skill-literal", { action: "search", query: "quokka latency" }, undefined, undefined, toExtensionContext(root));
    expect(result.content[0]).toMatchObject({type:"text",text:expect.stringContaining("answer-helper: Analyse a quokka latency regression.")});
    await writeFile(join(skillDir, "SKILL.md"), "---\nname: answer-helper\ndescription: >-\n  Measure unusual platypus throughput.\n  Establish baseline.\n---\n# Answer Helper\n");
    const folded = await tool.execute("skill-folded", { action: "search", query: "platypus throughput" }, undefined, undefined, toExtensionContext(root));
    expect(folded.content[0]).toMatchObject({type:"text",text:expect.stringContaining("answer-helper: Measure unusual platypus throughput. Establish baseline.")});
  });

  it("uses the configured agent directory, not another agent's global skills", async () => {
    const { root } = await makeProjectSkill();
    const agentDir = join(root, "isolated-agent");
    const skillDir = join(agentDir, "skills", "isolated-agent-only");
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, "SKILL.md"), "---\nname: isolated-agent-only\ndescription: Unique configured agent skill.\n---\n# Local only\n");
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    const tool = createSkillTool();
    const result = await tool.execute("isolated-read", {action:"read",name:"isolated-agent-only"}, undefined, undefined, toExtensionContext(root));
    expect(result.content[0]).toMatchObject({type:"text",text:expect.stringContaining('<skill name="isolated-agent-only"')});
  });

  it("does not surface manual-only skills automatically", async () => {
    const { root, skillDir } = await makeProjectSkill();
    await writeFile(join(skillDir,"SKILL.md"), "---\nname: answer-helper\ndescription: Unique platypus manual skill.\ndisable-model-invocation: true\n---\n# Manual\n");
    const tool = createSkillTool();
    const result=await tool.execute("hidden", {action:"search",query:"unique platypus manual"}, undefined, undefined, toExtensionContext(root));
    expect(result.content[0]).toMatchObject({type:"text",text:expect.not.stringContaining("answer-helper:")});
    const explicit=await tool.execute("explicit", {action:"read",name:"answer-helper",includeHidden:true}, undefined, undefined, toExtensionContext(root));
    expect(explicit.content[0]).toMatchObject({type:"text",text:expect.stringContaining('# Manual')});
  });
});

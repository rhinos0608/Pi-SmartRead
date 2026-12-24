import { describe, expect, it } from "vitest";
import {
  BASH_HINT_IDS,
  detectBashMisuseHint,
  detectBashMisuseHintWithId,
  isBashMisuseHintFooter,
} from "../../../src/runtime/bash-misuse-hint.js";

describe("detectBashMisuseHint", () => {
  it("flags grep family with safe literal", () => {
    expect(detectBashMisuseHint("grep -rn foo src")).toContain("grep({ pattern:");
    expect(detectBashMisuseHint("rg foo")).toContain("grep(");
    expect(detectBashMisuseHint("ag foo")).toContain("grep(");
    expect(detectBashMisuseHint("ack foo")).toContain("grep(");
    expect(detectBashMisuseHint("egrep foo")).toContain("grep(");
  });

  it("uses placeholder for unsafe pattern", () => {
    const hint = detectBashMisuseHint("grep -rn 'foo; rm -rf /' src");
    expect(hint).toContain('"symbol"');
    expect(hint).not.toContain("rm -rf");
  });

  it("keeps quoted metachars as one token (no split)", () => {
    expect(detectBashMisuseHint("grep -rn 'a|b' src")).toContain("grep(");
    expect(detectBashMisuseHint('grep "a && b" src')).toContain("grep(");
  });

  it("flags git grep but allows git log -S history", () => {
    expect(detectBashMisuseHint("git grep foo")).toContain("grep(");
    expect(detectBashMisuseHint("git log -S foo --oneline")).toBeNull();
  });

  it("flags find -exec grep and find | xargs grep", () => {
    expect(detectBashMisuseHint("find src -type f -exec grep -l foo {} +")).toContain("grep(");
    expect(detectBashMisuseHint("find src -type f | xargs grep foo")).toContain("grep(");
  });

  it("flags python -c scans", () => {
    expect(
      detectBashMisuseHint("python3 -c \"import pathlib; print(open('a').read())\""),
    ).toContain("grep(");
    expect(detectBashMisuseHint("python3 -c \"import ast; ast.parse(open('a').read())\"")).toContain(
      "grep(",
    );
    expect(detectBashMisuseHint("python3 -c \"print(1 + 1)\"")).toBeNull();
  });

  it("suggests read for file printers", () => {
    expect(detectBashMisuseHint("cat src/a.ts")).toContain("read({ path:");
    expect(detectBashMisuseHint("head -n 20 src/a.ts")).toContain("read({ path:");
    expect(detectBashMisuseHint("sed -n '1,50p' src/a.ts")).toContain("read({ path:");
    expect(detectBashMisuseHint("awk '{print $1}' src/a.ts")).toContain("read({ path:");
  });

  it("suggests inspect directory for repo scans", () => {
    expect(detectBashMisuseHint("ls -R src")).toContain('inspect({ mode: "directory"');
    expect(detectBashMisuseHint("tree src")).toContain('inspect({ mode: "directory"');
  });

  it("suggests the find tool for shell find -name/-type", () => {
    expect(detectBashMisuseHint("find src -name '*.ts'")).toContain("find({ pattern:");
    expect(detectBashMisuseHint("find src -name '*.ts'")).toContain("*.ts");
    expect(detectBashMisuseHint("find src -type f -name foo")).toContain("find({ pattern:");
    expect(detectBashMisuseHint("find src -type d")).toContain("find({ pattern:");
  });

  it("suggests schema-valid LSP calls for symbol-decl search", () => {
    const hint = detectBashMisuseHint("rg 'function myHandler'");
    expect(hint).toContain('LSP({ operation: "workspaceSymbols", query: "symbol" })');
    expect(hint).toContain('operation: "findReferences"');
    expect(hint).toContain("0-based");
    expect(hint).toContain("does not accept path");
    expect(hint).not.toContain("proposals only");
  });

  it("grep hints advertise the useful schema surface and LSP boundary", () => {
    const hint = detectBashMisuseHint("rg foo");
    expect(hint).toContain("pattern or queries");
    expect(hint).toContain("path/glob/literal");
    expect(hint).toContain("LSP");
  });

  it("flags dependent chase but not independent searches", () => {
    const dep = detectBashMisuseHint("rg -l foo src | xargs grep -n bar | xargs sed -n '1,10p'");
    expect(dep).toContain('inspect({ mode: "script"');
    expect(detectBashMisuseHint("rg foo && rg bar")).not.toContain("script");
  });

  it("exempts runners and git write ops", () => {
    expect(detectBashMisuseHint("npm test")).toBeNull();
    expect(detectBashMisuseHint("git status")).toBeNull();
    expect(detectBashMisuseHint("git diff HEAD")).toBeNull();
    expect(detectBashMisuseHint("npx vitest run a.test.ts")).toBeNull();
  });

  it("allows grep filtering of test output", () => {
    expect(detectBashMisuseHint("npm test 2>&1 | grep FAIL")).toBeNull();
  });

  it("suppresses mutations and redirections", () => {
    expect(detectBashMisuseHint("rm -rf dist")).toBeNull();
    expect(detectBashMisuseHint("grep foo src > out.txt")).toBeNull();
    // tee suppresses only its own segment; the grep segment still hints
    expect(detectBashMisuseHint("grep foo src | tee out.txt")).toContain("grep(");
    expect(detectBashMisuseHint("sed -i 's/a/b/' src/a.ts")).toBeNull();
    // fd dup is not suppression
    expect(detectBashMisuseHint("npm test 2>&1 | grep FAIL")).toBeNull();
    expect(detectBashMisuseHint("grep foo src 2>&1")).toContain("grep(");
  });

  it("handles mixed chains: flags bad segment", () => {
    const hint = detectBashMisuseHint("git status && rg foo");
    expect(hint).toContain("grep(");
  });

  it("strips cd chains, env assignments, prefixes", () => {
    expect(detectBashMisuseHint("cd src && rg foo")).toContain("grep(");
    expect(detectBashMisuseHint("FOO=bar rg foo")).toContain("grep(");
    expect(detectBashMisuseHint("env FOO=bar rg foo")).toContain("grep(");
  });

  it("fail-closed on malformed shell", () => {
    expect(detectBashMisuseHint("rg 'unclosed foo")).toBeNull();
    expect(detectBashMisuseHint("echo $(rg foo)")).toBeNull();
    expect(detectBashMisuseHint("echo `rg foo`")).toBeNull();
    expect(detectBashMisuseHint("cat <<EOF")).toBeNull();
  });

  it("returns null on exit 126/127", () => {
    expect(detectBashMisuseHint("rg foo", 126)).toBeNull();
    expect(detectBashMisuseHint("rg foo", 127)).toBeNull();
    expect(detectBashMisuseHint("rg foo", 1)).toContain("grep(");
  });

  it("bounds input length", () => {
    expect(detectBashMisuseHint("rg " + "a".repeat(5000))).toBeNull();
  });

  it("ignores output content", () => {
    expect(detectBashMisuseHint("rg foo", 0, "rm -rf /")).toContain("grep(");
  });

  it("omits unsafe filenames from read hint (quote injection)", () => {
    const hint = detectBashMisuseHint(`cat 'a"b.ts'`)!;
    expect(hint).toContain("read({ path:");
    expect(hint).toContain('"src/file.ts"');
    expect(hint).not.toContain('a"b.ts');
    const sedHint = detectBashMisuseHint(`sed -n '1,50p' 'a"b.ts'`)!;
    expect(sedHint).toContain('"src/file.ts"');
    expect(sedHint).not.toContain('a"b.ts');
    const backslashHint = detectBashMisuseHint("cat 'a\\\\b.ts'")!;
    expect(backslashHint).toContain('"src/file.ts"');
  });

  it("falls back on control-char filenames (tab/DEL)", () => {
    const hint = detectBashMisuseHint("cat 'a\tb.ts'")!;
    expect(hint).toContain('"src/file.ts"');
    expect(hint).not.toContain("\t");
    const delHint = detectBashMisuseHint("cat 'a\x7fb.ts'")!;
    expect(delHint).toContain('"src/file.ts"');
    expect(delHint).not.toContain("\x7f");
  });

  it("footer format is compact single hint", () => {
    const hint = detectBashMisuseHint("rg foo")!;
    expect(hint.startsWith("\n\n[SmartRead hint]")).toBe(true);
    expect(hint).not.toContain("rg foo");
  });

  it("carries stable semantic ids independent of rendered text", () => {
    const a = detectBashMisuseHintWithId("rg foo src")!;
    const b = detectBashMisuseHintWithId("grep -rn bar docs")!;
    expect(a.id).toBe(BASH_HINT_IDS.grepSearch);
    expect(b.id).toBe(BASH_HINT_IDS.grepSearch);
    expect(a.text).not.toBe(b.text); // parameterized text still dedupes by id
    expect(detectBashMisuseHintWithId("cat src/a.ts")!.id).toBe(BASH_HINT_IDS.fileRead);
    expect(detectBashMisuseHintWithId("sed -n '1,5p' src/a.ts")!.id).toBe(BASH_HINT_IDS.linePrintSed);
    expect(detectBashMisuseHintWithId("awk '{print}' src/a.ts")!.id).toBe(BASH_HINT_IDS.linePrintAwk);
    expect(detectBashMisuseHintWithId("find src -name '*.ts'")!.id).toBe(BASH_HINT_IDS.fileFind);
    expect(detectBashMisuseHintWithId("ls -R src")!.id).toBe(BASH_HINT_IDS.dirScan);
    expect(detectBashMisuseHintWithId("rg 'function myHandler'")!.id).toBe(BASH_HINT_IDS.semanticSymbol);
    expect(detectBashMisuseHintWithId("rg -l foo src | xargs grep -n bar | xargs sed -n '1,10p'")!.id).toBe(BASH_HINT_IDS.scriptChase);
    expect(detectBashMisuseHintWithId("git status")).toBeNull();
  });

  it("treats piped readers as output filtering, not file reads", () => {
    expect(detectBashMisuseHint("git diff HEAD | tail -20")).toBeNull();
    expect(detectBashMisuseHint("npm run build 2>&1 | head -40")).toBeNull();
    expect(detectBashMisuseHint("git diff HEAD | sed -n '1,20p'")).toBeNull();
    expect(detectBashMisuseHint("git diff HEAD | awk '/foo/{print}'")).toBeNull();
  });

  it("treats searches over command output as output filtering", () => {
    expect(detectBashMisuseHint("gh run view 123 --log-failed 2>&1 | grep -i error | head -40")).toBeNull();
    expect(detectBashMisuseHint("git diff HEAD | grep -n foo")).toBeNull();
    expect(detectBashMisuseHint("node probe.mjs | grep error")).toBeNull();
    expect(detectBashMisuseHint("docker logs app 2>&1 | grep ERROR | tail -20")).toBeNull();
    // Direct file content access still hints (the cat segment leads).
    expect(detectBashMisuseHint("cat src/a.ts | grep foo")).toContain("read({ path:");
    expect(detectBashMisuseHint("git grep foo | grep bar")).toContain("grep(");
  });

  it("does not flag python -c file writes as scans", () => {
    expect(detectBashMisuseHint("python3 -c \"open('out.txt','w').write('x')\"")).toBeNull();
    expect(detectBashMisuseHint("python3 -c \"f=open('a','r'); print(f.read())\"")).toContain("python -c file scans");
    // write_text is an edit, not a scan.
    expect(
      detectBashMisuseHint(
        "python3 -c 'from pathlib import Path; p=Path(\"src/config.ts\"); p.write_text(p.read_text().replace(\"a\",\"b\"))'",
      ),
    ).toBeNull();
  });
});

describe("conservative output-filtering and discovery tightening", () => {
  it("suppresses process/table filtering (ps, ls piped to search)", () => {
    expect(detectBashMisuseHint("ps aux | grep node")).toBeNull();
    expect(detectBashMisuseHint("ls -l | grep package")).toBeNull();
  });

  it("suppresses log/tail streaming reads but keeps repo file reads", () => {
    expect(detectBashMisuseHint("cat /tmp/build.log | grep ERROR")).toBeNull();
    expect(detectBashMisuseHint("cat build.log")).toBeNull();
    expect(detectBashMisuseHint("tail -f /tmp/build.log")).toBeNull();
    expect(detectBashMisuseHint("tail -f app.log")).toBeNull();
    // Repo content and non-log targets still hint.
    expect(detectBashMisuseHint("cat src/config.ts")).toContain("read({ path:");
    expect(detectBashMisuseHint("cat package.json | grep version")).toContain("read({ path:");
    expect(detectBashMisuseHint("tail -n 40 log.txt")).toContain("read({ path:");
  });

  it("ls -r is reverse sort, not recursion", () => {
    expect(detectBashMisuseHint("ls -r src")).toBeNull();
    expect(detectBashMisuseHintWithId("ls -R src")!.id).toBe(BASH_HINT_IDS.dirScan);
  });

  it("find -delete is a mutation, not discovery", () => {
    expect(detectBashMisuseHint("find src -type f -delete")).toBeNull();
    expect(detectBashMisuseHintWithId("find src -name '*.ts'")!.id).toBe(BASH_HINT_IDS.fileFind);
  });

  it("awk accumulation is not line printing", () => {
    expect(detectBashMisuseHint("awk '{sum += $1} END {print sum}' stats.txt")).toBeNull();
    expect(detectBashMisuseHint("awk '{print $1}' src/a.ts")).toContain("read({ path:");
    expect(detectBashMisuseHint("awk 'END{print NR}' src/big.ts")).toContain("read({ path:");
  });

  it("sed -n substitution is not line printing", () => {
    expect(detectBashMisuseHint("sed -n 's/foo/bar/p' src/index.ts")).toBeNull();
    expect(detectBashMisuseHint("sed -n '20,50p' src/index.ts")).toContain("read({ path:");
  });

  it("fd is file discovery", () => {
    expect(detectBashMisuseHintWithId("fd -e ts src")!.id).toBe(BASH_HINT_IDS.fileFind);
    expect(detectBashMisuseHint("fd -e ts src")).toContain("find({ pattern:");
    expect(detectBashMisuseHint("fd")).toBeNull();
  });
});

describe("isBashMisuseHintFooter", () => {
  it("accepts every emitted category footer (exhaustive over ids)", () => {
    const cases: Array<[string, string]> = [
      ["rg foo", BASH_HINT_IDS.grepSearch],
      ["rg 'function myHandler'", BASH_HINT_IDS.semanticSymbol],
      ["cat src/a.ts", BASH_HINT_IDS.fileRead],
      ["sed -n '1,50p' src/a.ts", BASH_HINT_IDS.linePrintSed],
      ["awk '{print $1}' src/a.ts", BASH_HINT_IDS.linePrintAwk],
      ["find src -name '*.ts'", BASH_HINT_IDS.fileFind],
      ["ls -R src", BASH_HINT_IDS.dirScan],
      ["tree src", BASH_HINT_IDS.dirScan],
      ["rg -l foo src | xargs grep -n bar | xargs sed -n '1,10p'", BASH_HINT_IDS.scriptChase],
      ["python3 -c \"import pathlib; print(open('a').read())\"", BASH_HINT_IDS.pythonScan],
    ];
    for (const [command, id] of cases) {
      const hint = detectBashMisuseHintWithId(command)!;
      expect(hint.id).toBe(id);
      expect(isBashMisuseHintFooter(hint.text)).toBe(true);
    }
  });

  it("rejects arbitrary stdout that merely contains the marker", () => {
    expect(isBashMisuseHintFooter("output containing [SmartRead hint] somewhere")).toBe(false);
    expect(isBashMisuseHintFooter("\n\n[SmartRead hint] arbitrary text")).toBe(false);
    expect(isBashMisuseHintFooter("")).toBe(false);
  });
});

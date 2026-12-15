import { checkFiles, frontmatterKeys, hookVerdict, lineCount } from "./claude-layout.ts";

function eq<T>(actual: T, expected: T) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`expected ${e}\n     got ${a}`);
}

function run(tree: Record<string, string>, user = false, maxLines = 200) {
  return checkFiles(Object.keys(tree), (p) => Promise.resolve(tree[p]), { user, maxLines })
    .then((fs) => fs.map((f) => `${f.level} ${f.path}`));
}

Deno.test("frontmatterKeys reads top-level keys only", () => {
  eq(frontmatterKeys("---\nname: a\ndescription: b\nhooks:\n  PreToolUse: x\n---\nbody"), ["name", "description", "hooks"]);
  eq(frontmatterKeys("# no frontmatter"), null);
  eq(frontmatterKeys("---\nname: a\n"), null);
});

Deno.test("lineCount", () => {
  eq(lineCount(""), 0);
  eq(lineCount("a\nb\n"), 2);
  eq(lineCount("a\nb"), 2);
});

Deno.test("a conforming project passes", async () => {
  eq(await run({
    ".claude/CLAUDE.md": "# hi\n",
    ".claude/settings.json": "{}",
    ".claude/rules/testing.md": "---\npaths:\n  - \"**/*.test.ts\"\n---\n",
    ".claude/rules/sub/deep.md": "plain",
    ".claude/skills/templates/SKILL.md": "---\nname: templates\ndescription: d\n---\n",
    ".claude/skills/templates/reference.md": "x",
    ".claude/agents/reviewer.md": "---\nname: reviewer\ndescription: d\ndisallowedTools: Edit\n---\n",
    ".claude/hooks/guard.sh": "#!/bin/sh",
    "apps/cli/CLAUDE.md": "nested ok\n",
    ".mcp.json": "{}",
  }), []);
});

Deno.test("off-layout files and bad frontmatter fail", async () => {
  eq(await run({
    ".claude/CLAUDE.md": "x\n",
    ".claude/patterns.md": "x",
    ".claude/CONVENTIONS.md": "x",
    ".claude/rules/a.md": "---\nglobs: x\n---\n",
    ".claude/skills/loose.md": "x",
    ".claude/skills/nosk/notes.md": "x",
    ".claude/agents/a.md": "---\nname: a\n---\n",
    ".claude/settings.local.json": "{}",
    ".claude/worktrees/agent-1/x.ts": "",
    "CLAUDE.md": "root\n",
  }), [
    "error .claude/patterns.md",
    "error .claude/CONVENTIONS.md",
    "error .claude/rules/a.md",
    "error .claude/skills/loose.md",
    "error .claude/agents/a.md",
    "error .claude/settings.local.json",
    "error .claude/worktrees/agent-1/x.ts",
    "error .claude/skills/nosk",
    "error CLAUDE.md",
  ]);
});

Deno.test("CLAUDE.md size: warn over 200, fail over the ceiling", async () => {
  const big = "x\n".repeat(250);
  eq(await run({ ".claude/CLAUDE.md": big }), ["error .claude/CLAUDE.md"]);
  eq(await run({ ".claude/CLAUDE.md": big }, false, 300), ["warn .claude/CLAUDE.md"]);
});

Deno.test("user scope allows hooks, README and tools but not stray files", async () => {
  eq(await run({
    "CLAUDE.md": "x\n",
    "settings.json": "{}",
    "README.md": "x",
    ".gitignore": "/*",
    "hooks/env-guard.sh": "",
    "tools/claude-layout.ts": "",
    "themes/dark.json": "{}",
    "skills/wrap-up/SKILL.md": "---\nname: wrap-up\ndescription: d\nallowed-tools: Bash\n---\n",
    "notes.txt": "",
  }, true), ["error notes.txt"]);
});

Deno.test("hook blocks undocumented project paths only", () => {
  const home = "/Users/ben";
  eq(hookVerdict("/repo/.claude/rules/x.md", home), null);
  eq(hookVerdict("/repo/.claude/skills/t/SKILL.md", home), null);
  eq(hookVerdict("/repo/.claude/worktrees/agent-1/src/a.ts", home), null);
  eq(hookVerdict("/repo/.claude/worktrees/agent-1/.claude/rules/a.md", home), null);
  eq(hookVerdict("/repo/src/a.ts", home), null);
  eq(hookVerdict("/Users/ben/.claude/projects/p/memory/MEMORY.md", home), null);
  eq(typeof hookVerdict("/repo/.claude/patterns.md", home), "string");
  eq(typeof hookVerdict("/repo/.claude/worktrees/agent-1/.claude/notes.md", home), "string");
  eq(typeof hookVerdict("/repo/.claude/skills/loose.md", home), "string");
});

#!/usr/bin/env -S deno run --allow-read --allow-run=git
/**
 * claude-layout: checks that a repo's Claude Code files follow the layout in
 * https://code.claude.com/docs/en/claude-directory, plus Ben's house rules.
 *
 * Source of truth: benlaird/claude-config, tools/claude-layout.ts. Other repos
 * keep a pinned copy; update it by copying the file over, never by editing the
 * copy.
 *
 * Usage:
 *   deno run --allow-read --allow-run=git claude-layout.ts [dir] [options]
 *
 * Options:
 *   --user             Check a user config dir (~/.claude) instead of a project.
 *   --max-lines=N      Fail when a CLAUDE.md is longer than N lines (default 200).
 *                      A CLAUDE.md over 200 lines but within N is a warning.
 *   --hook             Run as a Claude Code PreToolUse hook: read the hook's JSON
 *                      on stdin and block a Write/Edit that would create a file
 *                      in a project .claude/ outside the documented layout.
 *                      Needs only --allow-env=HOME:
 *                      deno run --allow-env=HOME claude-layout.ts --hook
 *
 * Exit codes: 0 ok (warnings allowed), 1 errors found, 2 hook block.
 */

const TARGET_LINES = 200;

/** Entries allowed directly inside a project's `.claude/`. */
const PROJECT_ENTRIES: Record<string, "file" | "dir"> = {
  "CLAUDE.md": "file",
  "settings.json": "file",
  "settings.local.json": "file",
  "rules": "dir",
  "skills": "dir",
  "commands": "dir",
  "agents": "dir",
  "output-styles": "dir",
  "workflows": "dir",
  "agent-memory": "dir",
  // Not in the docs page, but the hooks docs run scripts from
  // $CLAUDE_PROJECT_DIR/.claude/hooks/, and settings.json points at them.
  "hooks": "dir",
  // Written by Claude Code itself; must be gitignored.
  "worktrees": "dir",
  "scheduled_tasks.lock": "file",
};

/** Entries allowed at the top of a user config dir (~/.claude), when tracked. */
const USER_ENTRIES: Record<string, "file" | "dir"> = {
  "CLAUDE.md": "file",
  "settings.json": "file",
  "keybindings.json": "file",
  "rules": "dir",
  "skills": "dir",
  "commands": "dir",
  "agents": "dir",
  "output-styles": "dir",
  "workflows": "dir",
  "themes": "dir",
  "agent-memory": "dir",
  "hooks": "dir",
  // Repo plumbing for the config repo itself.
  "README.md": "file",
  ".gitignore": "file",
  ".gitlab-ci.yml": "file",
  "tools": "dir",
};

const SKILL_KEYS = [
  "name", "description", "when_to_use", "argument-hint", "arguments",
  "disable-model-invocation", "user-invocable", "allowed-tools",
  "disallowed-tools", "model", "effort", "context", "agent", "background",
  "hooks", "paths", "shell", "metadata", "license", "compatibility",
];
const COMMAND_KEYS = SKILL_KEYS.filter((k) => k !== "name" && k !== "paths");
const AGENT_KEYS = [
  "name", "description", "tools", "disallowedTools", "model",
  "permissionMode", "maxTurns", "autoCompactWindow", "skills", "mcpServers",
  "hooks", "memory", "background", "effort", "isolation", "color",
  "initialPrompt", "omitClaudeMd", "experimental",
];
const OUTPUT_STYLE_KEYS = [
  "name", "description", "keep-coding-instructions", "force-for-plugin",
];
const RULE_KEYS = ["paths"];

/** Paths a project's own .gitignore must ignore. */
const MUST_IGNORE = [
  ".claude/settings.local.json",
  ".claude/worktrees/",
  "CLAUDE.local.md",
];

export interface Finding {
  level: "error" | "warn";
  path: string;
  message: string;
}

export interface Options {
  user: boolean;
  maxLines: number;
}

// ---------------------------------------------------------------------------
// Pure checks (no I/O), so they can be tested with an in-memory file list.
// ---------------------------------------------------------------------------

/** Top-level YAML keys of a Markdown file's frontmatter, or null if none. */
export function frontmatterKeys(text: string): string[] | null {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return null;
  const keys: string[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "---") return keys;
    const m = /^([A-Za-z_][\w-]*)\s*:/.exec(line);
    if (m) keys.push(m[1]);
  }
  return null; // unterminated
}

export function lineCount(text: string): number {
  if (text === "") return 0;
  const n = text.split("\n").length;
  return text.endsWith("\n") ? n - 1 : n;
}

/**
 * Check a set of files. `files` maps repo-relative paths (posix) to a reader.
 * For a project, paths are relative to the repo root; for --user, relative to
 * ~/.claude.
 */
export async function checkFiles(
  files: string[],
  read: (path: string) => Promise<string>,
  opts: Options,
): Promise<Finding[]> {
  const out: Finding[] = [];
  const err = (path: string, message: string) =>
    out.push({ level: "error", path, message });
  const warn = (path: string, message: string) =>
    out.push({ level: "warn", path, message });

  // In project mode, look at files under .claude/; in user mode, all files.
  const prefix = opts.user ? "" : ".claude/";
  const entries = opts.user ? USER_ENTRIES : PROJECT_ENTRIES;
  const inConfig = files.filter((f) => f.startsWith(prefix));

  for (const f of inConfig) {
    const rel = f.slice(prefix.length);
    const [top, ...rest] = rel.split("/");
    const kind = entries[top];
    if (!kind) {
      err(f, `"${top}" is not part of the documented ${opts.user ? "~/.claude" : ".claude/"} layout`);
      continue;
    }
    if (kind === "file" && rest.length > 0) {
      err(f, `"${top}" should be a file, not a folder`);
      continue;
    }
    if (!opts.user && (top === "worktrees" || top === "settings.local.json" || top === "scheduled_tasks.lock")) {
      err(f, `"${top}" is personal or generated and must not be committed`);
      continue;
    }
    const sub = rest.join("/");
    switch (top) {
      case "rules":
        if (!sub.endsWith(".md")) err(f, "rules/ holds only .md files");
        else await checkKeys(f, RULE_KEYS, false);
        break;
      case "commands":
        if (!sub.endsWith(".md")) err(f, "commands/ holds only .md files");
        else await checkKeys(f, COMMAND_KEYS, false);
        break;
      case "agents":
        if (rest.length !== 1 || !sub.endsWith(".md")) err(f, "agents/ holds only <name>.md files");
        else await checkKeys(f, AGENT_KEYS, true, ["name", "description"]);
        break;
      case "output-styles":
        if (rest.length !== 1 || !sub.endsWith(".md")) err(f, "output-styles/ holds only <name>.md files");
        else await checkKeys(f, OUTPUT_STYLE_KEYS, false);
        break;
      case "workflows":
        if (rest.length !== 1 || !sub.endsWith(".js")) err(f, "workflows/ holds only <name>.js files");
        break;
      case "themes":
        if (rest.length !== 1 || !sub.endsWith(".json")) err(f, "themes/ holds only <name>.json files");
        break;
      case "skills":
        if (rest.length < 2) err(f, "a skill is a folder: skills/<name>/SKILL.md");
        else if (rest.length === 2 && rest[1] === "SKILL.md") {
          await checkKeys(f, SKILL_KEYS, true, ["description"]);
        }
        break;
      case "agent-memory":
        if (rest.length < 2) err(f, "agent memory lives in agent-memory/<agent-name>/");
        break;
    }
  }

  // Every skill folder needs a SKILL.md.
  const skillDirs = new Set(
    inConfig
      .map((f) => f.slice(prefix.length).split("/"))
      .filter((p) => p[0] === "skills" && p.length >= 3)
      .map((p) => `${prefix}skills/${p[1]}`),
  );
  for (const d of skillDirs) {
    if (!files.includes(`${d}/SKILL.md`)) err(d, "skill folder has no SKILL.md");
  }

  // CLAUDE.md placement and size.
  if (!opts.user && files.includes("CLAUDE.md")) {
    err("CLAUDE.md", "project instructions live in .claude/CLAUDE.md, not at the repo root");
  }
  if (files.includes("CLAUDE.local.md")) {
    err("CLAUDE.local.md", "CLAUDE.local.md is personal and must not be committed");
  }
  for (const f of files.filter((f) => f === "CLAUDE.md" || f.endsWith("/CLAUDE.md"))) {
    if (f.includes("/worktrees/")) continue;
    const n = lineCount(await read(f));
    if (n > opts.maxLines) {
      err(f, `${n} lines, over the ceiling of ${opts.maxLines}; move topic material into path-scoped .claude/rules/`);
    } else if (n > TARGET_LINES) {
      warn(f, `${n} lines, over the ${TARGET_LINES}-line target`);
    }
  }

  return out;

  async function checkKeys(
    f: string,
    allowed: string[],
    required: boolean,
    mustHave: string[] = [],
  ) {
    const keys = frontmatterKeys(await read(f));
    if (keys === null) {
      if (required) err(f, "missing frontmatter");
      return;
    }
    for (const k of keys) {
      if (!allowed.includes(k)) err(f, `frontmatter key "${k}" is not documented for this file type`);
    }
    for (const k of mustHave) {
      if (!keys.includes(k)) err(f, `frontmatter needs "${k}"`);
    }
  }
}

// ---------------------------------------------------------------------------
// Hook mode
// ---------------------------------------------------------------------------

/**
 * Decide whether writing `filePath` is allowed. Returns a reason to block, or
 * null. Only project .claude/ dirs are policed; the user's own ~/.claude also
 * holds app data (projects/, plans/, ...) that Claude Code writes itself.
 */
export function hookVerdict(filePath: string, home: string | undefined): string | null {
  const norm = filePath.replaceAll("\\", "/");
  const idx = norm.lastIndexOf("/.claude/");
  if (idx < 0) return null;
  const base = norm.slice(0, idx);
  if (home && base === home.replaceAll("\\", "/").replace(/\/$/, "")) return null;
  const rel = norm.slice(idx + "/.claude/".length);
  const [top, ...rest] = rel.split("/");
  const kind = PROJECT_ENTRIES[top];
  if (!kind) {
    return `${filePath}: "${top}" is not part of the documented .claude/ layout ` +
      `(https://code.claude.com/docs/en/claude-directory). Put instructions in ` +
      `.claude/CLAUDE.md or .claude/rules/<topic>.md, long reference material in a ` +
      `skill folder, and anything else outside .claude/.`;
  }
  if (kind === "file" && rest.length > 0) return `${filePath}: "${top}" should be a file`;
  if (top === "skills" && rest.length < 2) {
    return `${filePath}: a skill is a folder, skills/<name>/SKILL.md`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// I/O
// ---------------------------------------------------------------------------

async function git(dir: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  const r = await new Deno.Command("git", { args: ["-C", dir, ...args], stdout: "piped", stderr: "null" }).output();
  return { ok: r.success, out: new TextDecoder().decode(r.stdout) };
}

async function checkGitignore(dir: string): Promise<Finding[]> {
  const out: Finding[] = [];
  for (const p of MUST_IGNORE) {
    // -v names the file that ignores the path; only the repo's own .gitignore
    // counts, since .git/info/exclude and global excludes don't travel.
    const probe = p.endsWith("/") ? `${p}probe` : p;
    const r = await git(dir, ["check-ignore", "-v", "--no-index", probe]);
    const source = r.out.split(":")[0];
    if (!r.ok || !source.endsWith(".gitignore") || source.includes("/.git/")) {
      out.push({ level: "error", path: ".gitignore", message: `must ignore ${p}` });
    }
  }
  return out;
}

async function trackedFiles(dir: string): Promise<string[]> {
  const r = await git(dir, ["ls-files", "-z"]);
  if (!r.ok) throw new Error(`${dir} is not a git repository`);
  return r.out.split("\0").filter(Boolean);
}

async function runHook(): Promise<number> {
  const input = JSON.parse(await new Response(Deno.stdin.readable).text());
  const ti = input?.tool_input ?? {};
  const path: string | undefined = ti.file_path ?? ti.notebook_path;
  if (!path) return 0;
  const reason = hookVerdict(path, Deno.env.get("HOME"));
  if (!reason) return 0;
  console.error(reason);
  return 2;
}

async function main(args: string[]): Promise<number> {
  if (args.includes("--hook")) return await runHook();
  const opts: Options = { user: args.includes("--user"), maxLines: TARGET_LINES };
  let dir = ".";
  for (const a of args) {
    const m = /^--max-lines=(\d+)$/.exec(a);
    if (m) opts.maxLines = Number(m[1]);
    else if (!a.startsWith("--")) dir = a;
  }
  const files = await trackedFiles(dir);
  const findings = await checkFiles(files, (p) => Deno.readTextFile(`${dir}/${p}`), opts);
  if (!opts.user) findings.push(...(await checkGitignore(dir)));

  for (const f of findings) {
    console.log(`${f.level === "error" ? "error" : "warn "}  ${f.path}: ${f.message}`);
  }
  const errors = findings.filter((f) => f.level === "error").length;
  const warns = findings.length - errors;
  console.log(
    errors === 0
      ? `claude-layout: ok${warns ? ` (${warns} warning${warns > 1 ? "s" : ""})` : ""}`
      : `claude-layout: ${errors} error${errors > 1 ? "s" : ""}, ${warns} warning${warns === 1 ? "" : "s"}. See https://code.claude.com/docs/en/claude-directory`,
  );
  return errors === 0 ? 0 : 1;
}

if (import.meta.main) Deno.exit(await main(Deno.args));

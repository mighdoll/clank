import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { toSlash } from "../src/FsUtil.ts";
import {
  isEdited,
  parseMarker,
  renderRuleCopy,
  stripMarker,
} from "../src/RuleCopies.ts";
import {
  clank,
  clankExec,
  isSymlink,
  pathExists,
  type TestContext,
  withTestEnv,
  writeFileWithDir,
} from "./Helpers.ts";

const source = "/overlay/global/claude/rules/style.md";
const frontmatter = `---
paths:
  - "**/*.ts"
---
`;
const withFrontmatter = `${frontmatter}
Use short names.
`;

/** @return true if a copy's text was edited since clank wrote it */
function edited(text: string): boolean {
  const marker = parseMarker(text);
  if (!marker) throw new Error("not a rule copy");
  return isEdited({ text, marker });
}

/** Get path in overlay for current project */
function overlay(ctx: TestContext, ...segments: string[]) {
  return join(ctx.overlayDir, "targets/my-project", ...segments);
}

function globalOverlay(ctx: TestContext, ...segments: string[]) {
  return join(ctx.overlayDir, "global", ...segments);
}

function rule(ctx: TestContext, name: string) {
  return join(ctx.targetDir, ".claude/rules", name);
}

async function initAndLink(ctx: TestContext): Promise<void> {
  await clankExec(["init", ctx.overlayDir, "--config", ctx.configPath]);
  await clank(ctx, "link");
}

/** Write a project rule to the overlay and link it */
async function linkRule(
  ctx: TestContext,
  name: string,
  content: string,
): Promise<string> {
  const overlayPath = overlay(ctx, "claude/rules", name);
  await writeFileWithDir(overlayPath, content);
  await clank(ctx, "link");
  return overlayPath;
}

// --- Unit tests for pure functions ---

test("renderRuleCopy puts the marker after the frontmatter", () => {
  const copy = renderRuleCopy(withFrontmatter, source);
  expect(copy.startsWith(`${frontmatter}<!-- Copied by clank from `)).toBe(
    true,
  );
  expect(parseMarker(copy)?.source).toBe(source);
  expect(edited(copy)).toBe(false);
});

test("renderRuleCopy puts the marker first without frontmatter", () => {
  const copy = renderRuleCopy("Plain rule.\n", source);
  expect(copy).toMatch(/^<!-- Copied by clank from .*-->\nPlain rule\.\n$/);
});

test("renderRuleCopy keeps the marker off a closing fence at end of file", () => {
  const copy = renderRuleCopy("---\npaths: x\n---", source);
  expect(copy.split("\n")[2]).toBe("---");
  expect(copy.split("\n")[3]).toMatch(/^<!-- Copied by clank/);
});

test("isEdited detects a changed copy", () => {
  const copy = renderRuleCopy(withFrontmatter, source);
  expect(edited(copy.replace("short", "long"))).toBe(true);
});

test("stripMarker recovers the source content", () => {
  for (const content of [withFrontmatter, "Plain rule.\n"]) {
    expect(stripMarker(renderRuleCopy(content, source))).toBe(content);
  }
});

test("parseMarker returns null for a file clank didn't write", () => {
  expect(parseMarker(withFrontmatter)).toBeNull();
});

// --- Link ---

test.concurrent("link writes global and project rules as copies", () =>
  withTestEnv(async (ctx) => {
    await initAndLink(ctx);
    const globalPath = globalOverlay(ctx, "claude/rules/style.md");
    await writeFileWithDir(globalPath, withFrontmatter);
    const projectPath = await linkRule(ctx, "testing.md", "Write tests.\n");

    for (const [name, overlayPath] of [
      ["style.md", globalPath],
      ["testing.md", projectPath],
    ]) {
      expect(await isSymlink(rule(ctx, name))).toBe(false);
      const expected = renderRuleCopy(
        await readFile(overlayPath, "utf-8"),
        overlayPath,
      );
      expect(await readFile(rule(ctx, name), "utf-8")).toBe(expected);
    }
  }));

test.concurrent("link replaces a rule symlink without touching its source", () =>
  withTestEnv(async (ctx) => {
    await initAndLink(ctx);
    const overlayPath = overlay(ctx, "claude/rules/testing.md");
    await writeFileWithDir(overlayPath, "Write tests.\n");
    await mkdir(join(ctx.targetDir, ".claude/rules"), { recursive: true });
    await symlink(overlayPath, rule(ctx, "testing.md"));

    await clank(ctx, "link");

    expect(await isSymlink(rule(ctx, "testing.md"))).toBe(false);
    expect(await readFile(overlayPath, "utf-8")).toBe("Write tests.\n");
  }));

test.concurrent("check reports a stale copy and link refreshes it", () =>
  withTestEnv(async (ctx) => {
    await initAndLink(ctx);
    const overlayPath = await linkRule(ctx, "testing.md", "Write tests.\n");
    await writeFile(overlayPath, "Write more tests.\n");

    const { stdout } = await clank(ctx, "check");
    expect(stdout).toContain("Rule copies older than their source");
    expect(stdout).toContain(".claude/rules/testing.md");

    await clank(ctx, "link");
    const copy = await readFile(rule(ctx, "testing.md"), "utf-8");
    expect(copy).toContain("Write more tests.");
    // neither stale nor reported as a file clank doesn't manage
    const after = await clank(ctx, "check");
    expect(after.stdout).not.toContain(".claude/rules/testing.md");
  }));

test.concurrent("link copies a rule name used at two scopes to two files", () =>
  withTestEnv(async (ctx) => {
    await initAndLink(ctx);
    const globalPath = globalOverlay(ctx, "claude/rules/testing.md");
    await writeFileWithDir(globalPath, "Global.\n");
    const projectPath = await linkRule(ctx, "testing.md", "Project.\n");
    await clank(ctx, "link");

    const globalCopy = await readFile(rule(ctx, "testing.md"), "utf-8");
    const projectCopy = await readFile(
      rule(ctx, "testing-project.md"),
      "utf-8",
    );
    expect(parseMarker(globalCopy)?.source).toBe(toSlash(globalPath));
    expect(parseMarker(projectCopy)?.source).toBe(toSlash(projectPath));
  }));

test.concurrent("link keeps an edited copy and check reports it", () =>
  withTestEnv(async (ctx) => {
    await initAndLink(ctx);
    const overlayPath = await linkRule(ctx, "testing.md", "Write tests.\n");
    const copyPath = rule(ctx, "testing.md");
    const edited = `${await readFile(copyPath, "utf-8")}Local edit.\n`;
    await writeFile(copyPath, edited);
    await writeFile(overlayPath, "Write more tests.\n");

    const { stdout } = await clank(ctx, "link");
    expect(stdout).toContain(".claude/rules/testing.md (edited copy)");
    expect(await readFile(copyPath, "utf-8")).toBe(edited);

    const check = await clank(ctx, "check");
    expect(check.stdout).toContain("Rule copies edited in place");
    expect(check.stdout).toContain(`(source: ${toSlash(overlayPath)})`);
  }));

test.concurrent("link removes copies of removed rules, keeping edited ones", () =>
  withTestEnv(async (ctx) => {
    await initAndLink(ctx);
    const plainPath = overlay(ctx, "claude/rules/plain.md");
    await writeFileWithDir(plainPath, "Plain.\n");
    const editedPath = await linkRule(ctx, "edited.md", "Edited.\n");
    const editedCopy = rule(ctx, "edited.md");
    await writeFile(editedCopy, `${await readFile(editedCopy, "utf-8")}More.`);
    await rm(plainPath);
    await rm(editedPath);

    const { stdout } = await clank(ctx, "link");

    expect(await pathExists(rule(ctx, "plain.md"))).toBe(false);
    expect(await pathExists(editedCopy)).toBe(true);
    expect(stdout).toContain("edited.md (edited, rule removed)");
  }));

test.concurrent("link leaves a rules file that clank didn't write alone", () =>
  withTestEnv(async (ctx) => {
    await initAndLink(ctx);
    await writeFileWithDir(rule(ctx, "mine.md"), "My rule.\n");
    await writeFileWithDir(rule(ctx, "testing.md"), "Hand-written.\n");
    await linkRule(ctx, "testing.md", "From the overlay.\n");

    expect(await readFile(rule(ctx, "mine.md"), "utf-8")).toBe("My rule.\n");
    const kept = await readFile(rule(ctx, "testing.md"), "utf-8");
    expect(kept).toBe("Hand-written.\n");
  }));

test.concurrent("unlink removes copies but keeps edited ones", () =>
  withTestEnv(async (ctx) => {
    await initAndLink(ctx);
    await writeFileWithDir(overlay(ctx, "claude/rules/plain.md"), "Plain.\n");
    await linkRule(ctx, "edited.md", "Edited.\n");
    const editedCopy = rule(ctx, "edited.md");
    await writeFile(editedCopy, `${await readFile(editedCopy, "utf-8")}More.`);

    const { stdout } = await clank(ctx, "unlink");

    expect(await pathExists(rule(ctx, "plain.md"))).toBe(false);
    expect(await pathExists(editedCopy)).toBe(true);
    expect(stdout).toContain("Kept edited rule copies");
  }));

// --- Other commands ---

test.concurrent("add puts a rule in the overlay and leaves a copy", () =>
  withTestEnv(async (ctx) => {
    await initAndLink(ctx);
    await writeFileWithDir(rule(ctx, "new.md"), "Be brief.\n");

    await clank(ctx, "add .claude/rules/new.md");

    const overlayPath = overlay(ctx, "claude/rules/new.md");
    expect(await readFile(overlayPath, "utf-8")).toBe("Be brief.\n");
    expect(await isSymlink(rule(ctx, "new.md"))).toBe(false);
    const copy = await readFile(rule(ctx, "new.md"), "utf-8");
    expect(parseMarker(copy)?.source).toBe(toSlash(overlayPath));
  }));

test.concurrent("rm removes a rule copy and its source", () =>
  withTestEnv(async (ctx) => {
    await initAndLink(ctx);
    const overlayPath = await linkRule(ctx, "testing.md", "Write tests.\n");

    await clank(ctx, "rm .claude/rules/testing.md");

    expect(await pathExists(rule(ctx, "testing.md"))).toBe(false);
    expect(await pathExists(overlayPath)).toBe(false);
  }));

test.concurrent("mv moves a rule to global scope and rewrites its copy", () =>
  withTestEnv(async (ctx) => {
    await initAndLink(ctx);
    await linkRule(ctx, "testing.md", "Write tests.\n");

    await clank(ctx, "mv .claude/rules/testing.md --global");

    const globalPath = globalOverlay(ctx, "claude/rules/testing.md");
    expect(await readFile(globalPath, "utf-8")).toBe("Write tests.\n");
    const copy = await readFile(rule(ctx, "testing.md"), "utf-8");
    expect(parseMarker(copy)?.source).toBe(toSlash(globalPath));
  }));

test.concurrent("mv refuses to move an edited copy", () =>
  withTestEnv(async (ctx) => {
    await initAndLink(ctx);
    const overlayPath = await linkRule(ctx, "testing.md", "Write tests.\n");
    const copyPath = rule(ctx, "testing.md");
    await writeFile(copyPath, `${await readFile(copyPath, "utf-8")}Edit.`);

    await expect(
      clank(ctx, "mv .claude/rules/testing.md --global"),
    ).rejects.toThrow(/has edits that its source doesn't/);
    expect(await pathExists(overlayPath)).toBe(true);
  }));

test.concurrent("files lists a rule copy as linked", () =>
  withTestEnv(async (ctx) => {
    await initAndLink(ctx);
    await linkRule(ctx, "testing.md", "Write tests.\n");

    const { stdout } = await clank(ctx, "files --hidden --linked-only");

    expect(stdout).toContain(".claude/rules/testing.md");
  }));

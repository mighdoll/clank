import { createHash } from "node:crypto";
import { lstat, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import {
  ensureDir,
  fileExists,
  isSymlink,
  isTrackedRealFile,
  readFileIfExists,
  toSlash,
  walkDirectory,
} from "./FsUtil.ts";
import { type MapperContext, overlayToTarget, type Scope } from "./Mapper.ts";

/** Target folder whose files clank writes as copies rather than symlinks.
 *  Claude Code skips a rule that is a symlink to a file outside the project
 *  unless the project approves external includes, so each rule is copied in.
 *  A marker line names the overlay source, and `clank link` refreshes it. */
export const rulesDir = ".claude/rules";

/** The marker in a rule copy: the overlay file it was copied from, and a hash
 *  of the copy as written (hashed with a blank hash), which tells an edited
 *  copy from a stale one. */
export interface CopyMarker {
  source: string;
  hash: string;
}

/** A rule copy read from the target */
export interface RuleCopy {
  path: string;
  text: string;
  marker: CopyMarker;
}

/** How a copy compares with its overlay source. `unmapped` copies come from a
 *  rule that's gone or that doesn't apply to this target (e.g. another branch). */
export type CopyState = "fresh" | "stale" | "edited" | "unmapped";

/** A rule copy that `clank check` reports */
export interface CopyIssue {
  path: string;
  source: string;
  state: Exclude<CopyState, "fresh">;
}

/** A rule to copy into the target */
export interface RuleTarget {
  overlayPath: string;
  copyPath: string;
  scope: Scope;
}

/** What syncing a target's rule copies did. Paths are relative to the target. */
export interface RuleSync {
  copied: { path: string; scope: Scope }[];
  /** Files left alone, each with the reason */
  kept: string[];
  /** Real files tracked in git, left alone */
  tracked: string[];
  removed: string[];
}

const markerPattern =
  /^<!-- Copied by clank from (.+) \(([0-9a-f]{12})\)\. Edit the source, not this copy\. -->$/m;
const blankHash = "000000000000";
const frontmatterPattern = /^---\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/;

/** @return true if targetPath is inside the target's .claude/rules/ */
export function isRulePath(targetPath: string, targetRoot: string): boolean {
  return toSlash(relative(targetRoot, targetPath)).startsWith(`${rulesDir}/`);
}

/** @return a rule's copy: its content with a marker line after the
 *  frontmatter (Claude Code reads frontmatter only at the top of the file) */
export function renderRuleCopy(content: string, sourcePath: string): string {
  const source = toSlash(sourcePath);
  const hash = hashText(insertMarker(content, markerLine(source, blankHash)));
  return insertMarker(content, markerLine(source, hash));
}

/** @return the marker in a copy's text, or null if the text isn't a rule copy */
export function parseMarker(text: string): CopyMarker | null {
  const match = text.match(markerPattern);
  return match ? { source: match[1], hash: match[2] } : null;
}

/** @return true if a copy's text no longer hashes to the hash in its marker */
export function isEdited(copy: Pick<RuleCopy, "text" | "marker">): boolean {
  const { text, marker } = copy;
  const written = markerLine(marker.source, marker.hash);
  const blank = markerLine(marker.source, blankHash);
  return hashText(text.replace(written, () => blank)) !== marker.hash;
}

/** @return text without its rule copy marker line, if it has one */
export function stripMarker(text: string): string {
  const line = new RegExp(`${markerPattern.source}\\r?\\n?`, "m");
  return text.replace(line, "");
}

/** @return the rule copy at path, or null if it isn't a file with a copy marker */
export async function readRuleCopy(path: string): Promise<RuleCopy | null> {
  try {
    if (!(await lstat(path)).isFile()) return null;
    const text = await readFile(path, "utf-8");
    const marker = parseMarker(text);
    return marker ? { path, text, marker } : null;
  } catch {
    return null;
  }
}

/** Throw if path is a rule copy with edits its source lacks, which
 *  rewriting the copy would lose */
export async function assertNotEdited(path: string): Promise<void> {
  const copy = await readRuleCopy(path);
  if (copy && isEdited(copy)) {
    throw new Error(
      `${path} has edits that its source doesn't.\n` +
        `Move them to ${copy.marker.source} first.`,
    );
  }
}

/** Write the copy of an overlay rule. Replaces a symlink at copyPath (left by
 *  older clank versions) and skips the write when the copy is current. */
export async function writeRuleCopy(
  overlayPath: string,
  copyPath: string,
): Promise<void> {
  const text = renderRuleCopy(
    await readFile(overlayPath, "utf-8"),
    overlayPath,
  );
  // writing through the symlink would overwrite the overlay source
  if (await isSymlink(copyPath)) await unlink(copyPath);
  else if ((await readFileIfExists(copyPath)) === text) return;
  await ensureDir(dirname(copyPath));
  await writeFile(copyPath, text, "utf-8");
}

/** Copy each rule into the target, then remove copies of rules that are gone.
 *  Leaves edited copies, files clank didn't write, and git-tracked files alone. */
export async function syncRuleCopies(
  rules: RuleTarget[],
  targetRoot: string,
): Promise<RuleSync> {
  const sync: RuleSync = { copied: [], kept: [], tracked: [], removed: [] };
  const rel = (path: string) => toSlash(relative(targetRoot, path));

  for (const rule of rules) {
    const placement = await placeRule(rule, targetRoot);
    const path = rel(rule.copyPath);
    if (placement === "copied") sync.copied.push({ path, scope: rule.scope });
    else if (placement === "tracked") sync.tracked.push(path);
    else sync.kept.push(`${path} (${placement})`);
  }

  const expected = new Set(rules.map((r) => toSlash(r.copyPath)));
  const pruned = await pruneCopies(targetRoot, expected);
  sync.removed = pruned.removed.map(rel);
  sync.kept.push(...pruned.kept.map((p) => `${rel(p)} (edited, rule removed)`));
  return sync;
}

/** Remove all rule copies from the target, keeping edited ones.
 *  @return absolute paths of the removed and kept copies */
export function removeRuleCopies(
  targetRoot: string,
): Promise<{ removed: string[]; kept: string[] }> {
  return pruneCopies(targetRoot, new Set());
}

/** @return the target's rule copies that are stale, edited, or unmapped */
export async function findCopyIssues(ctx: MapperContext): Promise<CopyIssue[]> {
  const issues: CopyIssue[] = [];
  for await (const copy of findRuleCopies(ctx.targetRoot)) {
    const state = await copyState(copy, ctx);
    if (state !== "fresh") {
      issues.push({ path: copy.path, source: copy.marker.source, state });
    }
  }
  return issues;
}

/** Decide whether a rule's copy can be written, and write it if so */
async function placeRule(
  rule: RuleTarget,
  targetRoot: string,
): Promise<"copied" | "tracked" | "edited copy" | "not a clank copy"> {
  const { overlayPath, copyPath } = rule;
  if (await isTrackedRealFile(copyPath, targetRoot)) return "tracked";
  if ((await fileExists(copyPath)) && !(await isSymlink(copyPath))) {
    const copy = await readRuleCopy(copyPath);
    if (!copy) return "not a clank copy";
    if (isEdited(copy)) return "edited copy";
  }
  await writeRuleCopy(overlayPath, copyPath);
  return "copied";
}

/** Remove copies not in expected, keeping edited ones */
async function pruneCopies(
  targetRoot: string,
  expected: Set<string>,
): Promise<{ removed: string[]; kept: string[] }> {
  const removed: string[] = [];
  const kept: string[] = [];
  for await (const copy of findRuleCopies(targetRoot)) {
    if (expected.has(toSlash(copy.path))) continue;
    if (isEdited(copy)) {
      kept.push(copy.path);
    } else {
      await unlink(copy.path);
      removed.push(copy.path);
    }
  }
  return { removed, kept };
}

async function* findRuleCopies(targetRoot: string): AsyncGenerator<RuleCopy> {
  for await (const { path, isDirectory } of walkDirectory(
    join(targetRoot, rulesDir),
  )) {
    if (isDirectory) continue;
    const copy = await readRuleCopy(path);
    if (copy) yield copy;
  }
}

async function copyState(
  copy: RuleCopy,
  ctx: MapperContext,
): Promise<CopyState> {
  if (isEdited(copy)) return "edited";
  const { source } = copy.marker;
  if (!(await fileExists(source)) || !overlayToTarget(source, ctx)) {
    return "unmapped";
  }
  const current = renderRuleCopy(await readFile(source, "utf-8"), source);
  return current === copy.text ? "fresh" : "stale";
}

function markerLine(source: string, hash: string): string {
  return `<!-- Copied by clank from ${source} (${hash}). Edit the source, not this copy. -->`;
}

/** Insert a line after the frontmatter, or at the top if there is none */
function insertMarker(content: string, line: string): string {
  const match = content.match(frontmatterPattern);
  if (!match) return `${line}\n${content}`;
  const head = match[0];
  const newline = head.endsWith("\n") ? "" : "\n";
  return `${head}${newline}${line}\n${content.slice(head.length)}`;
}

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

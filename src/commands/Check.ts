import { basename, join, relative } from "node:path";
import picomatch from "picomatch";
import { managedDirs, targetManagedDirs } from "../AgentFiles.ts";
import {
  agentFileProblems,
  classifyAgentFiles,
  formatAgentFileProblems,
} from "../ClassifyFiles.ts";
import { expandPath, loadConfig } from "../Config.ts";
import { execFileAsync } from "../Exec.ts";
import {
  fileExists,
  getCwd,
  isSymlink,
  relativePath,
  toSlash,
  walkDirectory,
} from "../FsUtil.ts";
import { type GitContext, getGitContext } from "../Git.ts";
import { loadGitignore } from "../Gitignore.ts";
import {
  branchesDirName,
  type MapperContext,
  overlayProjectDir,
} from "../Mapper.ts";
import {
  formatStatusLines,
  getOverlayStatus,
  makeIgnoreFilter,
} from "../OverlayGit.ts";
import { type ManagedFileState, verifyManaged } from "../OverlayLinks.ts";
import { type CopyIssue, findCopyIssues } from "../RuleCopies.ts";

export interface OrphanedPath {
  overlayPath: string;
  expectedTargetDir: string;
  fileName: string;
  scope: string;
}

export type UnaddedFile = ManagedFileState & {
  /** Absolute path to the file in the target */
  targetPath: string;

  /** Path relative to target root */
  relativePath: string;
};

export interface CheckOptions {
  prompt?: boolean;
}

/** Files that should remain local and not be tracked by clank */
const localOnlyFiles = ["settings.local.json"];

/** Directories (relative to target root) that are never clank-managed,
 * e.g. Claude Code's agent worktrees, which are full checkouts */
const localOnlyDirs = [".claude/worktrees"];

/** Switch to a one-line summary when a category has at least this many files */
const compactThreshold = 5;

/** Check for orphaned overlay paths that don't match target structure */
export async function checkCommand(options: CheckOptions = {}): Promise<void> {
  const cwd = await getCwd();
  const gitContext = await getGitContext(cwd);
  const config = await loadConfig();
  const overlayRoot = expandPath(config.overlayRepo);
  const { gitRoot: targetRoot } = gitContext;
  const ctx: MapperContext = { overlayRoot, targetRoot, gitContext };
  const ignorePatterns = config.ignore ?? [];

  await showOverlayStatus(overlayRoot, ignorePatterns);

  const problems = await checkAllProblems(ctx, cwd, ignorePatterns, options);
  if (!problems) {
    console.log("No issues found. Overlay matches target structure.");
  }
}

/** Find files in clank-managed directories that aren't valid symlinks to the overlay.
 * Skips files matching the overlay .gitignore or the config `ignore` patterns. */
export async function findUnaddedFiles(
  context: MapperContext,
  ignorePatterns: string[] = [],
): Promise<UnaddedFile[]> {
  const { targetRoot, overlayRoot } = context;
  const unadded: UnaddedFile[] = [];
  const isGitIgnored = await loadGitignore(overlayRoot);
  const isConfigIgnored = makeIgnoreFilter(ignorePatterns);
  const skip = (relPath: string): boolean =>
    localOnlyDirs.includes(relPath) || isConfigIgnored(relPath);

  for await (const { path, isDirectory } of walkDirectory(targetRoot, {
    skip,
  })) {
    if (isDirectory) continue;

    const relPath = toSlash(relative(targetRoot, path));
    if (!isInManagedDir(relPath)) continue;
    if (isLocalOnlyFile(relPath)) continue;
    if (isGitIgnored(basename(relPath))) continue;

    const managed = await verifyManaged(path, context);
    if (managed.kind !== "valid") {
      unadded.push({ targetPath: path, relativePath: relPath, ...managed });
    }
  }

  return unadded;
}

/** Find clank symlinks at paths the target repo also tracks in git.
 * Typically files committed before they were moved to the overlay;
 * git sees each as a typechange until it's untracked. */
export async function findTrackedLinks(
  context: MapperContext,
): Promise<string[]> {
  const { targetRoot } = context;
  const { stdout } = await execFileAsync("git", ["ls-files", "-z"], {
    cwd: targetRoot,
    maxBuffer: 64 * 1024 * 1024,
  });
  const candidates = stdout
    .split("\0")
    .filter((relPath) => relPath && isInManagedDir(relPath));

  const linked = await Promise.all(
    candidates.map(async (relPath) => {
      const path = join(targetRoot, relPath);
      if (!(await isSymlink(path))) return false;
      return (await verifyManaged(path, context)).kind === "valid";
    }),
  );
  return candidates.filter((_, i) => linked[i]);
}

/** Find overlay paths whose target directories don't exist */
export async function findOrphans(
  overlayRoot: string,
  targetRoot: string,
  projectName: string,
  ignorePatterns: string[] = [],
): Promise<OrphanedPath[]> {
  const orphans: OrphanedPath[] = [];
  const projectDir = overlayProjectDir(overlayRoot, projectName);

  if (!(await fileExists(projectDir))) {
    return orphans;
  }

  const isIgnored =
    ignorePatterns.length > 0 ? picomatch(ignorePatterns) : null;

  const skip = (relPath: string): boolean =>
    !!isIgnored && (isIgnored(relPath) || isIgnored(basename(relPath)));

  for await (const { path, isDirectory } of walkDirectory(projectDir, {
    skipDirs: [".git", "node_modules", branchesDirName],
    skip,
  })) {
    if (isDirectory) continue;

    const relPath = toSlash(relative(projectDir, path));

    // Skip files at project root (agents.md, settings.json)
    if (!relPath.includes("/")) continue;

    // Skip standard directories that don't map to target subdirs
    if (managedDirs.some((dir) => relPath.startsWith(`${dir}/`))) {
      continue;
    }

    // e.g., tools/packages/wesl/clank/notes.md -> check tools/packages/wesl/
    const targetSubdir = extractTargetSubdir(relPath);
    if (!targetSubdir) continue;

    const expectedTargetDir = join(targetRoot, targetSubdir);
    if (!(await fileExists(expectedTargetDir))) {
      orphans.push({
        overlayPath: path,
        expectedTargetDir: targetSubdir,
        fileName: basename(path),
        scope: projectName,
      });
    }
  }

  return orphans;
}

/** Show git status of the overlay repository */
async function showOverlayStatus(
  overlayRoot: string,
  ignorePatterns: string[] = [],
): Promise<void> {
  if (!(await fileExists(overlayRoot))) {
    console.log("Overlay repository not found\n");
    return;
  }

  const lines = await getOverlayStatus(overlayRoot, ignorePatterns);

  console.log(`Overlay: ${overlayRoot}`);

  if (lines.length === 0) {
    console.log("Status: clean\n");
    return;
  }

  console.log(`Status: ${lines.length} uncommitted change(s)\n`);

  for (const formatted of formatStatusLines(lines)) {
    console.log(`  ${formatted}`);
  }
  console.log();
}

/** Run all checks and display problems. Returns true if any problems found. */
async function checkAllProblems(
  ctx: MapperContext,
  cwd: string,
  ignorePatterns: string[] = [],
  options: CheckOptions = {},
): Promise<boolean> {
  const { overlayRoot, targetRoot, gitContext } = ctx;
  let hasProblems = await checkTargetFiles(ctx, cwd, ignorePatterns);

  const agentClassification = await classifyAgentFiles(
    targetRoot,
    overlayRoot,
    gitContext,
  );
  if (agentFileProblems(agentClassification)) {
    hasProblems = true;
    console.log(formatAgentFileProblems(agentClassification, cwd));
    console.log();
  }

  const orphans = await findOrphans(
    overlayRoot,
    targetRoot,
    gitContext.projectName,
    ignorePatterns,
  );
  if (orphans.length > 0) {
    hasProblems = true;
    showOrphanedPaths(orphans, targetRoot, overlayRoot, options);
  }

  return hasProblems;
}

/** Check the target's managed files: files not yet added, links git still
 *  tracks, and rule copies that need a link. Returns true if any problems found. */
async function checkTargetFiles(
  ctx: MapperContext,
  cwd: string,
  ignorePatterns: string[],
): Promise<boolean> {
  const unadded = await findUnaddedFiles(ctx, ignorePatterns);
  if (unadded.length > 0) showUnaddedFiles(unadded, cwd, ctx.gitContext);

  const trackedLinks = await findTrackedLinks(ctx);
  if (trackedLinks.length > 0) showTrackedLinks(trackedLinks, ctx, cwd);

  const copyIssues = await findCopyIssues(ctx);
  if (copyIssues.length > 0) showCopyIssues(copyIssues, cwd);

  return unadded.length + trackedLinks.length + copyIssues.length > 0;
}

/** Check if a path is inside a clank-managed directory */
function isInManagedDir(relPath: string): boolean {
  const parts = relPath.split("/");
  return parts.some((part) => targetManagedDirs.includes(part));
}

/** Check if a file should remain local (not tracked by clank) */
function isLocalOnlyFile(relPath: string): boolean {
  const fileName = basename(relPath);
  return localOnlyFiles.includes(fileName);
}

/** Extract the target subdirectory from an overlay path
 * @param relPath - Path relative to overlay project dir (e.g., targets/wesl-js/)
 * @returns Target subdirectory path, or null if not a subdirectory file
 * @example "tools/packages/wesl/clank/notes.md" -> "tools/packages/wesl"
 * @example "tools/packages/wesl/agents.md" -> "tools/packages/wesl"
 */
function extractTargetSubdir(relPath: string): string | null {
  for (const dir of managedDirs) {
    const idx = relPath.indexOf(`/${dir}/`);
    if (idx !== -1) return relPath.slice(0, idx);
  }
  if (relPath.endsWith("/agents.md")) {
    return relPath.slice(0, -"/agents.md".length);
  }
  return null;
}

/** Display unadded files in clank-managed directories */
function showUnaddedFiles(
  unadded: UnaddedFile[],
  cwd: string,
  gitContext: GitContext,
): void {
  const { isWorktree, branchName, projectName } = gitContext;
  const targetName = isWorktree ? `${projectName}/${branchName}` : projectName;

  const outsideOverlay = unadded.filter(
    (
      f,
    ): f is UnaddedFile & { kind: "outside-overlay"; currentTarget: string } =>
      f.kind === "outside-overlay",
  );
  const wrongMapping = unadded.filter(
    (
      f,
    ): f is UnaddedFile & {
      kind: "wrong-mapping";
      currentTarget: string;
      expectedTarget: string;
    } => f.kind === "wrong-mapping",
  );
  const broken = unadded.filter((f) => f.kind === "broken");
  const regularFiles = unadded.filter((f) => f.kind === "unadded");

  if (outsideOverlay.length > 0)
    showOutsideOverlay(outsideOverlay, cwd, targetName);
  if (broken.length > 0) showBroken(broken, cwd, targetName);
  if (wrongMapping.length > 0) showWrongMapping(wrongMapping, cwd, targetName);
  if (regularFiles.length > 0) showUnadded(regularFiles, cwd, targetName);
}

/** Display orphaned paths and remediation prompt */
function showOrphanedPaths(
  orphans: OrphanedPath[],
  targetRoot: string,
  overlayRoot: string,
  options: CheckOptions = {},
): void {
  const compact = orphans.length >= compactThreshold;

  if (compact) {
    const names = orphans.map((o) => `${o.expectedTargetDir}/${o.fileName}`);
    console.log(`Found ${orphans.length} orphaned overlay path(s):`);
    console.log(`  ${formatInlineList(names)}\n`);
  } else {
    console.log(`Found ${orphans.length} orphaned overlay path(s):\n`);
    for (const orphan of orphans) {
      console.log(`  ${orphan.fileName} (${orphan.scope})`);
      console.log(`    Overlay: ${orphan.overlayPath}`);
      console.log(`    Expected dir: ${orphan.expectedTargetDir}\n`);
    }
  }

  if (compact && !options.prompt) {
    console.log("Run `clank status --prompt` for an agent fix prompt.");
    return;
  }

  console.log("Target project:", targetRoot);
  console.log("Overlay:", overlayRoot);
  console.log("\nTo fix with an agent, copy this prompt:");
  console.log("─".repeat(50));
  console.log(generateAgentPrompt(orphans, targetRoot, overlayRoot));
  console.log("─".repeat(50));
}

function showTrackedLinks(
  relPaths: string[],
  ctx: MapperContext,
  cwd: string,
): void {
  const paths = relPaths.map((p) =>
    toSlash(relativePath(cwd, join(ctx.targetRoot, p))),
  );
  console.log(
    `Found ${paths.length} clank symlink(s) at paths tracked in git:\n`,
  );
  console.log("The overlay holds their content, but git still tracks them.");
  console.log(
    "Untrack them, then `clank link` to refresh .git/info/exclude:\n",
  );
  for (const path of paths) {
    console.log(`  git rm --cached ${path}`);
  }
  console.log();
}

const copyIssueHeadings: Record<CopyIssue["state"], string> = {
  stale:
    "Rule copies older than their source. Run `clank link` to refresh them:",
  unmapped:
    "Rule copies whose rule is gone or doesn't apply here. Run `clank link` to remove them:",
  edited:
    "Rule copies edited in place. Move the edits to the source, then run `clank link`:",
};

function showCopyIssues(issues: CopyIssue[], cwd: string): void {
  for (const [state, heading] of Object.entries(copyIssueHeadings)) {
    const matching = issues.filter((issue) => issue.state === state);
    if (matching.length === 0) continue;
    console.log(`${heading}\n`);
    for (const { path, source } of matching) {
      const shown = toSlash(relativePath(cwd, path));
      const suffix = state === "edited" ? ` (source: ${source})` : "";
      console.log(`  ${shown}${suffix}`);
    }
    console.log();
  }
}

function showOutsideOverlay(
  items: (UnaddedFile & { currentTarget: string })[],
  cwd: string,
  targetName: string,
): void {
  console.log(`Found ${items.length} stale symlink(s) in ${targetName}:\n`);
  console.log("These symlinks point outside the clank overlay.");
  console.log("Remove them manually, then run `clank link` to recreate:\n");
  for (const file of items) {
    console.log(`  rm ${relativePath(cwd, file.targetPath)}`);
  }
  console.log();
}

function showBroken(
  items: UnaddedFile[],
  cwd: string,
  targetName: string,
): void {
  if (items.length >= compactThreshold) {
    const names = items.map((f) => relativePath(cwd, f.targetPath));
    console.log(
      `Found ${items.length} broken symlink(s) in ${targetName} — run \`clank link\` to remove:`,
    );
    console.log(`  ${formatInlineList(names)}\n`);
    return;
  }
  console.log(`Found ${items.length} broken symlink(s) in ${targetName}:\n`);
  console.log("Their overlay files no longer exist.");
  console.log("Run `clank link` to remove them.\n");
  for (const file of items) {
    console.log(`  ${relativePath(cwd, file.targetPath)}`);
  }
  console.log();
}

function showWrongMapping(
  items: (UnaddedFile & { currentTarget: string })[],
  cwd: string,
  targetName: string,
): void {
  if (items.length >= compactThreshold) {
    const names = items.map((f) => relativePath(cwd, f.targetPath));
    console.log(
      `Found ${items.length} mislinked symlink(s) in ${targetName} — run \`clank link\` to fix:`,
    );
    console.log(`  ${formatInlineList(names)}\n`);
    return;
  }
  console.log(`Found ${items.length} mislinked symlink(s) in ${targetName}:\n`);
  console.log("These symlinks point to the wrong overlay location.");
  console.log("Run `clank link` to fix them.\n");
  for (const file of items) {
    console.log(`  ${relativePath(cwd, file.targetPath)}`);
    if (file.currentTarget) {
      console.log(`    points to: ${file.currentTarget}`);
    }
  }
  console.log();
}

function showUnadded(
  items: UnaddedFile[],
  cwd: string,
  targetName: string,
): void {
  if (items.length >= compactThreshold) {
    const names = items.map((f) => relativePath(cwd, f.targetPath));
    console.log(
      `Found ${items.length} unadded file(s) in ${targetName} — run \`clank add\` to add:`,
    );
    console.log(`  ${formatInlineList(names)}\n`);
    return;
  }
  console.log(`Found ${items.length} unadded file(s) in ${targetName}:\n`);
  for (const file of items) {
    console.log(`  ${relativePath(cwd, file.targetPath)}`);
  }
  console.log();
  console.log("  clank add                     # add interactively");
  console.log("  clank add <file> [<file>...]  # add specific files");
  console.log();
}

/** Join names with spaces up to maxChars, then append "(+N more)" if truncated */
function formatInlineList(names: string[], maxChars = 80): string {
  const parts: string[] = [];
  let used = 0;
  for (let i = 0; i < names.length; i++) {
    const next = names[i];
    const sep = parts.length === 0 ? 0 : 1;
    if (parts.length > 0 && used + sep + next.length > maxChars) {
      parts.push(`(+${names.length - i} more)`);
      break;
    }
    parts.push(next);
    used += sep + next.length;
  }
  return parts.join(" ");
}

/** Generate agent prompt for fixing orphaned paths */
function generateAgentPrompt(
  orphans: OrphanedPath[],
  targetRoot: string,
  overlayRoot: string,
): string {
  const dirs = [...new Set(orphans.map((o) => o.expectedTargetDir))];
  const dirList = dirs.map((d) => `  - ${d}`).join("\n");

  return `Clank stores agent files (CLAUDE.md, etc.) in a separate overlay repository and symlinks them into target projects. The overlay directory structure mirrors the target project structure.

The following overlay files no longer match the target project structure.
These directories no longer exist in the target:
${dirList}

Target project: ${targetRoot}
Overlay repository: ${overlayRoot}

First, run 'clank status' to see the current state.

Investigate where these directories moved to in the target project,
then update the overlay paths to match the new structure.

Run 'clank help structure' to see how the overlay maps to targets.

When finished, run 'clank status' to verify the fix.`;
}

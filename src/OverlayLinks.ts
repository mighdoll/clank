import { lstat, unlink } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import picomatch from "picomatch";
import {
  legacyAgentFiles,
  managedAgentDirs,
  targetManagedDirs,
} from "./AgentFiles.ts";
import { isGeneratedByClank } from "./Consolidate.ts";
import {
  createSymlink,
  ensureDir,
  fileExists,
  getLinkTarget,
  isSymlink,
  resolveSymlinkTarget,
  toSlash,
  walkDirectory,
} from "./FsUtil.ts";
import type { GitContext } from "./Git.ts";
import {
  branchesDirName,
  getPromptRelPath,
  type MapperContext,
  overlayToTarget,
} from "./Mapper.ts";
import { readRuleCopy } from "./RuleCopies.ts";

export type ManagedFileState =
  | { kind: "valid" }
  | { kind: "unadded" }
  | { kind: "outside-overlay"; currentTarget: string }
  | { kind: "broken"; currentTarget: string }
  | {
      kind: "wrong-mapping";
      currentTarget: string;
      expectedTarget: string;
    };

/** Check if a file in a managed directory is a valid symlink to the overlay,
 *  or a rule copy (whose freshness `clank check` reports separately). */
export async function verifyManaged(
  linkPath: string,
  context: MapperContext,
): Promise<ManagedFileState> {
  const { overlayRoot } = context;

  try {
    const stats = await lstat(linkPath);
    if (!stats.isSymbolicLink()) {
      const copy = await readRuleCopy(linkPath);
      return copy ? { kind: "valid" } : { kind: "unadded" };
    }

    const absoluteTarget = await resolveSymlinkTarget(linkPath);

    // Check if symlink points to overlay at all
    if (!toSlash(absoluteTarget).startsWith(toSlash(overlayRoot))) {
      return { kind: "outside-overlay", currentTarget: absoluteTarget };
    }

    // Points into the overlay, but the overlay file was deleted or moved
    if (!(await fileExists(absoluteTarget))) {
      return { kind: "broken", currentTarget: absoluteTarget };
    }

    // Check if symlink points to correct overlay location
    const mapping = overlayToTarget(absoluteTarget, context);
    if (!mapping) {
      return {
        kind: "wrong-mapping",
        currentTarget: absoluteTarget,
        expectedTarget: "(no valid mapping)",
      };
    }

    // Prompt files are fanned out to all agent directories (.claude/prompts/, .gemini/prompts/, .codex/prompts/)
    // Accept any agent's prompts dir as valid if the filename matches
    if (mapping.targetPath !== linkPath) {
      if (!isMatchingPromptPath(mapping.targetPath, linkPath)) {
        return {
          kind: "wrong-mapping",
          currentTarget: absoluteTarget,
          expectedTarget: mapping.targetPath,
        };
      }
    }

    return { kind: "valid" };
  } catch {
    return { kind: "unadded" };
  }
}

/** Check if a path is a symlink pointing to the overlay repository */
export async function isSymlinkToOverlay(
  linkPath: string,
  overlayRoot: string,
): Promise<boolean> {
  try {
    const stats = await lstat(linkPath);
    if (!stats.isSymbolicLink()) {
      return false;
    }

    const absoluteTarget = await resolveSymlinkTarget(linkPath);
    return toSlash(absoluteTarget).startsWith(toSlash(overlayRoot));
  } catch {
    return false;
  }
}

/** @return the overlay file a target file comes from: a symlink's target, or
 *  a rule copy's source. Null for other files. */
export async function overlaySource(path: string): Promise<string | null> {
  try {
    if (await isSymlink(path)) return await resolveSymlinkTarget(path);
    return (await readRuleCopy(path))?.marker.source ?? null;
  } catch {
    return null;
  }
}

/** Walk overlay directory and yield all files that should be linked (excludes init/ templates) */
export async function* walkOverlayFiles(
  overlayRoot: string,
  ignorePatterns: string[] = [],
): AsyncGenerator<string> {
  const isIgnored =
    ignorePatterns.length > 0 ? picomatch(ignorePatterns) : null;

  const skip = (relPath: string): boolean => {
    if (relPath.startsWith("clank/init/")) return true; // Skip templates
    if (!isIgnored) return false;
    return isIgnored(relPath) || isIgnored(basename(relPath));
  };

  const genEntries = walkDirectory(overlayRoot, { skip });
  for await (const { path, isDirectory } of genEntries) {
    if (isDirectory) continue;
    yield path;
  }
}

/** Create prompt symlinks in all agent directories */
export async function createPromptLinks(
  overlayPath: string,
  promptRelPath: string,
  gitRoot: string,
): Promise<string[]> {
  const created: string[] = [];
  for (const agentDir of managedAgentDirs) {
    const targetPath = join(gitRoot, agentDir, "prompts", promptRelPath);
    await ensureDir(dirname(targetPath));
    const linkTarget = getLinkTarget(targetPath, overlayPath);
    await createSymlink(linkTarget, targetPath);
    created.push(targetPath);
  }
  return created;
}

interface StalePrefixes {
  overlayPrefix: string;
  branchesPrefix: string;
  currentPrefix: string;
}

/** Find and remove stale clank symlinks (those pointing into another branch's
 *  overlay dir or to a deleted overlay file) and clank-owned legacy agent
 *  files (e.g. GEMINI.md). Returns paths that were removed.
 *
 *  Known gap: a branch whose name is a path prefix of another (`feat` vs
 *  `feat/foo`) can't be told apart from a subdirectory of the current branch
 *  dir, so links into `worktrees/feat/foo/` survive while on `feat`. Harmless:
 *  the link step overwrites any that collide. */
export async function cleanStaleSymlinks(
  targetRoot: string,
  overlayRoot: string,
  gitContext: GitContext,
): Promise<string[]> {
  const { projectName, branchName } = gitContext;
  const overlayPrefix = `${toSlash(overlayRoot)}/`;
  const branchesPrefix = `${overlayPrefix}targets/${projectName}/${branchesDirName}/`;
  const prefixes: StalePrefixes = {
    overlayPrefix,
    branchesPrefix,
    currentPrefix: `${branchesPrefix}${branchName}/`,
  };
  const removed: string[] = [];

  for await (const { path, isDirectory } of walkDirectory(targetRoot)) {
    if (isDirectory) continue;

    const relPath = toSlash(relative(targetRoot, path));
    if (await isStaleTargetFile(path, relPath, prefixes)) {
      await unlink(path);
      removed.push(relPath);
    }
  }

  return removed;
}

/** Check if two paths are equivalent prompt files in different agent directories */
function isMatchingPromptPath(
  canonicalPath: string,
  actualPath: string,
): boolean {
  const canonical = getPromptRelPath(canonicalPath);
  return canonical !== null && canonical === getPromptRelPath(actualPath);
}

/** @return true for stale symlinks in managed dirs or clank-owned legacy agent files */
async function isStaleTargetFile(
  path: string,
  relPath: string,
  prefixes: StalePrefixes,
): Promise<boolean> {
  if (
    legacyAgentFiles.includes(basename(path)) &&
    (await isLegacyAgentFile(path, prefixes.overlayPrefix))
  ) {
    return true;
  }
  if (!isInManagedDir(relPath) || !(await isSymlink(path))) return false;

  // e.g. .../worktrees/feat/foo/clank/notes.md (branch names may contain '/')
  const target = await resolveSymlinkTarget(path);
  const slashed = toSlash(target);
  const otherBranch =
    slashed.startsWith(prefixes.branchesPrefix) &&
    !slashed.startsWith(prefixes.currentPrefix);
  const missing =
    slashed.startsWith(prefixes.overlayPrefix) && !(await fileExists(target));
  return otherBranch || missing;
}

/** @return true if a formerly managed agent file (e.g. GEMINI.md) was created by clank:
 *  a symlink to an overlay agents.md, or a generated consolidation file */
async function isLegacyAgentFile(
  path: string,
  overlayPrefix: string,
): Promise<boolean> {
  if (await isSymlink(path)) {
    const target = toSlash(await resolveSymlinkTarget(path));
    return target.startsWith(overlayPrefix) && basename(target) === "agents.md";
  }
  return isGeneratedByClank(path);
}

/** Check if a path is inside a clank-managed directory */
function isInManagedDir(relPath: string): boolean {
  const parts = relPath.split("/");
  return parts.some((part) => targetManagedDirs.includes(part));
}

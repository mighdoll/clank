import { expandPath, loadConfig } from "../Config.ts";
import { removeGeneratedAgentFiles } from "../Consolidate.ts";
import { removeGitExcludes } from "../Exclude.ts";
import { fileExists, getCwd, removeSymlink, walkDirectory } from "../FsUtil.ts";
import { getGitContext } from "../Git.ts";
import { isSymlinkToOverlay } from "../OverlayLinks.ts";
import { removeRuleCopies } from "../RuleCopies.ts";
import { removeVscodeSettings } from "./VsCode.ts";

/** Remove all symlinks pointing to overlay repository */
export async function unlinkCommand(targetDir?: string): Promise<void> {
  const gitContext = await getGitContext(targetDir || (await getCwd()));
  const targetRoot = gitContext.gitRoot;

  console.log(`Removing clank symlinks from: ${targetRoot}\n`);

  // Load config to get overlay path
  const config = await loadConfig();
  const overlayRoot = expandPath(config.overlayRepo);

  if (!(await fileExists(overlayRoot))) {
    console.error(`Warning: Overlay repository not found at ${overlayRoot}`);
    console.log("Will still attempt to remove symlinks...\n");
  }

  let removedCount = await removeOverlaySymlinks(targetRoot, overlayRoot);
  removedCount += await removeCopies(targetRoot);

  // Remove generated agent files (from rules consolidation)
  const generatedRemoved = await removeGeneratedAgentFiles(targetRoot);
  removedCount += generatedRemoved.length;

  await removeGitExcludes(targetRoot);
  await removeVscodeSettings(targetRoot);

  if (removedCount === 0) {
    console.log("No clank symlinks found.");
  } else {
    console.log(`\nDone! Removed ${removedCount} symlinks.`);
  }
}

/** Walk the target and remove all symlinks to the overlay. @return the count */
async function removeOverlaySymlinks(
  targetRoot: string,
  overlayRoot: string,
): Promise<number> {
  let count = 0;
  for await (const { path, isDirectory } of walkDirectory(targetRoot)) {
    if (isDirectory) continue;

    if (await isSymlinkToOverlay(path, overlayRoot)) {
      await removeSymlink(path);
      console.log(`Removed: ${path}`);
      count++;
    }
  }
  return count;
}

/** Remove rule copies, keeping edited ones so their edits aren't lost.
 *  @return the count removed */
async function removeCopies(targetRoot: string): Promise<number> {
  const { removed, kept } = await removeRuleCopies(targetRoot);
  for (const path of removed) console.log(`Removed: ${path}`);
  if (kept.length > 0) {
    console.log(`Kept edited rule copies (move the edits to the source):`);
    for (const path of kept) console.log(`  ${path}`);
  }
  return removed.length;
}

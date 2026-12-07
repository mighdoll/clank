import { toSlash } from "./FsUtil.ts";
import { type MapperContext, overlayToTarget, type Scope } from "./Mapper.ts";
import { overlaySource } from "./OverlayLinks.ts";

/** Get scope from the overlay file a target file comes from: a symlink's
 *  target or a rule copy's source */
export async function scopeFromSymlink(
  targetPath: string,
  context: MapperContext,
): Promise<Scope | null> {
  const overlayPath = await overlaySource(targetPath);
  if (!overlayPath) return null;
  if (!toSlash(overlayPath).startsWith(toSlash(context.overlayRoot))) {
    return null;
  }
  return overlayToTarget(overlayPath, context)?.scope ?? null;
}

import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  type WorkspaceFileLocation,
  workspacePathInput,
} from "../shared/session.ts";

export function workspaceFileLocation(
  workspace: string,
  path: string,
  line?: number | null,
): WorkspaceFileLocation | null {
  if (!path || path.includes("\0")) return null;
  const target = relative(
    workspace,
    isAbsolute(path) ? path : resolve(workspace, path),
  );
  if (
    !target ||
    target === ".." ||
    target.startsWith(`..${sep}`) ||
    !workspacePathInput.safeParse(target).success
  )
    return null;
  return {
    path: target,
    ...(line != null && Number.isSafeInteger(line) && line > 0 ? { line } : {}),
  };
}

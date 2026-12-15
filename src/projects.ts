import { access, constants, realpath, stat } from "node:fs/promises";
import path from "node:path";

const PROJECT_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export function isValidProjectName(name: string): boolean {
  return PROJECT_NAME_PATTERN.test(name);
}

export async function resolveProjectDirectory(baseDirectory: string, relativePath: string): Promise<{ absolutePath: string; relativePath: string }> {
  const trimmedPath = relativePath.trim();
  if (!trimmedPath || path.isAbsolute(trimmedPath) || trimmedPath.includes("\\")) {
    throw new Error("Enter a path relative to the configured base directory.");
  }

  const absolutePath = await realpath(path.resolve(baseDirectory, trimmedPath));
  const canonicalRelativePath = path.relative(baseDirectory, absolutePath);
  if (!canonicalRelativePath || canonicalRelativePath === ".." || canonicalRelativePath.startsWith(`..${path.sep}`) || path.isAbsolute(canonicalRelativePath)) {
    throw new Error("The project directory must be inside OPENCODE_BASE_DIR.");
  }

  const info = await stat(absolutePath);
  if (!info.isDirectory()) throw new Error("The selected project path is not a directory.");
  await access(absolutePath, constants.R_OK | constants.W_OK);

  return { absolutePath, relativePath: canonicalRelativePath.split(path.sep).join("/") };
}

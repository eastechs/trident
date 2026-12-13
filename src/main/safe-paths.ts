import fs from "fs";
import os from "os";
import path from "path";

// Resolve managed paths relative to the user's Projects folder. The library
// itself may be relocated, but a link inside it must never redirect a read,
// write or deletion. lstat also detects dangling links before a file exists.
export function safePathInside(
  boundaryRel: string,
  targetRel: string,
  createBoundary = true,
): string {
  const home = os.homedir();
  const root = path.resolve(home, "Trident", "Projects");
  const boundary = path.resolve(home, boundaryRel);
  const target = path.resolve(home, targetRel);
  if (
    (boundary !== root && !boundary.startsWith(root + path.sep)) ||
    !target.startsWith(boundary + path.sep)
  ) {
    throw new Error(`Path escapes ${boundaryRel}.`);
  }
  let current = root;
  for (const part of path.relative(root, target).split(path.sep)) {
    current = path.join(current, part);
    const entry = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!entry) break;
    if (entry.isSymbolicLink())
      throw new Error("Unexpected link in project path.");
  }
  if (createBoundary) fs.mkdirSync(boundary, { recursive: true });
  return target;
}

// The DB does not know about files created outside Trident. Allow a
// case-only rename when the filesystem reports the same underlying file.
export function renameWouldOverwrite(from: string, to: string): boolean {
  const target = fs.lstatSync(to, { throwIfNoEntry: false });
  if (!target) return false;
  const source = fs.lstatSync(from, { throwIfNoEntry: false });
  return !source || target.dev !== source.dev || target.ino !== source.ino;
}

import { realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

// Resolve the existing prefix even for a config about to be created.
function location(path: string): string {
  const absolute = resolve(path);
  try { return realpathSync.native(absolute); }
  catch (error) {
    const parent = dirname(absolute);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === absolute) return absolute;
    return resolve(location(parent), basename(absolute));
  }
}

export function conflictsWithConfig(output: string, config: string): boolean {
  return resolve(output) === resolve(config) || location(output) === location(config);
}

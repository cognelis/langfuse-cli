import { realpathSync, statSync } from "node:fs";
import { basename, dirname, resolve, sep } from "node:path";
import { CliError, EXIT_LOCAL } from "./errors";
import { fallbackCredentialPath } from "./config";

// Resolve the existing prefix even for a config about to be created.
function location(path: string): string {
  // Bun collapses ".." before following symlinks. Resolve the parent first.
  if (path.split(sep).includes("..")) path = resolve(location(dirname(path)), basename(path));
  try { return realpathSync.native(path); }
  catch (error) {
    const parent = dirname(path);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path) return resolve(path);
    return resolve(location(parent), basename(path));
  }
}

export function checkOutputPath(output: string, config: string): void {
  let regular;
  try { regular = statSync(output).isFile(); }
  catch (error) { regular = (error as NodeJS.ErrnoException).code === "ENOENT"; }
  if (!regular || output.endsWith(sep)) {
    throw new CliError("Cannot write --out-file. Choose a regular file.", EXIT_LOCAL);
  }
  const dest = location(output);
  for (const path of [config, config + ".lock", fallbackCredentialPath(config)]) {
    const reserved = location(path);
    if (resolve(output) === resolve(path) || dest === reserved ||
        dest.startsWith(reserved + sep) || reserved.startsWith(dest + sep)) {
      throw new CliError("Output must not overwrite configuration, locks or managed credentials.");
    }
  }
}

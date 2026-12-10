// Agent skill installation.
//
// The skill ships inside the package, so installing it needs no network access,
// no host and no credentials. `get-skill` used to print only the top-level
// SKILL.md, which silently dropped every references/*.md the skill points at;
// installing the whole bundled directory is what makes those links resolve.
//
// Installation is idempotent and additive: managed files are overwritten,
// anything else already in the target directory is left alone.
import { constants } from "node:fs";
import { lstat, open, readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { CliError, EXIT_LOCAL, EXIT_USAGE } from "../errors";
import { atomicWrite } from "../files";
import { skillVersion } from "../maintenance";
import packageJson from "../../package.json";

export type SkillTarget = "all" | "codex" | "claude";

export const SKILL_NAME = "langfuse";

let embeddedSkills: Readonly<Record<string, string>> | undefined;

/** Injected into standalone executables, like the bundled API contracts. */
export function setEmbeddedSkills(files: Readonly<Record<string, string>> | undefined): void {
  embeddedSkills = files;
}

export interface StatusResult {
  agent: Exclude<SkillTarget, "all">;
  path: string;
  target: Exclude<SkillTarget, "all">;
  skill: string;
  directory: string;
  status: "current" | "different" | "missing" | "unreadable";
  bundledVersion: string;
  installedVersion: string | null;
  changedFiles: string[];
  missingFiles: string[];
  unreadableFiles: string[];
}


export interface InstallResult {
  skill: string;
  bundledVersion: string;
  installedVersion: string;
  status: "installed" | "updated" | "unchanged";
  agent: Exclude<SkillTarget, "all">;
  path: string;
  target: Exclude<SkillTarget, "all">;
  directory: string;
  /** Per-file outcome, so a rerun can be seen to have changed nothing. */
  installed: string[];
  updated: string[];
  unchanged: string[];
}

/**
 * Locates the bundled skill directory.
 *
 * The built CLI reads it from dist/, next to the compiled entrypoint; running
 * from source falls back to the repository copy so the command behaves the same
 * during development.
 */
async function skillSourceDirectory(): Promise<string> {
  const candidates = [
    new URL(`./skills/${SKILL_NAME}/`, import.meta.url),
    new URL(`../plugins/langfuse-cli/skills/${SKILL_NAME}/`, import.meta.url),
    new URL(`../../plugins/langfuse-cli/skills/${SKILL_NAME}/`, import.meta.url),
  ];
  for (const candidate of candidates) {
    const path = fileURLToPath(candidate);
    try {
      const entry = await stat(join(path, "SKILL.md"));
      if (entry.isFile()) return path;
    } catch {
      continue;
    }
  }
  throw new CliError(
    "The bundled skill is missing from this installation",
    EXIT_LOCAL,
  );
}

export async function bundledMarkdown(): Promise<string> {
  if (embeddedSkills) {
    const markdown = embeddedSkills["SKILL.md"];
    if (!markdown) throw new CliError("The bundled skill is missing from this installation", EXIT_LOCAL);
    return markdown;
  }
  return readFile(join(await skillSourceDirectory(), "SKILL.md"), "utf8");
}

async function bundledFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    // Node reports parentPath (>=20.12) or path (earlier) for nested entries.
    const parent =
      (entry as { parentPath?: string; path?: string }).parentPath ??
      (entry as { path?: string }).path ??
      root;
    files.push(relative(root, join(parent, entry.name)).split(sep).join("/"));
  }
  return files.sort();
}

function claudeSkillDirectory(): string {
  const configured = process.env.CLAUDE_CONFIG_DIR;
  const base = configured ? configured : join(homedir(), ".claude");
  return join(base, "skills", SKILL_NAME);
}

function codexSkillDirectory(): string {
  return join(homedir(), ".agents", "skills", SKILL_NAME);
}

/** Directory overrides, used by tests to avoid writing into a real home. */
export interface InstallOptions {
  claudeDirectory?: string;
  codexDirectory?: string;
}

function targetDirectories(
  target: SkillTarget,
  options: InstallOptions,
): Array<{ target: Exclude<SkillTarget, "all">; directory: string }> {
  const codex = {
    target: "codex" as const,
    directory: options.codexDirectory ?? codexSkillDirectory(),
  };
  const claude = {
    target: "claude" as const,
    directory: options.claudeDirectory ?? claudeSkillDirectory(),
  };
  if (target === "codex") return [codex];
  if (target === "claude") return [claude];
  return [codex, claude];
}

export function parseSkillTarget(value: string | undefined): SkillTarget {
  if (value === undefined) return "all";
  if (value === "all" || value === "codex" || value === "claude") return value;
  throw new CliError(
    `Unknown skill target: ${value} (expected all, codex or claude)`,
    EXIT_USAGE,
  );
}

export async function installSkills(
  target: SkillTarget,
  options: InstallOptions = {},
): Promise<InstallResult[]> {
  const contents = await skillContents();

  const inspections = await inspectSkills(target, options);
  for (const inspected of inspections) {
    if (inspected.unreadableFiles.length) throw new CliError(
      `Cannot install into ${inspected.directory}: unreadable or unsafe managed path ${inspected.unreadableFiles[0]}`, EXIT_LOCAL,
    );
  }
  const results: InstallResult[] = [];
  for (const inspected of inspections) {
    const {agent, directory, missingFiles, changedFiles} = inspected;
    const installed = new Set(missingFiles);
    const updated = new Set(changedFiles);
    const unchanged: string[] = [];
    for (const [file, content] of contents) {
      if (!installed.has(file) && !updated.has(file)) { unchanged.push(file); continue; }
      const path = join(directory, ...file.split("/"));
      await assertManagedPath(directory, file);
      atomicWrite(path, content);
    }
    const status = updated.size || (installed.size && unchanged.length) ? "updated" : installed.size ? "installed" : "unchanged";
    results.push({
      agent, target: agent, directory, path: directory, status,
      skill: SKILL_NAME, bundledVersion: packageJson.version, installedVersion: packageJson.version,
      installed: missingFiles, updated: changedFiles, unchanged,
    });
  }
  return results;
}

async function assertManagedPath(directory: string, file: string): Promise<void> {
  const parts = file.split("/");
  if (parts.some(part => !part || part === "." || part === ".." || part.includes("\\"))) throw new CliError("Invalid bundled Skill path", EXIT_LOCAL);
  const parent = dirname(directory);
  const directories = basename(parent) === "skills" ? [dirname(parent), parent, directory] : [directory];
  for (const part of parts.slice(0, -1)) directories.push(join(directories[directories.length - 1], part));
  for (const parent of directories) {
    try {
      if (!(await lstat(parent)).isDirectory()) throw new CliError(`Unsafe Skill directory: ${parent}`, EXIT_LOCAL);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  const path = join(directory, ...parts);
  try {
    if (!(await lstat(path)).isFile()) throw new CliError(`Unsafe Skill file: ${path}`, EXIT_LOCAL);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

async function skillContents(): Promise<Map<string, string>> {
  if (embeddedSkills) {
    if (!embeddedSkills["SKILL.md"]) throw new CliError("The bundled skill is missing from this installation", EXIT_LOCAL);
    return new Map(Object.keys(embeddedSkills).sort().map((path) => [path, embeddedSkills![path]]));
  }
  const source = await skillSourceDirectory();
  const contents = new Map<string, string>();
  for (const path of await bundledFiles(source)) contents.set(path, await readFile(join(source, path), "utf8"));
  return contents;
}

async function readForComparison(path: string, maximum: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await file.stat()).isFile()) throw new Error("not a regular file");
    const bytes = Buffer.alloc(maximum);
    let length = 0;
    while (length < maximum) {
      const { bytesRead } = await file.read(bytes, length, maximum - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    return bytes.subarray(0, length);
  } finally { await file.close(); }
}

export async function inspectSkills(target: SkillTarget, options: InstallOptions = {}): Promise<StatusResult[]> {
  const contents = await skillContents();
  const results: StatusResult[] = [];
  for (const {target: agent, directory} of targetDirectories(target, options)) {
    const result: StatusResult = {
      target: agent, agent, path: directory, skill: SKILL_NAME, directory, status: "current", bundledVersion: packageJson.version,
      installedVersion: null, changedFiles: [], missingFiles: [], unreadableFiles: [],
    };
    for (const [relative, text] of contents) {
      const expected = Buffer.from(text);
      try {
        await assertManagedPath(directory, relative);
        const actual = await readForComparison(join(directory, ...relative.split("/")), expected.length + 1);
        if (relative === "SKILL.md") result.installedVersion = skillVersion(actual.toString("utf8")) ?? null;
        if (!actual.equals(expected)) result.changedFiles.push(relative);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") result.missingFiles.push(relative);
        else result.unreadableFiles.push(relative);
      }
    }
    result.status = result.unreadableFiles.length ? "unreadable"
      : result.missingFiles.includes("SKILL.md") ? "missing"
      : result.changedFiles.length || result.missingFiles.length ? "different" : "current";
    results.push(result);
  }
  return results;
}

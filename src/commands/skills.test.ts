import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CliError } from "../errors";
import { inspectSkills, installSkills, parseSkillTarget, setEmbeddedSkills } from "./skills";
import packageJson from "../../package.json";

async function scratch(): Promise<string> {
  return mkdtemp(join(tmpdir(), "langfuse-skills-"));
}

describe("skill target parsing", () => {
  test("defaults to installing for both agents", () => {
    expect(parseSkillTarget(undefined)).toBe("all");
  });

  test("accepts the named agents", () => {
    expect(parseSkillTarget("codex")).toBe("codex");
    expect(parseSkillTarget("claude")).toBe("claude");
  });

  test("rejects anything else instead of guessing", () => {
    expect(() => parseSkillTarget("unknown-agent")).toThrow(CliError);
  });
});

describe("skill installation", () => {
  test("status detects same-version edits and missing references without rewriting files", async () => {
    const directory = await scratch();
    const options = { claudeDirectory: join(directory, "skill") };
    try {
      const missing = (await inspectSkills("claude", options))[0];
      expect(missing.status).toBe("missing");
      expect(await Bun.file(join(options.claudeDirectory, "SKILL.md")).exists()).toBe(false);
      await installSkills("claude", options);
      expect((await inspectSkills("claude", options))[0].status).toBe("current");
      const notices = await readFile(join(options.claudeDirectory, "THIRD_PARTY_NOTICES.md"), "utf8");
      expect(notices).toContain("Copyright (c) 2023-2026 Langfuse GmbH");
      expect(notices).toContain("All third party components");
      const path = join(options.claudeDirectory, "SKILL.md");
      const edited = await readFile(path, "utf8") + "\nCustom notes.\n";
      await writeFile(path, edited);
      await rm(join(options.claudeDirectory, "references/cli.md"));
      await writeFile(join(options.claudeDirectory, "unmanaged.txt"), "keep me");
      const changed = (await inspectSkills("claude", options))[0];
      expect(changed.status).toBe("different");
      expect(changed.installedVersion).toBe(packageJson.version);
      expect(changed.changedFiles).toEqual(["SKILL.md"]);
      expect(changed.missingFiles).toEqual(["references/cli.md"]);
      expect(await readFile(path, "utf8")).toBe(edited);
      expect(await readFile(join(options.claudeDirectory, "unmanaged.txt"), "utf8")).toBe("keep me");
      await rm(path);
      await mkdir(path);
      const unreadable = (await inspectSkills("claude", options))[0];
      expect(unreadable.status).toBe("unreadable");
      expect(unreadable.unreadableFiles).toEqual(["SKILL.md"]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  test("embedded files support installation and inspection without a source directory", async () => {
    const directory = await scratch();
    setEmbeddedSkills({ "SKILL.md": `---\nversion: ${packageJson.version}\n---\nEmbedded test skill\n`, "references/example.md": "Embedded reference" });
    try {
      const options = { claudeDirectory: directory };
      await installSkills("claude", options);
      expect(await readFile(join(directory, "references/example.md"), "utf8")).toBe("Embedded reference");
      const status = (await inspectSkills("claude", options))[0];
      expect(status.status).toBe("current");
      expect(status.installedVersion).toBe(packageJson.version);
    } finally {
      setEmbeddedSkills(undefined);
      await rm(directory, { recursive: true, force: true });
    }
  });
  test("installs the SKILL.md together with every reference it links to", async () => {
    const directory = await scratch();
    try {
      const [result] = await installSkills("claude", {
        claudeDirectory: directory,
      });
      expect(result.target).toBe("claude");

      // The regression this guards: get-skill printed only SKILL.md, leaving
      // every references/*.md link dangling.
      const skill = await readFile(join(directory, "SKILL.md"), "utf8");
      const links = [
        ...new Set(skill.match(/references\/[a-z0-9-]+\.md/g) ?? []),
      ];
      expect(links.length).toBeGreaterThan(0);
      for (const link of links) {
        expect(await Bun.file(join(directory, link)).exists()).toBe(true);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("reports installed, then updated, then unchanged", async () => {
    const directory = await scratch();
    try {
      const first = (await installSkills("claude", { claudeDirectory: directory }))[0];
      expect(first).toMatchObject({skill: "langfuse", bundledVersion: packageJson.version, installedVersion: packageJson.version});
      expect(first.installed.length).toBeGreaterThan(0);
      expect(first.updated).toEqual([]);
      expect(first.unchanged).toEqual([]);

      const second = (await installSkills("claude", { claudeDirectory: directory }))[0];
      expect(second.installed).toEqual([]);
      expect(second.updated).toEqual([]);
      expect(second.unchanged.length).toBe(first.installed.length);

      await writeFile(join(directory, "SKILL.md"), "stale content");
      const third = (await installSkills("claude", { claudeDirectory: directory }))[0];
      expect(third).toMatchObject({skill: "langfuse", bundledVersion: packageJson.version, installedVersion: packageJson.version});
      expect(third.updated).toEqual(["SKILL.md"]);
      expect(third.installed).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("leaves files it does not manage alone", async () => {
    const directory = await scratch();
    try {
      await mkdir(join(directory, "notes"), { recursive: true });
      await writeFile(join(directory, "notes", "local.md"), "keep me");
      await installSkills("claude", { claudeDirectory: directory });
      expect(await readFile(join(directory, "notes", "local.md"), "utf8")).toBe(
        "keep me",
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("installs for both agents by default and only one when targeted", async () => {
    const claude = await scratch();
    const codex = await scratch();
    try {
      const both = await installSkills("all", {
        claudeDirectory: claude,
        codexDirectory: codex,
      });
      expect(both.map((entry) => entry.target).sort()).toEqual(["claude", "codex"]);
      expect(await Bun.file(join(claude, "SKILL.md")).exists()).toBe(true);
      expect(await Bun.file(join(codex, "SKILL.md")).exists()).toBe(true);

      const onlyCodex = await installSkills("codex", {
        claudeDirectory: join(claude, "unused"),
        codexDirectory: codex,
      });
      expect(onlyCodex).toHaveLength(1);
      expect(onlyCodex[0].target).toBe("codex");
      expect(await Bun.file(join(claude, "unused", "SKILL.md")).exists()).toBe(false);
    } finally {
      await rm(claude, { recursive: true, force: true });
      await rm(codex, { recursive: true, force: true });
    }
  });

  test("the bundled skill points at this CLI, not npx", async () => {
    const directory = await scratch();
    try {
      await installSkills("claude", { claudeDirectory: directory });
      const skill = await readFile(join(directory, "SKILL.md"), "utf8");
      expect(skill).not.toContain("npx langfuse-cli");
      expect(skill).not.toContain("bunx langfuse-cli");
      // The skill must never instruct an agent to collect a secret key.
      expect(skill).toContain("--secret-key-stdin");
      expect(skill).toContain("langfuse-cli init");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

test.each(["codex", "claude"] as const)("protects %s Skill directories, nested references and non-regular files", async agent => {
  const root = await scratch();
  const directory = join(root, agent, "skills", "langfuse");
  const outside = join(root, "outside");
  const options = {codexDirectory: directory, claudeDirectory: directory};
  try {
    await mkdir(outside);
    await writeFile(join(outside, "proof"), "untouched");
    await mkdir(join(root, agent, "skills"), {recursive: true});
    await symlink(outside, directory, "dir");
    expect((await inspectSkills(agent, options))[0].status).toBe("unreadable");
    await expect(installSkills(agent, options)).rejects.toThrow("unsafe");
    await rm(directory);
    await installSkills(agent, options);
    const ref = join(directory, "references");
    await rm(ref, {recursive: true});
    await symlink(outside, ref, "dir");
    expect((await inspectSkills(agent, options))[0].unreadableFiles).toContain("references/cli.md");
    await expect(installSkills(agent, options)).rejects.toThrow("unsafe");
    expect(await readdir(outside)).toEqual(["proof"]);
    await rm(ref);
    await mkdir(ref);
    const leaf = join(ref, "cli.md");
    await symlink(join(outside, "proof"), leaf);
    await expect(installSkills(agent, options)).rejects.toThrow("unsafe");
    expect(await readFile(join(outside, "proof"), "utf8")).toBe("untouched");
    await rm(leaf);
    if (process.platform !== "win32") {
      expect(Bun.spawnSync(["mkfifo", leaf]).exitCode).toBe(0);
      expect((await inspectSkills(agent, options))[0].status).toBe("unreadable");
      await expect(installSkills(agent, options)).rejects.toThrow("unsafe");
      await rm(leaf);
    }
    await mkdir(leaf);
    expect((await inspectSkills(agent, options))[0].status).toBe("unreadable");
    await rm(leaf, {recursive: true});
    await writeFile(join(ref, "extra.md"), "unmanaged");
    await writeFile(join(directory, "SKILL.md"), "old");
    const changed = (await inspectSkills(agent, options))[0];
    expect(changed.status).toBe("different");
    expect(changed.missingFiles.length).toBeGreaterThan(1);
    expect(changed.changedFiles).toEqual(["SKILL.md"]);
    expect((await installSkills(agent, options))[0].status).toBe("updated");
    expect((await inspectSkills(agent, options))[0].status).toBe("current");
    expect((await installSkills(agent, options))[0].status).toBe("unchanged");
    expect(await readFile(join(ref, "extra.md"), "utf8")).toBe("unmanaged");
  } finally { await rm(root, {recursive: true, force: true}); }
});

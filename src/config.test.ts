import { describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  Config,
  normalizeHost,
  profileDescription,
  resolveCredentials,
  fallbackCredentialPath,
} from "./config";
import { fileStore, type CredentialStore } from "./credentials";
import { CliError } from "./errors";

const HOST = "https://langfuse.example.com";

function configWith(profiles: Record<string, { host: string; publicKey: string }>, current?: string) {
  const config = Config.empty("/tmp/does-not-exist/config.json");
  for (const [name, profile] of Object.entries(profiles)) {
    config.addProfile(name, profile.host, profile.publicKey);
  }
  if (current) config.useProfile(current);
  return config;
}

/** Records every account looked up, to prove when the store is not consulted. */
function trackingStore(entries: Record<string, string> = {}): CredentialStore & {
  reads: string[];
} {
  const reads: string[] = [];
  return {
    id: "test",
    description: "test store",
    systemBacked: true,
    reads,
    async get(account) {
      reads.push(account);
      return entries[account] ?? null;
    },
    async set(account, secret) {
      entries[account] = secret;
    },
    async delete(account) {
      delete entries[account];
    },
  };
}

describe("host normalization", () => {
  test.each([
    "https://user:TOP_SECRET@host.example/proxy",
    "https://host.example/proxy?token=TOP_SECRET",
    "https://host.example/proxy#TOP_SECRET",
    "https://host.example/proxy?",
    "https://host.example/proxy#",
    "https://user:TOP_SECRET@[invalid",
  ])("rejects unsafe host URLs without echoing their contents: %s", (host) => {
    try {
      normalizeHost(host);
      throw new Error("expected host rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).exitCode).toBe(3);
      expect((error as Error).message).not.toContain("TOP_SECRET");
    }
  });

  test("preserves valid reverse-proxy paths and encoded delimiters", () => {
    expect(normalizeHost("https://host.example/lf%3F%23/proxy/")).toBe("https://host.example/lf%3F%23/proxy");
  });
  test("strips trailing slashes and keeps the scheme", () => {
    expect(normalizeHost("https://a.example.com///")).toBe("https://a.example.com");
  });

  test("rejects a URL without a scheme", () => {
    expect(() => normalizeHost("langfuse.example.com")).toThrow("Invalid host URL");
  });

  test("rejects a non-http scheme", () => {
    expect(() => normalizeHost("ftp://a.example.com")).toThrow("Unsupported host scheme");
  });
});

describe("profile storage", () => {
  test("loading a stored unsafe host fails without echoing or rewriting it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "langfuse-invalid-host-"));
    try {
      const path = join(directory, "config.json");
      const text = JSON.stringify({ profiles: { test: { host: "https://u:TOP_SECRET@host.example", publicKey: "pk" } } });
      await writeFile(path, text);
      const result = Config.load(path);
      await expect(result).rejects.toBeInstanceOf(CliError);
      await expect(result).rejects.toMatchObject({ exitCode: 3 });
      await expect(result).rejects.toThrow(path);
      await expect(result).rejects.not.toThrow("TOP_SECRET");
      expect(await readFile(path, "utf8")).toBe(text);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  test("unsafe profile updates leave the existing target unchanged", () => {
    const config = configWith({ test: { host: HOST, publicKey: "pk" } });
    expect(() => config.updateProfile("test", { host: "https://u:TOP_SECRET@host.example" })).toThrow();
    expect(config.profile("test")?.host).toBe(HOST);
  });
  test("the first profile requires explicit selection", () => {
    const config = configWith({ a: { host: HOST, publicKey: "pk-a" } });
    expect(config.currentProfile).toBeUndefined();
  });

  test("adding a duplicate name fails", () => {
    const config = configWith({ a: { host: HOST, publicKey: "pk-a" } });
    expect(() => config.addProfile("a", HOST, "pk-a")).toThrow("already exists");
  });

  test("a profile name with a path separator is rejected", () => {
    const config = Config.empty("/tmp/x.json");
    expect(() => config.addProfile("../escape", HOST, "pk")).toThrow(
      "Invalid profile name",
    );
  });

  test("changing the host is reported so the caller can clear the secret", () => {
    const config = configWith({ a: { host: HOST, publicKey: "pk-a" } });
    expect(config.updateProfile("a", { host: "https://other.example.com" }))
      .toEqual({ hostChanged: true });
    // An equivalent URL keeps the key: only a real move invalidates it.
    expect(config.updateProfile("a", { host: "https://other.example.com/" }))
      .toEqual({ hostChanged: false });
  });

  test("a description is kept by other updates and cleared by an empty one", () => {
    const config = Config.empty("/tmp/x.json");
    config.addProfile("prod", HOST, "pk", "Production traces");
    expect(config.profile("prod")?.description).toBe("Production traces");
    // Re-running setup updates only the host and key.
    config.updateProfile("prod", { host: "https://other.example.com", publicKey: "pk-2" });
    expect(config.profile("prod")?.description).toBe("Production traces");
    config.updateProfile("prod", { description: "" });
    expect(config.profile("prod")).not.toHaveProperty("description");
  });

  test("an API version is kept by other updates and cleared by an empty one", () => {
    const config = Config.empty("/tmp/x.json");
    config.addProfile("selfhosted", HOST, "pk", undefined, "auto");
    expect(config.profile("selfhosted")?.apiVersion).toBe("auto");
    config.updateProfile("selfhosted", { host: "https://other.example.com", publicKey: "pk-2" });
    expect(config.profile("selfhosted")?.apiVersion).toBe("auto");
    config.updateProfile("selfhosted", { apiVersion: "3" });
    expect(config.profile("selfhosted")?.apiVersion).toBe("3");
    config.updateProfile("selfhosted", { apiVersion: "" });
    expect(config.profile("selfhosted")).not.toHaveProperty("apiVersion");
  });

  test("a description must be one line of at most 200 characters", () => {
    expect(profileDescription("  Production traces ")).toBe("Production traces");
    expect(() => profileDescription("two\nlines")).toThrow("one line");
    expect(() => profileDescription("x".repeat(201))).toThrow("one line");
  });

  test("a stored description and API version survive loading", async () => {
    const directory = await mkdtemp(join(tmpdir(), "langfuse-config-"));
    try {
      const path = join(directory, "config.json");
      await writeFile(
        path,
        JSON.stringify({
          profiles: {
            prod: { host: HOST, publicKey: "pk", description: "Production traces", apiVersion: "auto" },
          },
        }),
      );
      expect((await Config.load(path)).profile("prod")).toMatchObject({
        description: "Production traces",
        apiVersion: "auto",
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("removing the current profile clears the selection", () => {
    const config = configWith(
      { a: { host: HOST, publicKey: "pk-a" }, b: { host: HOST, publicKey: "pk-b" } },
      "a",
    );
    config.removeProfile("a");
    expect(config.currentProfile).toBeUndefined();
  });

  test("round-trips through disk with 0600 permissions", async () => {
    const directory = await mkdtemp(join(tmpdir(), "langfuse-config-"));
    try {
      const path = join(directory, "config.json");
      const config = Config.empty(path);
      config.addProfile("prod", HOST, "pk-prod");
      await config.save();

      const reloaded = await Config.load(path);
      expect(reloaded.profile("prod")).toEqual({ credentialStore: null, host: HOST, publicKey: "pk-prod" });

      const stats = await Bun.file(path).stat();
      expect(stats.mode & 0o777).toBe(0o600);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("a missing file loads as an empty config", async () => {
    const config = await Config.load("/tmp/langfuse-cli-absent/config.json");
    expect(config.names()).toEqual([]);
  });

  test("a malformed file reports the path instead of throwing opaquely", async () => {
    const directory = await mkdtemp(join(tmpdir(), "langfuse-config-"));
    try {
      const path = join(directory, "config.json");
      await writeFile(path, "{ not json");
      await expect(Config.load(path)).rejects.toThrow("is not valid JSON");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("entries without a host are dropped rather than half-loaded", async () => {
    const directory = await mkdtemp(join(tmpdir(), "langfuse-config-"));
    try {
      const path = join(directory, "config.json");
      await writeFile(
        path,
        JSON.stringify({
          currentProfile: "broken",
          profiles: { broken: { publicKey: "pk" }, ok: { host: HOST, publicKey: "pk" } },
        }),
      );
      const config = await Config.load(path);
      expect(config.names()).toEqual(["ok"]);
      expect(config.currentProfile).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("connection resolution", () => {
  test("explicit and environment hosts use the same credential-free boundary", () => {
    const config = Config.empty("/tmp/unused-config.json");
    const host = "https://u:TOP_SECRET@host.example";
    expect(() => config.resolveTarget({ explicitHost: host })).toThrow("user information");
    expect(() => config.resolveTarget({ environmentHost: host })).toThrow("user information");
  });
  test("order is --host, --profile, environment, then the default profile", () => {
    const config = configWith(
      { a: { host: "https://a.example.com", publicKey: "pk-a" }, b: { host: "https://b.example.com", publicKey: "pk-b" } },
      "a",
    );
    expect(config.resolveTarget({ explicitHost: "https://flag.example.com" }).host)
      .toBe("https://flag.example.com");
    expect(config.resolveTarget({ selectedProfile: "b" }).host)
      .toBe("https://b.example.com");
    expect(config.resolveTarget({ environmentHost: "https://env.example.com" }).host)
      .toBe("https://env.example.com");
    expect(config.resolveTarget({}).host).toBe("https://a.example.com");
  });

  test("an unconfigured CLI names the command that fixes it", () => {
    const config = Config.empty("/tmp/x.json");
    expect(() => config.resolveTarget({})).toThrow("langfuse-cli init");
  });

  test("a named profile that does not exist is an error, not a fallback", () => {
    const config = configWith({ a: { host: HOST, publicKey: "pk-a" } });
    expect(() => config.resolveTarget({ selectedProfile: "missing" })).toThrow(
      "does not exist",
    );
  });

  test("an explicit host never reads a stored secret", async () => {
    const config = configWith({ a: { host: HOST, publicKey: "pk-a" } }, "a");
    const store = trackingStore({ a: "sk-stored" });
    const target = config.resolveTarget({ explicitHost: "https://flag.example.com" });

    await expect(
      resolveCredentials(target, { publicKey: "pk-env" }, store),
    ).rejects.toThrow("LANGFUSE_SECRET_KEY is required with --host");
    expect(store.reads).toEqual([]);

    const resolved = await resolveCredentials(
      target,
      { publicKey: "pk-env", secretKey: "sk-env" },
      store,
    );
    expect(resolved.secretKey).toBe("sk-env");
    expect(resolved.credentialSource).toBe("environment");
    expect(store.reads).toEqual([]);
  });

  test("the environment secret overrides a profile's stored key", async () => {
    const config = configWith({ a: { host: HOST, publicKey: "pk-a" } }, "a");
    const store = trackingStore({ a: "sk-stored" });
    const resolved = await resolveCredentials(
      config.resolveTarget({}),
      { secretKey: "sk-env" },
      store,
    );
    expect(resolved.secretKey).toBe("sk-env");
    expect(resolved.credentialSource).toBe("environment");
    expect(store.reads).toEqual([]);
  });

  test("a profile without a stored key points at auth login", async () => {
    const config = configWith({ a: { host: HOST, publicKey: "pk-a" } }, "a");
    await expect(
      resolveCredentials(config.resolveTarget({}), {}, trackingStore()),
    ).rejects.toThrow("auth login");
  });

  test("a profile supplies host, public key and stored secret together", async () => {
    const config = configWith({ a: { host: HOST, publicKey: "pk-a" } }, "a");
    const resolved = await resolveCredentials(
      config.resolveTarget({}),
      {},
      trackingStore({ a: "sk-stored" }),
    );
    expect(resolved).toMatchObject({
      host: HOST,
      publicKey: "pk-a",
      secretKey: "sk-stored",
      profile: "a",
      credentialSource: "profile",
    });
  });
});

describe("credential file fallback", () => {
  test("lives beside the config file it belongs to", () => {
    expect(fallbackCredentialPath("/a/b/config.json")).toBe("/a/b/credentials.json");
  });

  test("stores secrets with 0600 permissions and deletes idempotently", async () => {
    const directory = await mkdtemp(join(tmpdir(), "langfuse-creds-"));
    try {
      const path = join(directory, "credentials.json");
      const store = fileStore(path);
      expect(await store.get("a")).toBeNull();

      await store.set("a", "sk-secret");
      expect(await store.get("a")).toBe("sk-secret");

      const stats = await Bun.file(path).stat();
      expect(stats.mode & 0o777).toBe(0o600);

      await store.delete("a");
      await store.delete("a");
      expect(await store.get("a")).toBeNull();
      expect(await readFile(path, "utf8")).not.toContain("sk-secret");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")("reads and mutations reject unsafe credential files", async () => {
    const directory = await mkdtemp(join(tmpdir(), "langfuse-file-store-access-"));
    try {
      const path = join(directory, "credentials.json");
      const protectedPath = join(directory, "outside.json");
      const original = '{"a":"original"}';
      await writeFile(protectedPath, original, {mode: 0o600});
      const store = fileStore(path);
      const rejectAccess = async () => {
        await expect(store.get("a")).rejects.toMatchObject({exitCode: 3});
        await expect(store.set("a", "replacement")).rejects.toMatchObject({exitCode: 3});
        await expect(store.delete("a")).rejects.toMatchObject({exitCode: 3});
      };
      await symlink(protectedPath, path);
      await rejectAccess();
      expect((await lstat(path)).isSymbolicLink()).toBe(true);
      expect(await readFile(protectedPath, "utf8")).toBe(original);
      await rm(path);
      expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
      await rejectAccess();
      expect((await lstat(path)).isFIFO()).toBe(true);
      await rm(path);
      await mkdir(path);
      await rejectAccess();
      await rm(path, {recursive: true});
      await writeFile(path, original, {mode: 0o600});
      expect(await store.get("a")).toBe("original");
      for (const mode of [0o640, 0o606]) {
        await chmod(path, mode);
        await rejectAccess();
        expect(await readFile(path, "utf8")).toBe(original);
      }
      await chmod(path, 0o600);
      const getuid = process.getuid!;
      const actual = getuid();
      process.getuid = () => actual + 1000;
      try { await rejectAccess(); } finally { process.getuid = getuid; }
      expect(await store.get("a")).toBe("original");
    } finally { await rm(directory, {recursive: true, force: true}); }
  });

  test("is reported as not system-backed so callers can warn", () => {
    expect(fileStore("/tmp/x.json").systemBacked).toBe(false);
  });
});

describe("error typing", () => {
  test("configuration failures carry the configuration exit code", () => {
    const config = Config.empty("/tmp/x.json");
    try {
      config.resolveTarget({});
      throw new Error("expected a CliError");
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).exitCode).toBe(3);
    }
  });
});

test("a stale writer leaves the newer configuration and credentials intact", async () => {
  const directory = await mkdtemp(join(tmpdir(), "langfuse-stale-config-"));
  try {
    const path = join(directory, "config.json");
    const first = await Config.load(path);
    const stale = await Config.load(path);
    first.addProfile("alpha", HOST, "pk");
    await first.save();
    const store = trackingStore({alpha: "old"});
    await expect(stale.save({store, name: "alpha", value: "replacement"})).rejects.toMatchObject({exitCode: 3});
    expect(store.reads).toEqual([]);
    expect((await Config.load(path)).names()).toEqual(["alpha"]);
    expect(await store.get("alpha")).toBe("old");
  } finally { await rm(directory, {recursive: true, force: true}); }
});

test("a credential change is rolled back when the config replacement fails", async () => {
  const directory = await mkdtemp(join(tmpdir(), "langfuse-rollback-config-"));
  try {
    const path = join(directory, "config.json");
    const config = Config.empty(path);
    config.addProfile("alpha", HOST, "pk");
    const base = trackingStore({alpha: "old"});
    const store: CredentialStore = {
      ...base,
      async set(name, value) {
        await base.set(name, value);
        // Replacing an existing directory with a file must fail on every platform.
        if (value === "replacement") await mkdir(path);
      },
    };
    await expect(config.save({store, name: "alpha", value: "replacement"})).rejects.toMatchObject({exitCode: 3});
    expect(await base.get("alpha")).toBe("old");
  } finally { await rm(directory, {recursive: true, force: true}); }
});

describe("credential-store migration", () => {
  const fixture = async () => {
    const directory = await mkdtemp(join(tmpdir(), "langfuse-store-transition-"));
    const path = join(directory, "config.json");
    const config = Config.empty(path);
    const file = fileStore(join(directory, "credentials.json"));
    const keychain = trackingStore();
    for (const name of ["alpha", "beta"]) {
      config.addProfile(name, HOST, "pk");
      await config.save({store: file, name, value: "secret-" + name});
    }
    config.useProfile("beta");
    await config.save();
    const openStore = async (kind: string) => kind === "file" ? file : keychain;
    return {directory, path, config, file, keychain, openStore};
  };

  test("changing the preference preserves old references and migrates all accounts on request", async () => {
    const {directory, path, config, file, keychain, openStore} = await fixture();
    try {
      expect(await config.changeStore("keychain", false, "file", openStore)).toEqual({moved: 0, missing: 0});
      const reopened = await Config.load(path);
      expect(reopened.credentialStore).toBe("keychain");
      expect(reopened.profile("alpha")?.credentialStore).toBe("file");
      expect(keychain.reads).toEqual([]);
      expect(await reopened.changeStore("keychain", true, "keychain", openStore)).toEqual({moved: 2, missing: 0});
      const saved = await Config.load(path);
      expect(saved.currentProfile).toBe("beta");
      for (const name of ["alpha", "beta"]) {
        expect(saved.profile(name)?.credentialStore).toBe("keychain");
        expect(await file.get(name)).toBeNull();
        expect(await keychain.get(name)).toBe("secret-" + name);
      }
      expect(await saved.changeStore("keychain", true, "keychain", openStore)).toEqual({moved: 0, missing: 0});
      expect(await readFile(path, "utf8")).not.toContain("secret-alpha");
    } finally { await rm(directory, {recursive: true, force: true}); }
  });

  test("a missing source credential cannot select an unrelated destination entry", async () => {
    const {directory, config, file, keychain, openStore} = await fixture();
    try {
      await file.delete("alpha");
      await keychain.set("alpha", "unrelated");
      expect(await config.changeStore("keychain", true, "file", openStore)).toEqual({moved: 1, missing: 1});
      expect(config.profile("alpha")?.credentialStore).toBe("file");
      expect(await keychain.get("alpha")).toBe("unrelated");
    } finally { await rm(directory, {recursive: true, force: true}); }
  });

  test.each(["verify", "cleanup"])("rotation restores the original key and config when %s fails", async stage => {
    const {directory, path, config, file, keychain} = await fixture();
    try {
      const original = await readFile(path, "utf8");
      await keychain.set("alpha", "unrelated");
      config.updateProfile("alpha", {host: "https://new.example", publicKey: "new-public-key"});
      if (stage === "verify") {
        const get = keychain.get.bind(keychain);
        keychain.get = async name => {
          const value = await get(name);
          return value === "replacement" ? null : value;
        };
      } else {
        const remove = file.delete.bind(file);
        file.delete = async name => {
          // At cleanup time the new config and credential must already be usable together.
          expect((await Config.load(path)).profile(name)).toMatchObject({host: "https://new.example", credentialStore: "keychain"});
          expect(await keychain.get(name)).toBe("replacement");
          await remove(name);
          throw new Error("source cleanup interrupted");
        };
      }
      await expect(config.save({store: file, target: keychain, name: "alpha", value: "replacement"})).rejects.toMatchObject({exitCode: 3});
      expect(await readFile(path, "utf8")).toBe(original);
      expect(await file.get("alpha")).toBe("secret-alpha");
      expect(await file.get("beta")).toBe("secret-beta");
      expect(await keychain.get("alpha")).toBe("unrelated");
    } finally { await rm(directory, {recursive: true, force: true}); }
  });

  test.each(["destination", "cleanup"])("a %s failure restores all references and both stores", async stage => {
    const {directory, path, config, file, keychain, openStore} = await fixture();
    try {
      const old = await readFile(path, "utf8");
      await keychain.set("alpha", "previous");
      if (stage === "destination") {
        const set = keychain.set.bind(keychain);
        keychain.set = async (name, secret) => {
          await set(name, secret);
          if (name === "beta" && secret === "secret-beta") throw new Error("destination failed after writing");
        };
      } else {
        const remove = file.delete.bind(file);
        file.delete = async name => {
          await remove(name);
          if (name === "beta") throw new Error("source cleanup failed after removal");
        };
      }
      await expect(config.changeStore("keychain", true, "file", openStore)).rejects.toMatchObject({exitCode: 3});
      expect(await readFile(path, "utf8")).toBe(old);
      expect(await file.get("alpha")).toBe("secret-alpha");
      expect(await file.get("beta")).toBe("secret-beta");
      expect(await keychain.get("alpha")).toBe("previous");
      expect(await keychain.get("beta")).toBeNull();
    } finally { await rm(directory, {recursive: true, force: true}); }
  });

  test("different configuration filenames use different file stores in the same directory", () => {
    expect(fallbackCredentialPath("/some/path/config.json")).not.toBe(fallbackCredentialPath("/some/path/staging.json"));
  });
});

// Secret-key storage backed by the operating-system credential store.
//
// The CLI keeps zero runtime dependencies, so every backend shells out to a
// tool that ships with the platform instead of linking a native module. Each
// backend receives the secret on stdin: an argv-borne secret would be visible
// to any process that can read the process list, which is exactly the exposure
// this module exists to remove.
//
// Only the secret key is stored here. The public key and host live in the
// config file, where they stay reviewable.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { lstat, mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";

import { atomicWrite } from "./files";
import { CliError, EXIT_CONFIG } from "./errors";

export const CREDENTIAL_SERVICE = "langfuse-cli";

export interface CredentialStore {
  /** Stable identifier reported by `doctor` and `config show`. */
  readonly id: string;
  /** Human-readable backend name for diagnostics. */
  readonly description: string;
  /** True when secrets are protected by the operating system rather than a file. */
  readonly systemBacked: boolean;
  forProfile?(name: string): Promise<CredentialStore>;
  get(account: string): Promise<string | null>;
  set(account: string, secret: string): Promise<void>;
  delete(account: string): Promise<void>;
}

export type StoreKind = "keychain" | "security" | "file";

export function storeKind(store: CredentialStore): StoreKind {
  if (store.id === "security") return "security";
  return store.systemBacked ? "keychain" : "file";
}

export function parseStoreKind(value: unknown): StoreKind {
  if (value === "keychain" || value === "file") return value;
  if (value === "security") {
    if (process.platform !== "darwin") throw new CliError("The security credential store requires macOS", 2);
    return value;
  }
  throw new CliError("Expected credential-store keychain, security (macOS) or file", 2);
}

/** Non-default config files never share keychain entries, even for matching profile names. */
function scopedKeychain(store: CredentialStore, configPath?: string): CredentialStore {
  if (!configPath) return store;
  const scope = createHash("sha256").update(configPath).digest("hex");
  const key = (name: string) => `config:${scope}:${name}`;
  return {...store, get: name => store.get(key(name)), set: (name, value) => store.set(key(name), value), delete: name => store.delete(key(name))};
}

export async function forProfile(store: CredentialStore, name: string): Promise<CredentialStore> {
  return store.forProfile?.(name) ?? store;
}

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCommand(
  command: string,
  args: string[],
  stdin?: string,
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      timeout: command === securityTool || command === "/usr/bin/osascript" ? 60_000 : undefined,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
    // A backend that never reads stdin closes the pipe first; that EPIPE is
    // expected and must not surface as a failure.
    child.stdin.on("error", () => {});
    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

async function commandExists(command: string): Promise<boolean> {
  try {
    const probe = await runCommand(
      process.platform === "win32" ? "where" : "which",
      [command],
    );
    return probe.code === 0;
  } catch {
    return false;
  }
}

// security -i splits lines at 4096 bytes. Pass longer values to Security.framework on stdin.
const writeLongSecret = `ObjC.import("Security")
function run([service, account]) {
  const key = ObjC.castRefToObject
  const item = $.NSMutableDictionary.alloc.init
  item.setObjectForKey(key($.kSecClassGenericPassword), key($.kSecClass))
  item.setObjectForKey($(service), key($.kSecAttrService))
  item.setObjectForKey($(account), key($.kSecAttrAccount))
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
  const changes = $.NSDictionary.dictionaryWithObjectForKey(data, key($.kSecValueData))
  let status = $.SecItemUpdate(item, changes)
  if (status === -25300) {
    item.addEntriesFromDictionary(changes)
    status = $.SecItemAdd(item, Ref())
  }
  if (status !== 0) throw Error("Keychain write failed")
}`;

const securityTool = "/usr/bin/security";
const macosKeychain: CredentialStore = {
  id: "macos-keychain",
  description: "macOS login keychain (security)",
  systemBacked: true,

  async get(account) {
    const result = await runCommand(securityTool, [
      "find-generic-password",
      "-a",
      account,
      "-s",
      CREDENTIAL_SERVICE,
      "-w",
    ]);
    if (result.code === 44) return null;
    if (result.code !== 0) throw new CliError("Cannot read the macOS keychain", EXIT_CONFIG);
    const secret = result.stdout.replace(/\n$/, "");
    return secret.length > 0 ? secret : null;
  },

  async set(account, secret) {
    if (!/^[A-Za-z0-9:._-]+$/.test(account)) {
      throw new CliError("Invalid macOS keychain account", EXIT_CONFIG);
    }
    // The -w prompt silently truncates at 128 bytes. Hex keeps input out of the command grammar.
    const line = `add-generic-password -U -a ${account} -s ${CREDENTIAL_SERVICE} -X ${Buffer.from(secret).toString("hex")}\n`;
    const result = line.length < 4096
      ? await runCommand(securityTool, ["-i"], line)
      : await runCommand("/usr/bin/osascript", ["-l", "JavaScript", "-e", writeLongSecret, "--", CREDENTIAL_SERVICE, account], secret);
    if (result.code !== 0) {
      throw new CliError("Cannot store the secret key in the macOS keychain", EXIT_CONFIG);
    }
  },

  async delete(account) {
    const result = await runCommand(securityTool, [
      "delete-generic-password",
      "-a",
      account,
      "-s",
      CREDENTIAL_SERVICE,
    ]);
    // Exit 44 is "item not found", which makes deletion idempotent.
    if (result.code !== 0 && result.code !== 44) {
      const detail = result.stderr.trim();
      if (!/could not be found/i.test(detail)) {
        throw new CliError(
          `Cannot remove the secret key from the macOS keychain: ${detail || `exit ${result.code}`}`,
          EXIT_CONFIG,
        );
      }
    }
  },
};

// Linux: libsecret via `secret-tool`, which reads the secret from stdin.
const libsecret: CredentialStore = {
  id: "libsecret",
  description: "Freedesktop secret service (secret-tool)",
  systemBacked: true,

  async get(account) {
    const result = await runCommand("secret-tool", [
      "lookup",
      "service",
      CREDENTIAL_SERVICE,
      "account",
      account,
    ]);
    if (result.code === 1 && !result.stderr.trim()) return null;
    if (result.code !== 0) throw new CliError("Cannot read the secret service", EXIT_CONFIG);
    const secret = result.stdout.replace(/\n$/, "");
    return secret.length > 0 ? secret : null;
  },

  async set(account, secret) {
    const result = await runCommand(
      "secret-tool",
      [
        "store",
        "--label",
        `${CREDENTIAL_SERVICE} (${account})`,
        "service",
        CREDENTIAL_SERVICE,
        "account",
        account,
      ],
      secret,
    );
    if (result.code !== 0) {
      throw new CliError(
        `Cannot store the secret key in the secret service: ${result.stderr.trim() || `exit ${result.code}`}`,
        EXIT_CONFIG,
      );
    }
  },

  async delete(account) {
    const result = await runCommand("secret-tool", [
      "clear",
      "service",
      CREDENTIAL_SERVICE,
      "account",
      account,
    ]);
    if (result.code !== 0) throw new CliError("Cannot clear the secret service entry", EXIT_CONFIG);
  },
};

// Windows: DPAPI through PowerShell. ConvertFrom-SecureString encrypts against
// the current user account, so the ciphertext is useless to other users.
function windowsVaultPath(account: string): string {
  return join(windowsVaultDirectory(), `${encodeURIComponent(account)}.dpapi`);
}

function windowsVaultDirectory(): string {
  const base =
    process.env.APPDATA ??
    join(process.env.USERPROFILE ?? ".", "AppData", "Roaming");
  return join(base, "langfuse-cli", "credentials");
}

const windowsDpapi: CredentialStore = {
  id: "windows-dpapi",
  description: "Windows DPAPI (PowerShell, per-user encryption)",
  systemBacked: true,

  async get(account) {
    const path = windowsVaultPath(account);
    const result = await runCommand("powershell", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `if (-not (Test-Path -LiteralPath $env:LF_VAULT)) { exit 44 }; ` +
        `$secure = Get-Content -LiteralPath $env:LF_VAULT | ConvertTo-SecureString; ` +
        `[Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))`,
    ]);
    if (result.code === 44) return null;
    if (result.code !== 0) throw new CliError("Cannot read the Windows credential vault", EXIT_CONFIG);
    const secret = result.stdout.replace(/\r?\n$/, "");
    return secret.length > 0 ? secret : null;
  },

  async set(account, secret) {
    await mkdir(windowsVaultDirectory(), { recursive: true });
    const result = await runCommand(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$plain = [Console]::In.ReadToEnd().TrimEnd("\`r","\`n"); ` +
          `ConvertTo-SecureString -String $plain -AsPlainText -Force | ` +
          `ConvertFrom-SecureString | Set-Content -LiteralPath $env:LF_VAULT -NoNewline`,
      ],
      secret,
    );
    if (result.code !== 0) {
      throw new CliError(
        `Cannot store the secret key with DPAPI: ${result.stderr.trim() || `exit ${result.code}`}`,
        EXIT_CONFIG,
      );
    }
  },

  async delete(account) {
    await rm(windowsVaultPath(account), { force: true });
  },
};

// Last resort: a 0600 file. Chosen only when no system store is reachable, and
// every command that relies on it reports the downgrade.
export function fileStore(path: string): CredentialStore {
  const read = async (): Promise<Record<string, string>> => {
    try {
      const entry = await lstat(path);
      if (!entry.isFile()) throw new CliError(`Credential file must be a regular file: ${path}`, EXIT_CONFIG);
      const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      let parsed: unknown;
      try {
        const opened = await file.stat();
        if (!opened.isFile() || opened.ino !== entry.ino || opened.dev !== entry.dev) {
          throw new CliError(`Credential file was replaced while opening: ${path}`, EXIT_CONFIG);
        }
        if (process.platform !== "win32" && (opened.uid !== process.getuid!() || (opened.mode & 0o077) !== 0)) {
          throw new CliError(`Credential file must be owned by the current user and private (chmod 600): ${path}`, EXIT_CONFIG);
        }
        parsed = JSON.parse(await file.readFile("utf8"));
      } finally { await file.close(); }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.values(parsed).some(value => typeof value !== "string")) {
        throw new Error("Invalid credential file");
      }
      return Object.assign(Object.create(null), parsed);
    } catch (error) {
      if (error instanceof CliError) throw error;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return Object.create(null);
      throw new CliError(`Cannot read credential file ${path}; repair it before changing credentials`, EXIT_CONFIG);
    }
  };
  const write = (entries: Record<string, string>): void => {
    atomicWrite(path, JSON.stringify(entries, null, 2) + "\n");
  };
  return {
    id: "file",
    description: `plaintext file with 0600 permissions (${path})`,
    systemBacked: false,
    async get(account) {
      return (await read())[account] ?? null;
    },
    async set(account, secret) {
      const entries = await read();
      entries[account] = secret;
      await write(entries);
    },
    async delete(account) {
      const entries = await read();
      delete entries[account];
      await write(entries);
    },
  };
}

// The Windows backend passes the vault path through the environment so the
// account name never lands inside a PowerShell command string.
function withWindowsVaultEnv(account: string): CredentialStore {
  const path = windowsVaultPath(account);
  const wrap = async <T>(action: () => Promise<T>): Promise<T> => {
    const previous = process.env.LF_VAULT;
    process.env.LF_VAULT = path;
    try {
      return await action();
    } finally {
      if (previous === undefined) delete process.env.LF_VAULT;
      else process.env.LF_VAULT = previous;
    }
  };
  return {
    id: windowsDpapi.id,
    description: windowsDpapi.description,
    systemBacked: windowsDpapi.systemBacked,
    get: (name) => wrap(() => windowsDpapi.get(name)),
    set: (name, secret) => wrap(() => windowsDpapi.set(name, secret)),
    delete: (name) => wrap(() => windowsDpapi.delete(name)),
  };
}

const windowsStore: CredentialStore = {
  id: windowsDpapi.id,
  description: windowsDpapi.description,
  systemBacked: windowsDpapi.systemBacked,
  get: (account) => withWindowsVaultEnv(account).get(account),
  set: (account, secret) => withWindowsVaultEnv(account).set(account, secret),
  delete: (account) => withWindowsVaultEnv(account).delete(account),
};

export interface CredentialStoreOptions {
  /** Fallback path used when no system credential store is reachable. */
  fallbackPath: string;
  /** Explicit choices never fall back to a different store. */
  kind?: StoreKind;
  keychainScope?: string;
}

export async function resolveCredentialStore(
  options: CredentialStoreOptions,
): Promise<CredentialStore> {
  if (options.kind === "file") return fileStore(options.fallbackPath);
  if (process.platform === "darwin" && existsSync(securityTool)) {
    const store = options.kind === "security" ? {...macosKeychain, id: "security"} : macosKeychain;
    return scopedKeychain(store, options.keychainScope);
  }
  if (options.kind === "security") throw new CliError("The security credential store requires /usr/bin/security on macOS", EXIT_CONFIG);
  if (process.platform === "linux" && (await commandExists("secret-tool"))) {
    return scopedKeychain(libsecret, options.keychainScope);
  }
  if (process.platform === "win32" && (await commandExists("powershell"))) {
    return scopedKeychain(windowsStore, options.keychainScope);
  }
  if (options.kind === "keychain") throw new CliError("No system credential store is available; install the platform credential tool or explicitly choose LANGFUSE_CREDENTIAL_STORE=file.", EXIT_CONFIG);
  return fileStore(options.fallbackPath);
}

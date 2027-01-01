// Profile storage and connection resolution.
//
// A profile records only the host and the public key. The secret key lives in
// the operating-system credential store (see credentials.ts), so this file
// stays reviewable and can be copied between machines without leaking access.
import { mkdir, open, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import { atomicWrite } from "./files";
import { forProfile, parseStoreKind, storeKind, type StoreKind, type CredentialStore } from "./credentials";
import { CliError, EXIT_CONFIG, EXIT_USAGE } from "./errors";

export const DEFAULT_HOST = "https://cloud.langfuse.com";

export interface ProfileConfig {
  /** null means no saved credential; omitted in legacy configuration. */
  credentialStore?: StoreKind | null;
  host: string;
  publicKey: string;
  /** What the environment is for, so people and agents can choose the right profile. */
  description?: string;
  /** API contract for this profile's calls; --api-version and LANGFUSE_API_VERSION override it. */
  apiVersion?: string;
}

export type Language = "en" | "zh";

export function parseLanguage(value: unknown): Language {
  if (value === "en" || value === "zh") return value;
  throw new CliError("Expected language en or zh.", EXIT_USAGE);
}

export interface ConfigData {
  credentialStore?: StoreKind;
  language?: Language;
  currentProfile?: string;
  profiles: Record<string, ProfileConfig>;
}

/** Where the secret key for a resolved connection came from. */
export type CredentialSource = "environment" | "profile" | "flag";

export interface ResolvedConnection {
  host: string;
  publicKey: string;
  secretKey: string;
  profile?: string;
  credentialSource: CredentialSource;
}

/** A connection target before its secret key has been looked up. */
export interface ResolvedTarget {
  host: string;
  publicKey?: string;
  profile?: string;
  /** Set when the target must take its credentials from the environment. */
  environmentOnly?: { missingMessage: string };
}

const PROFILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function configDirectory(): string {
  if (process.platform === "win32") {
    const base =
      process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
    return join(base, "langfuse-cli");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "langfuse-cli");
  }
  const base = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  return join(base, "langfuse-cli");
}

export function defaultConfigPath(): string {
  return join(configDirectory(), "config.json");
}

/** Credentials live beside the config file they belong to. */
export function fallbackCredentialPath(configPath?: string): string {
  return configPath
    ? join(dirname(configPath), basename(configPath) === "config.json" ? "credentials.json" : basename(configPath) + ".credentials.json")
    : join(configDirectory(), "credentials.json");
}

export function normalizeHost(host: string): string {
  const trimmed = host.trim().replace(/\/+$/, "");
  if (!trimmed) throw new CliError("Host must not be empty", EXIT_CONFIG);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CliError(
      "Invalid host URL (include the scheme, for example https://cloud.langfuse.com)",
      EXIT_CONFIG,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CliError(
      "Unsupported host scheme (use http or https)",
      EXIT_CONFIG,
    );
  }
  if (parsed.username || parsed.password) {
    throw new CliError("Host URL must not contain user information; store credentials with auth login", EXIT_CONFIG);
  }
  if (parsed.href.includes("?") || parsed.href.includes("#")) {
    throw new CliError("Host URL must not contain a query or fragment", EXIT_CONFIG);
  }
  return trimmed;
}

export function assertProfileName(name: string): void {
  if (!PROFILE_NAME_PATTERN.test(name)) {
    throw new CliError(
      `Invalid profile name: ${name} (letters, digits, dot, dash and underscore; maximum 64 characters; start with a letter or digit)`,
      EXIT_USAGE,
    );
  }
}

/** A description is one trimmed line of at most 200 characters; empty clears it. */
export function profileDescription(text: string): string {
  const trimmed = text.trim();
  if ([...trimmed].length > 200 || /[\u0000-\u001f\u007f-\u009f]/.test(trimmed)) {
    throw new CliError(
      "A profile description must be one line of at most 200 characters",
      EXIT_USAGE,
    );
  }
  return trimmed;
}

interface CredentialWrite {
  name: string;
  target: CredentialStore;
  value: string;
  previousTarget: string | null;
  cleanup?: { store: CredentialStore; previous: string };
}

export class Config {
  constructor(
    readonly path: string,
    private data: ConfigData,
    private snapshot?: string,
  ) {}

  static empty(path: string): Config {
    return new Config(path, { profiles: Object.create(null) });
  }

  /**
   * Reads the config file. A missing file yields an empty config so first-run
   * commands work; a malformed file is reported so `config path` and the repair
   * flows can still tell the user what to fix.
   */
  static async load(path: string): Promise<Config> {
    let content: string;
    try {
      content = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return Config.empty(path);
      }
      throw new CliError(
        `Cannot read the config file ${path}: ${error instanceof Error ? error.message : String(error)}`,
        EXIT_CONFIG,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new CliError(
        `The config file ${path} is not valid JSON; repair it before connecting`,
        EXIT_CONFIG,
      );
    }
    try {
      return new Config(path, normalizeData(parsed), content);
    } catch (error) {
      if (error instanceof CliError) {
        throw new CliError(`Invalid setting or host in config file ${path}: ${error.message}`, EXIT_CONFIG);
      }
      throw error;
    }
  }

  get profiles(): Record<string, ProfileConfig> {
    return this.data.profiles;
  }

  get credentialStore(): StoreKind | undefined { return this.data.credentialStore; }

  get language(): Language {
    return this.data.language ?? "en";
  }

  set language(value: Language) {
    this.data.language = value;
  }

  get currentProfile(): string | undefined {
    return this.data.currentProfile;
  }

  profile(name: string): ProfileConfig | undefined {
    return this.data.profiles[name];
  }

  names(): string[] {
    return Object.keys(this.data.profiles).sort();
  }

  private async withLock<T>(work: () => Promise<T>): Promise<T> {
    const lock = `${this.path}.lock`;
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    let handle;
    try {
      handle = await open(lock, "wx", 0o600);
    } catch {
      throw new CliError(`Cannot lock configuration ${this.path}; retry after the other writer finishes.`, EXIT_CONFIG);
    }
    try {
      let previous: string | undefined;
      try { previous = await readFile(this.path, "utf8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (this.snapshot !== previous) throw new CliError("Configuration changed concurrently. Run the command again.", EXIT_CONFIG);
      return await work();
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw new CliError(`Cannot save configuration ${this.path}`, EXIT_CONFIG);
    } finally {
      await handle.close();
      await rm(lock, { force: true });
    }
  }

  private writeConfig(): void {
    const next = JSON.stringify(this.data, null, 2) + "\n";
    atomicWrite(this.path, next);
    this.snapshot = next;
  }

  /** Commit the new credentials and their references before removing any old copy. */
  private async commitCredentials(
    writes: CredentialWrite[],
    updateReferences: () => void,
    restoreReferences: () => void,
  ): Promise<void> {
    const previousConfig = this.snapshot;
    const applied: CredentialWrite[] = [];
    const cleaned: CredentialWrite[] = [];
    let switched = false;
    try {
      for (const write of writes) {
        applied.push(write);
        await write.target.set(write.name, write.value);
        if (await write.target.get(write.name) !== write.value) throw new CliError("The destination did not retain the credential", EXIT_CONFIG);
      }
      updateReferences();
      this.writeConfig();
      switched = true;
      for (const write of writes) {
        if (!write.cleanup) continue;
        cleaned.push(write);
        await write.cleanup.store.delete(write.name);
        if (await write.cleanup.store.get(write.name) !== null) throw new CliError("Could not clear the old credential", EXIT_CONFIG);
      }
    } catch (error) {
      let recoveryFailed = false;
      for (const write of cleaned.reverse()) {
        try { await write.cleanup!.store.set(write.name, write.cleanup!.previous); }
        catch { recoveryFailed = true; }
      }
      if (recoveryFailed) throw new CliError("Source cleanup failed; credentials remain available in the destination store", EXIT_CONFIG);
      restoreReferences();
      if (switched) {
        if (previousConfig === undefined) await rm(this.path, {force: true});
        else atomicWrite(this.path, previousConfig);
        this.snapshot = previousConfig;
      }
      for (const write of applied.reverse()) {
        try {
          if (write.previousTarget !== null) await write.target.set(write.name, write.previousTarget);
          else if (await write.target.get(write.name) !== null) await write.target.delete(write.name);
        } catch { recoveryFailed = true; }
      }
      if (recoveryFailed) throw new CliError("The original configuration is active; some destination credentials could not be restored", EXIT_CONFIG);
      throw error;
    }
  }

  async save(credential?: { store: CredentialStore; target?: CredentialStore; name: string; value: string | null }): Promise<void> {
    await this.withLock(async () => {
      if (!credential) { this.writeConfig(); return; }
      const {name, value} = credential;
      const profile = this.profile(name);
      const oldReference = profile?.credentialStore;
      if (oldReference === null && value === null) { this.writeConfig(); return; }
      const source = await forProfile(credential.store, name);
      if (value !== null) {
        const target = credential.target ?? source;
        const write: CredentialWrite = {name, target, value, previousTarget: await target.get(name)};
        if (oldReference !== null && source.systemBacked !== target.systemBacked) {
          const previous = await source.get(name);
          if (previous !== null) write.cleanup = {store: source, previous};
        }
        await this.commitCredentials([write],
          () => { if (profile) profile.credentialStore = storeKind(target); },
          () => { if (profile) profile.credentialStore = oldReference; });
        return;
      }
      const previous = await source.get(name);
      try {
        if (previous !== null) await source.delete(name);
        if (profile) profile.credentialStore = null;
        this.writeConfig();
      } catch (error) {
        if (profile) profile.credentialStore = oldReference;
        if (previous !== null) await source.set(name, previous);
        throw error;
      }
    });
  }

  async changeStore(
    kind: StoreKind,
    migrate: boolean,
    previousDefault: StoreKind,
    openStore: (kind: StoreKind) => Promise<CredentialStore>,
  ): Promise<{moved: number; missing: number}> {
    return this.withLock(async () => {
      const previousKind = this.data.credentialStore;
      const previousRefs = this.names().map(name => ({name, ref: this.profiles[name].credentialStore}));
      const references = new Map<string, StoreKind>();
      const writes: CredentialWrite[] = [];
      let missing = 0;
      for (const {name, ref} of previousRefs) {
        if (ref === null) continue;
        const sourceKind = ref ?? previousDefault;
        references.set(name, sourceKind);
        if (!migrate || sourceKind === kind) continue;
        // keychain and security address the same macOS item. Never retire it as a separate copy.
        if (sourceKind !== "file" && kind !== "file") {
          references.set(name, kind);
          continue;
        }
        const source = await openStore(sourceKind);
        const value = await source.get(name);
        if (value === null) {
          // Keep the source reference, even if the destination has an unrelated entry.
          missing++;
          continue;
        }
        const target = await openStore(kind);
        writes.push({name, target, value, previousTarget: await target.get(name), cleanup: {store: source, previous: value}});
        references.set(name, kind);
      }
      await this.commitCredentials(writes, () => {
        this.data.credentialStore = kind;
        for (const [name, ref] of references) this.profiles[name].credentialStore = ref;
      }, () => {
        this.data.credentialStore = previousKind;
        for (const {name, ref} of previousRefs) this.profiles[name].credentialStore = ref;
      });
      return {moved: writes.length, missing};
    });
  }

  addProfile(
    name: string,
    host: string,
    publicKey: string,
    description?: string,
    apiVersion?: string,
  ): void {
    assertProfileName(name);
    if (this.data.profiles[name]) {
      throw new CliError(`Profile '${name}' already exists`, EXIT_USAGE);
    }
    this.data.profiles[name] = {
      credentialStore: null,
      host: normalizeHost(host),
      publicKey: publicKey.trim(),
      ...(description ? { description } : {}),
      ...(apiVersion ? { apiVersion } : {}),
    };
  }

  /**
   * Updates a profile in place. Pointing a profile at a different instance
   * invalidates its stored secret, so the caller is told to clear it before the
   * new address is saved.
   */
  updateProfile(
    name: string,
    changes: {
      host?: string;
      publicKey?: string;
      description?: string;
      apiVersion?: string;
    },
  ): { hostChanged: boolean } {
    const existing = this.data.profiles[name];
    if (!existing) {
      throw new CliError(`Profile '${name}' does not exist`, EXIT_CONFIG);
    }
    const nextHost =
      changes.host === undefined ? existing.host : normalizeHost(changes.host);
    const hostChanged = nextHost !== existing.host;
    // Omitted changes keep the current value, so re-running setup keeps the
    // description and API version; an empty value clears either.
    const description =
      changes.description === undefined
        ? existing.description
        : changes.description || undefined;
    const apiVersion =
      changes.apiVersion === undefined
        ? existing.apiVersion
        : changes.apiVersion || undefined;
    this.data.profiles[name] = {
      credentialStore: existing.credentialStore,
      host: nextHost,
      publicKey:
        changes.publicKey === undefined
          ? existing.publicKey
          : changes.publicKey.trim(),
      ...(description ? { description } : {}),
      ...(apiVersion ? { apiVersion } : {}),
    };
    return { hostChanged };
  }

  useProfile(name: string): void {
    if (!this.data.profiles[name]) {
      throw new CliError(`Profile '${name}' does not exist`, EXIT_CONFIG);
    }
    this.data.currentProfile = name;
  }

  removeProfile(name: string): void {
    if (!this.data.profiles[name]) {
      throw new CliError(`Profile '${name}' does not exist`, EXIT_CONFIG);
    }
    delete this.data.profiles[name];
    if (this.data.currentProfile === name) {
      delete this.data.currentProfile;
    }
  }

  /**
   * Resolves which instance a command talks to, without touching secrets.
   *
   * Order: explicit --host, then --profile, then LANGFUSE_HOST/BASE_URL, then
   * the default profile. An explicit host or an environment host takes its
   * credentials from the environment, so a stray profile can never silently
   * supply a key for an address the user typed by hand.
   */
  resolveTarget(inputs: {
    explicitHost?: string;
    explicitPublicKey?: string;
    selectedProfile?: string;
    environmentHost?: string;
  }): ResolvedTarget {
    if (inputs.selectedProfile && !this.profile(inputs.selectedProfile)) {
      throw new CliError(`Profile '${inputs.selectedProfile}' does not exist`, EXIT_CONFIG);
    }
    if (inputs.explicitHost) {
      return {
        host: normalizeHost(inputs.explicitHost),
        publicKey: inputs.explicitPublicKey,
        environmentOnly: {
          missingMessage:
            "LANGFUSE_SECRET_KEY is required with --host (set it in the environment or use --secret-key-stdin)",
        },
      };
    }
    if (inputs.selectedProfile) {
      return this.profileTarget(inputs.selectedProfile, inputs.explicitPublicKey);
    }
    if (inputs.environmentHost) {
      return {
        host: normalizeHost(inputs.environmentHost),
        publicKey: inputs.explicitPublicKey,
        environmentOnly: {
          missingMessage:
            "LANGFUSE_SECRET_KEY is required with LANGFUSE_HOST",
        },
      };
    }
    if (!this.data.currentProfile) {
      throw new CliError(
        "No connection configured: run `langfuse-cli init`, or set LANGFUSE_HOST with LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY",
        EXIT_CONFIG,
      );
    }
    return this.profileTarget(this.data.currentProfile, inputs.explicitPublicKey);
  }

  private profileTarget(
    name: string,
    explicitPublicKey?: string,
  ): ResolvedTarget {
    const profile = this.data.profiles[name];
    if (!profile) {
      throw new CliError(`Profile '${name}' does not exist`, EXIT_CONFIG);
    }
    return {
      host: profile.host,
      publicKey: explicitPublicKey ?? profile.publicKey,
      profile: name,
    };
  }
}

/**
 * Attaches a secret key to a resolved target.
 *
 * The environment always wins over a stored profile secret so CI can override a
 * workstation profile without rewriting it.
 */
export async function resolveCredentials(
  target: ResolvedTarget,
  environment: { publicKey?: string; secretKey?: string },
  store: CredentialStore,
): Promise<ResolvedConnection> {
  const publicKey = target.publicKey ?? environment.publicKey;
  if (!publicKey) {
    throw new CliError(
      target.profile
        ? `Profile '${target.profile}' has no public key; run \`langfuse-cli auth login --profile ${target.profile}\``
        : "LANGFUSE_PUBLIC_KEY is required (or pass --public-key)",
      EXIT_CONFIG,
    );
  }
  if (target.environmentOnly) {
    const secretKey = environment.secretKey;
    if (!secretKey) {
      throw new CliError(target.environmentOnly.missingMessage, EXIT_CONFIG);
    }
    return {
      host: target.host,
      publicKey,
      secretKey,
      credentialSource: "environment",
    };
  }
  const profile = target.profile;
  if (!profile) {
    throw new CliError(
      "No connection configured: run `langfuse-cli init`",
      EXIT_CONFIG,
    );
  }
  if (environment.secretKey) {
    return {
      host: target.host,
      publicKey,
      secretKey: environment.secretKey,
      profile,
      credentialSource: "environment",
    };
  }
  const stored = await store.get(profile);
  if (!stored) {
    throw new CliError(
      `Profile '${profile}' has no stored secret key; run \`langfuse-cli auth login --profile ${profile}\``,
      EXIT_CONFIG,
    );
  }
  return {
    host: target.host,
    publicKey,
    secretKey: stored,
    profile,
    credentialSource: "profile",
  };
}

function normalizeData(parsed: unknown): ConfigData {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CliError("Expected a configuration object", EXIT_CONFIG);
  }
  const source = parsed as Record<string, unknown>;
  if (source.profiles !== undefined && (!source.profiles || typeof source.profiles !== "object" || Array.isArray(source.profiles))) throw new CliError("Expected a profiles object", EXIT_CONFIG);
  const rawProfiles =
    source.profiles && typeof source.profiles === "object" && !Array.isArray(source.profiles)
      ? (source.profiles as Record<string, unknown>)
      : {};
  const profiles: Record<string, ProfileConfig> = Object.create(null);
  for (const [name, value] of Object.entries(rawProfiles)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new CliError("Invalid saved profile", EXIT_CONFIG);
    const entry = value as Record<string, unknown>;
    const host = typeof entry.host === "string" ? entry.host : undefined;
    if (!host) continue;
    profiles[name] = {
      ...(entry.credentialStore === undefined ? {} : {credentialStore: entry.credentialStore === null ? null : parseStoreKind(entry.credentialStore)}),
      host: normalizeHost(host),
      publicKey: typeof entry.publicKey === "string" ? entry.publicKey : "",
      ...(typeof entry.description === "string" && entry.description
        ? { description: entry.description }
        : {}),
      ...(typeof entry.apiVersion === "string" && entry.apiVersion
        ? { apiVersion: entry.apiVersion }
        : {}),
    };
  }
  const currentProfile =
    typeof source.currentProfile === "string" && profiles[source.currentProfile]
      ? source.currentProfile
      : undefined;
  return { currentProfile, profiles, ...(source.credentialStore === undefined ? {} : {credentialStore: parseStoreKind(source.credentialStore)}), language: parseLanguage(source.language ?? "en") };
}

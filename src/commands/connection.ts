// Connection management: auth, profile, config and doctor.
//
// Every command here treats the secret key as write-only: it enters through
// stdin or a masked prompt, goes straight to the credential store, and is never
// echoed, logged or included in any output. `config show` and `profile show`
// report whether a secret exists, never what it is.
import packageJson from "../../package.json";
import { maintenanceChecks } from "../maintenance";

import {
  Config,
  normalizeHost,
  profileDescription,
  parseLanguage,
  resolveCredentials,
  type ResolvedConnection,
} from "../config";
import {
  autoContractVersion,
  loadContractCatalog,
  resolveContractVersion,
} from "../contracts/loader";
import { forProfile, parseStoreKind, storeKind, type StoreKind, type CredentialStore } from "../credentials";
import { CliError, EXIT_CONFIG, EXIT_USAGE } from "../errors";
import {
  CHECK_API,
  CHECK_AUTHENTICATION,
  CHECK_CONFIGURATION,
  CHECK_CONTRACT,
  CHECK_CREDENTIALS,
  DoctorReport,
} from "../doctor";
import {
  renderSuccess,
  writeOutput,
  writeWarnings,
  type Meta,
  type OutputMode,
} from "../output";
import { renderKeyValues, renderTable, writeContext } from "../table";
import {
  assertInteractive,
  promptSecret, isInteractive, promptYesNo,
  readSecretFromStdin,
} from "../prompt";
import { checkAuth, checkHealth } from "../verify";

export interface CommandContext {
  config: Config;
  configurationError?: string;
  store: CredentialStore;
  openStore: (kind: StoreKind) => Promise<CredentialStore>;
  outputMode: OutputMode;
  outFile?: string;
  timeoutMs: number;
  environment: { host?: string; publicKey?: string; secretKey?: string };
  profileFlag?: string;
  hostFlag?: string;
  publicKeyFlag?: string;
  apiVersionFlag?: string;
  /**
   * The API contract selector in effect: --api-version, then
   * LANGFUSE_API_VERSION, then the selected profile's saved version.
   */
  apiVersion?: string;
  /** Raw flag map for command-specific options. */
  flags: Record<string, string>;
  booleans: Set<string>;
}

/**
 * Writes a command result.
 *
 * `table` supplies the human-readable layout; without one the payload is
 * pretty-printed. The trailing `Profile:` line and any warnings go to stderr,
 * so stdout stays usable even when a table is piped somewhere.
 */
function emit(
  context: CommandContext,
  command: string,
  data: unknown,
  meta: Meta = {},
  table?: () => string,
): void {
  if (context.outputMode === "table" && table) {
    const rendered = table();
    if (rendered) writeOutput(context.outFile, `${rendered}\n`);
    writeContext(meta.profile);
  } else {
    writeOutput(context.outFile, renderSuccess(context.outputMode, command, data, meta));
  }
  // JSON output keeps warnings inside meta; the human-readable form would drop
  // them entirely, so they go to stderr instead of being lost.
  if (context.outputMode !== "json" && meta.warnings?.length) {
    writeWarnings(meta.warnings);
  }
}

function yesNo(value: boolean): string {
  return value ? "yes" : "no";
}

/** Resolves the profile a connection command acts on. */
function targetProfile(context: CommandContext, positional?: string): string {
  const name = positional ?? context.profileFlag ?? context.config.currentProfile;
  if (!name) {
    throw new CliError(
      "No profile selected: pass a profile name, use --profile, or run `langfuse-cli init`",
      EXIT_CONFIG,
    );
  }
  return name;
}

async function resolveConnection(
  context: CommandContext,
): Promise<ResolvedConnection> {
  const target = context.config.resolveTarget({
    explicitHost: context.hostFlag,
    explicitPublicKey: context.publicKeyFlag,
    selectedProfile: context.profileFlag,
    environmentHost: context.environment.host,
  });
  return resolveCredentials(target, context.environment, context.store);
}

// ---------------------------------------------------------------- auth

/**
 * Stores a secret key for a profile.
 *
 * There is deliberately no `--secret-key` flag: a secret passed as an argument
 * lands in shell history and in every process listing on the machine.
 */
export async function saveProfileSecret(context: CommandContext, name: string, secret: string): Promise<CredentialStore> {
  const target = await context.openStore(storeKind(context.store));
  await context.config.save({store: context.store, target, name, value: secret});
  return target;
}

export async function authLogin(context: CommandContext): Promise<void> {
  const name = targetProfile(context);
  const profile = context.config.profile(name);
  if (!profile) {
    throw new CliError(
      `Profile '${name}' does not exist; create it with \`langfuse-cli profile add ${name} --host <url> --public-key <pk>\``,
      EXIT_CONFIG,
    );
  }
  const publicKey =
    context.publicKeyFlag ?? context.flags["public-key"] ?? profile.publicKey;
  if (!publicKey) {
    throw new CliError(
      `Profile '${name}' has no public key; pass --public-key`,
      EXIT_CONFIG,
    );
  }

  const secretKey = context.booleans.has("secret-key-stdin")
    ? await readSecretFromStdin()
    : (assertInteractive([
        `printf '%s' "$LANGFUSE_SECRET_KEY" | langfuse-cli auth login --profile ${name} --secret-key-stdin`,
      ]),
      await promptSecret(`Secret key for profile '${name}'`));
  if (!secretKey) {
    throw new CliError("No secret key provided", EXIT_USAGE);
  }

  const warnings: string[] = [];
  const skipVerify = context.booleans.has("no-verify");
  if (skipVerify) {
    warnings.push(
      "credentials were stored without verification (--no-verify)",
    );
  } else {
    const auth = await checkAuth(
      profile.host,
      publicKey,
      secretKey,
      context.timeoutMs,
    );
    if (!auth.ok) {
      throw new CliError(`Not stored: ${auth.message}`, EXIT_CONFIG);
    }
  }

  if (publicKey !== profile.publicKey) {
    context.config.updateProfile(name, { publicKey });
  }
  const backend = await saveProfileSecret(context, name, secretKey);
  if (!backend.systemBacked) {
    warnings.push(
      `the secret key was saved to ${backend.description}`,
    );
  }
  emit(
    context,
    "auth.login",
    { profile: name, host: profile.host, store: backend.id, verified: !skipVerify },
    { profile: name, host: profile.host, warnings },
    () =>
      renderKeyValues([
        ["profile", name],
        ["host", profile.host],
        ["secret key", `stored (${backend.id})`],
        ["verified", yesNo(!skipVerify)],
      ]),
  );
}

export function authStatus(context: CommandContext): void {
  const target = context.config.resolveTarget({
    explicitHost: context.hostFlag, explicitPublicKey: context.publicKeyFlag,
    selectedProfile: context.profileFlag, environmentHost: context.environment.host,
  });
  const source = context.environment.secretKey ? "environment" : target.profile && !target.environmentOnly ? "profile" : "none";
  emit(context, "auth.status", {profile: target.profile ?? null, credentialSource: source, verified: false}, {},
    () => renderKeyValues([["host", target.host], ["credential source", source], ["verified", "no"]]));
}

export async function authCheck(context: CommandContext): Promise<void> {
  const connection = await resolveConnection(context);
  const auth = await checkAuth(
    connection.host,
    connection.publicKey,
    connection.secretKey,
    context.timeoutMs,
  );
  if (!auth.ok) throw new CliError(auth.message, EXIT_CONFIG);
  emit(
    context,
    "auth.check",
    {
      host: connection.host,
      profile: connection.profile,
      credentialSource: connection.credentialSource,
      projects: auth.projects ?? [],
    },
    { status: auth.status, profile: connection.profile, host: connection.host },
    () =>
      renderKeyValues([
        ["host", connection.host],
        ["credentials", connection.credentialSource],
        ["projects", (auth.projects ?? []).join(", ") || "(none visible)"],
      ]),
  );
}

export async function authLogout(context: CommandContext): Promise<void> {
  const name = targetProfile(context);
  if (!context.config.profile(name)) throw new CliError(`Profile '${name}' does not exist`, EXIT_CONFIG);
  await context.config.save({store: context.store, name, value: null});
  emit(
    context,
    "auth.logout",
    { profile: name },
    { profile: name },
    () => `Removed the stored secret key for '${name}'.`,
  );
}

// ------------------------------------------------------------- profile

export async function profileAdd(
  context: CommandContext,
  name: string,
): Promise<void> {
  const host = context.flags.host ?? context.hostFlag;
  const publicKey = context.flags["public-key"] ?? context.publicKeyFlag;
  if (!host) {
    throw new CliError("profile add requires --host <url>", EXIT_USAGE);
  }
  if (!publicKey) {
    throw new CliError("profile add requires --public-key <pk>", EXIT_USAGE);
  }
  const description =
    context.flags.description === undefined
      ? undefined
      : profileDescription(context.flags.description) || undefined;
  const apiVersion = await profileApiVersion(context, host);
  context.config.addProfile(name, host, publicKey, description, apiVersion);
  await context.config.save();
  emit(
    context,
    "profile.add",
    {
      name,
      profile: name,
      ...(description ? { description } : {}),
      host: normalizeHost(host),
      ...(apiVersion ? { apiVersion } : {}),
      publicKey,
    },
    { profile: name },
    () =>
      renderKeyValues([
        ["profile", name],
        ...optionalRow("description", description),
        ["host", normalizeHost(host)],
        ...optionalRow("api version", apiVersion),
        ["public key", publicKey],
        ["secret key", "missing — run `langfuse-cli auth login`"],
      ]),
  );
}

/** A row present only when the profile sets the value. */
function optionalRow(label: string, value?: string): Array<[string, string]> {
  return value ? [[label, value]] : [];
}

/**
 * The --api-version to save with a profile, checked the way an API call will
 * resolve it, so a typo fails now rather than on the next call. "auto" is
 * detected from the server on every call, so nothing is probed here.
 */
async function profileApiVersion(
  context: CommandContext,
  host: string,
): Promise<string | undefined> {
  const requested = context.apiVersionFlag;
  if (requested && requested !== "auto") {
    await resolveContractVersion({ requested, host, timeoutMs: context.timeoutMs });
  }
  return requested;
}

/**
 * Changing the address invalidates the stored secret for that profile, so the
 * secret is cleared first. If it cannot be cleared the URL is left untouched,
 * which keeps a stale credential from silently pointing at a new instance.
 */
export async function profileUpdate(
  context: CommandContext,
  name: string,
): Promise<void> {
  // --host, --public-key and --api-version are global options, so they are
  // consumed before subcommand parsing; here they name the new values rather
  // than select a connection.
  const host = context.flags.host ?? context.hostFlag;
  const publicKey = context.flags["public-key"] ?? context.publicKeyFlag;
  // An empty description clears it.
  const description =
    context.flags.description === undefined
      ? undefined
      : profileDescription(context.flags.description);
  if (
    host === undefined &&
    publicKey === undefined &&
    description === undefined &&
    context.apiVersionFlag === undefined
  ) {
    throw new CliError(
      "profile update requires --host, --public-key, --description and/or --api-version",
      EXIT_USAGE,
    );
  }
  const existing = context.config.profile(name);
  if (!existing) {
    throw new CliError(`Profile '${name}' does not exist`, EXIT_CONFIG);
  }
  // An empty --api-version clears the saved one.
  const apiVersion = await profileApiVersion(context, host ?? existing.host);
  const hostChanges =
    host !== undefined && normalizeHost(host) !== existing.host;
  context.config.updateProfile(name, { host, publicKey, description, apiVersion });
  await context.config.save(hostChanges ? {store: context.store, name, value: null} : undefined);
  const updated = context.config.profile(name);
  emit(
    context,
    "profile.update",
    {
      name,
      profile: name,
      ...(updated?.description ? { description: updated.description } : {}),
      host: updated?.host,
      ...(updated?.apiVersion ? { apiVersion: updated.apiVersion } : {}),
      publicKey: updated?.publicKey,
      secretCleared: hostChanges,
    },
    {
      profile: name,
      warnings: hostChanges
        ? [`the secret key for '${name}' was cleared; run \`langfuse-cli auth login --profile ${name}\``]
        : [],
    },
  );
}

export async function profileList(context: CommandContext): Promise<void> {
  const profiles = context.config.names().map((name) => ({
    name, ...context.config.profiles[name], current: name === context.config.currentProfile,
  }));
  if (context.outputMode === "table" && profiles.length === 0) {
    writeOutput(context.outFile, "No profiles configured. Run `langfuse-cli init`.\n");
    return;
  }
  // Optional columns appear only once some profile sets them.
  const described = profiles.some((profile) => profile.description);
  const versioned = profiles.some((profile) => profile.apiVersion);
  emit(
    context,
    "profile.list",
    { current: context.config.currentProfile ?? null, profiles },
    { profile: context.config.currentProfile },
    () =>
      renderTable(
        [
          "current",
          "name",
          ...(described ? ["description"] : []),
          "host",
          ...(versioned ? ["api version"] : []),
          "public key",
        ],
        profiles.map((profile) => [
          profile.current ? "*" : "",
          profile.name,
          ...(described ? [profile.description ?? ""] : []),
          profile.host,
          ...(versioned ? [profile.apiVersion ?? ""] : []),
          profile.publicKey,
        ]),
      ),
  );
}

export async function profileShow(
  context: CommandContext,
  positional?: string,
): Promise<void> {
  const name = targetProfile(context, positional);
  const profile = context.config.profile(name);
  if (!profile) {
    throw new CliError(`Profile '${name}' does not exist`, EXIT_CONFIG);
  }
  const backend = await forProfile(context.store, name);
  const hasSecret = profile.credentialStore !== null && Boolean(await backend.get(name));
  const current = name === context.config.currentProfile;
  emit(
    context,
    "profile.show",
    {
      name,
      profile: name,
      ...(profile.description ? { description: profile.description } : {}),
      host: profile.host,
      ...(profile.apiVersion ? { apiVersion: profile.apiVersion } : {}),
      publicKey: profile.publicKey,
      hasSecret,
      store: backend.id,
      current,
    },
    { host: profile.host },
    () =>
      renderKeyValues([
        ["name", name],
        ...optionalRow("description", profile.description),
        ["host", profile.host],
        ...optionalRow("api version", profile.apiVersion),
        ["public key", profile.publicKey],
        ["secret key", hasSecret ? `stored (${backend.id})` : "missing"],
        ["current", yesNo(current)],
      ]),
  );
}

export async function profileUse(
  context: CommandContext,
  name: string,
  command = "profile.use",
): Promise<void> {
  context.config.useProfile(name);
  await context.config.save();
  emit(
    context,
    command,
    { current: name, profile: name },
    { profile: name },
    () => `Default profile is now '${name}'.`,
  );
}

export async function profileRemove(
  context: CommandContext,
  name: string,
): Promise<void> {
  const profile = context.config.profile(name);
  if (!profile) throw new CliError(`Profile '${name}' does not exist`, EXIT_CONFIG);
  const backend = await forProfile(context.store, name);
  context.config.removeProfile(name);
  await context.config.save(profile.credentialStore === null ? undefined : {store: backend, name, value: null});
  emit(
    context,
    "profile.remove",
    { name, removed: true, profile: name, currentProfile: context.config.currentProfile ?? null },
    {},
    () =>
      `Removed profile '${name}' and its stored secret key.` +
      (context.config.currentProfile
        ? ` Default profile is now '${context.config.currentProfile}'.`
        : " No default profile is selected."),
  );
}

// -------------------------------------------------------------- config

export function configPath(context: CommandContext): void {
  emit(
    context,
    "config.path",
    { path: context.config.path },
    {},
    () => context.config.path,
  );
}

/** Never includes credentials: only whether one is present. */
export async function setLanguage(context: CommandContext, value: string): Promise<void> {
  const language = parseLanguage(value);
  context.config.language = language;
  await context.config.save();
  emit(context, "config.set", {key: "language", value: language}, {}, () => `Completion language: ${language}`);
}

export async function setCredentialStore(context: CommandContext, value: string, migrate: boolean): Promise<void> {
  const kind = parseStoreKind(value);
  if (kind === "file" && context.config.credentialStore !== "file") {
    if (!isInteractive()) throw new CliError("Selecting a plaintext credential file requires confirmation in an interactive terminal", EXIT_CONFIG);
    if (!await promptYesNo("Keep credentials in a private plaintext file?", false)) throw new CliError("Credential store change cancelled", EXIT_USAGE);
  }
  const migration = await context.config.changeStore(kind, migrate, storeKind(context.store), context.openStore);
  emit(context, "config.set", {key: "credential-store", value: kind, credentialStore: kind, migrated: migration.moved, ...(migrate ? {migration} : {})}, {},
    () => renderKeyValues([["credential store", kind], ["migrated", String(migration.moved)]]));
}

export async function configShow(context: CommandContext): Promise<void> {
  const profiles = context.config.names().map((name) => ({
    name, ...context.config.profiles[name], current: name === context.config.currentProfile,
  }));
  emit(
    context,
    "config.show",
    {
      language: context.config.language,
      path: context.config.path,
      current: context.config.currentProfile ?? null,
      currentProfile: context.config.currentProfile ?? null,
      credentialStore: context.config.credentialStore ?? storeKind(context.store),
      credentialStoreDetails: { id: context.store.id, systemBacked: context.store.systemBacked },
      profiles,
    },
    {},
    () => {
      const header = renderKeyValues([
        ["language", context.config.language],
        ["path", context.config.path],
        ["current profile", context.config.currentProfile ?? "(none)"],
        [
          "credential store",
          `${context.store.id}${context.store.systemBacked ? "" : " (not system-backed)"}`,
        ],
      ]);
      if (profiles.length === 0) return `${header}\nProfiles: (none)`;
      const table = renderTable(
        ["current", "name", "host", "public key"],
        profiles.map((profile) => [
          profile.name === context.config.currentProfile ? "*" : "",
          profile.name,
          profile.host,
          profile.publicKey,
        ]),
      );
      return `${header}\nProfiles:\n${table}`;
    },
  );
}

// -------------------------------------------------------------- doctor

/**
 * Runs the ordered diagnosis and always writes the report before exiting with
 * the code that matches the first failure.
 */
export async function doctor(context: CommandContext): Promise<void> {
  const report = new DoctorReport(packageJson.version);

  let connection: ResolvedConnection | undefined;
  let host: string | undefined;
  try {
    if (context.configurationError) throw new CliError(context.configurationError, EXIT_CONFIG);
    const target = context.config.resolveTarget({
      explicitHost: context.hostFlag,
      explicitPublicKey: context.publicKeyFlag,
      selectedProfile: context.profileFlag,
      environmentHost: context.environment.host,
    });
    host = target.host;
    report.pass(
      CHECK_CONFIGURATION,
      target.profile
        ? `profile '${target.profile}' -> ${target.host}`
        : `${target.host} (no profile)`,
    );
    try {
      connection = await resolveCredentials(
        target,
        context.environment,
        context.store,
      );
      const source = connection.profile && connection.credentialSource === "profile"
        ? (await forProfile(context.store, connection.profile)).id : connection.credentialSource;
      report.pass(
        CHECK_CREDENTIALS,
        `public key present, secret key from ${connection.credentialSource} (${source})`,
      );
    } catch (error) {
      report.fail(
        CHECK_CREDENTIALS,
        error instanceof Error ? error.message : String(error),
      );
    }
  } catch (error) {
    report.fail(
      CHECK_CONFIGURATION,
      error instanceof Error ? error.message : String(error),
    );
  }

  if (host) {
    const health = await checkHealth(host, context.timeoutMs);
    if (health.ok) report.pass(CHECK_API, health.message);
    else report.fail(CHECK_API, health.message);

    if (health.ok && connection) {
      const auth = await checkAuth(
        connection.host,
        connection.publicKey,
        connection.secretKey,
        context.timeoutMs,
      );
      if (auth.ok) report.pass(CHECK_AUTHENTICATION, auth.message);
      else report.fail(CHECK_AUTHENTICATION, auth.message);
    }

    // The health probe already returned the server version, so this costs no
    // request.
    if (health.ok && health.version) {
      try {
        report.pass(
          CHECK_CONTRACT,
          await contractFit(context, host, health.version, connection?.profile),
        );
      } catch (error) {
        report.skip(
          CHECK_CONTRACT,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  for (const check of await maintenanceChecks(context.booleans.has("no-update-check"), context.timeoutMs)) report.append(check);
  const payload = report.toJSON();
  if (context.outputMode === "table") {
    writeOutput(report.healthy ? context.outFile : undefined, `${report.render()}\n`);
    writeContext(connection?.profile);
  } else {
    writeOutput(report.healthy ? context.outFile : undefined,
      renderSuccess(context.outputMode, "doctor", payload, {
        profile: connection?.profile,
        host: connection?.host,
      }),
    );
  }
  if (!report.healthy) process.exitCode = report.exitCode;
}

/**
 * Whether the API contract in use is the one `--api-version auto` picks for
 * the server, and how to switch to it when it is not.
 */
async function contractFit(
  context: CommandContext,
  host: string,
  reportedVersion: string,
  profile?: string,
): Promise<string> {
  const catalog = await loadContractCatalog();
  const server = reportedVersion.replace(/^v/, "");
  const fit = autoContractVersion(catalog, server);
  if (!fit) return `no bundled API contract fits Langfuse ${server}`;
  // Resolving auto would probe the server again for the version already in hand.
  const inUse =
    context.apiVersion === "auto"
      ? fit
      : (
          await resolveContractVersion({
            requested: context.apiVersion,
            host,
            timeoutMs: context.timeoutMs,
            catalog,
          })
        ).version;
  if (inUse === fit) return `API contract ${inUse} fits Langfuse ${server}`;
  // --api-version and LANGFUSE_API_VERSION outrank a profile's saved version,
  // so saving auto with the profile helps only when neither chose this contract.
  const fix =
    profile && context.apiVersion === context.config.profile(profile)?.apiVersion
      ? `run \`langfuse-cli profile update ${profile} --api-version auto\``
      : "pass --api-version auto or set LANGFUSE_API_VERSION=auto";
  return `API contract ${inUse} does not fit Langfuse ${server} (auto picks ${fit}): ${fix}`;
}

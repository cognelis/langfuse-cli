import { resolve } from "node:path";
import { setTimeWindow, timeWindow } from "./time-window";
import { checkOutputPath } from "./output-path";
import { readFile } from "node:fs/promises";
import { text as streamText } from "node:stream/consumers";

import packageJson from "../package.json";

import { createApiClient, prepareRequest, renderCurl } from "./client";
import {
  Config,
  DEFAULT_HOST,
  defaultConfigPath,
  fallbackCredentialPath,
  resolveCredentials,
} from "./config";
import { resolveCredentialStore, parseStoreKind, type StoreKind, type CredentialStore } from "./credentials";
import {
  CliError,
  EXIT_CONFIG,
  EXIT_HTTP,
  EXIT_LOCAL,
  EXIT_NETWORK,
  EXIT_USAGE,
} from "./errors";
import {
  GLOBAL_BOOLEAN_FLAG_NAMES,
  GLOBAL_VALUE_FLAG_NAMES,
  REMOVED_FLAGS,
} from "./flags";
import { errorEnvelope, writeOutput, renderSuccess, type Meta, type OutputMode } from "./output";
import { renderTable } from "./table";
import {
  loadApiContract,
  loadContractCatalog,
  resolveContractVersion,
} from "./contracts/loader";
import type {
  ApiBodyField,
  ApiCallInput,
  ApiContract,
  ApiContractCatalog,
  ApiOperation,
  ApiParameter,
  ApiResult,
  JsonValue,
  ValueKind,
} from "./contracts/types";
import type { CommandContext } from "./commands/connection";
import {
  authStatus,
  authCheck,
  authLogin,
  authLogout,
  configPath,
  configShow,
  setLanguage, setCredentialStore,
  doctor,
  profileAdd,
  profileList,
  profileRemove,
  profileShow,
  profileUpdate,
  profileUse,
} from "./commands/connection";
import { init } from "./commands/init";
import { skillTargets } from "./skill-targets";
import { bundledMarkdown, inspectSkills, installSkills, parseSkillTarget } from "./commands/skills";
import {
  complete,
  parseCompletionShell,
  renderCompletionScript,
  renderCompletions,
  flagValue,
} from "./commands/completion";

const DEFAULT_TIMEOUT_MS = 30_000;
const VALUE_FLAGS = new Set(GLOBAL_VALUE_FLAG_NAMES.map((name) => `--${name}`));
const BOOLEAN_FLAGS = new Set(
  GLOBAL_BOOLEAN_FLAG_NAMES.map((name) => `--${name}`),
);

interface ParsedGlobals {
  values: Record<string, string>;
  booleans: Set<string>;
  args: string[];
}

interface RuntimeConfig {
  host: string;
  profile?: string;
  publicKey?: string;
  apiVersion?: string;
  timeoutMs: number;
  outputMode: OutputMode;
  /** The format a flag asked for; undefined when `auto` chose `outputMode`. */
  outputFlag?: OutputMode;
  curl: boolean;
  dryRun?: boolean;
  showSecrets: boolean;
  outFile?: string;
  configFile: Config;
  configurationError?: string;
  store: CredentialStore;
  openStore: (kind: StoreKind) => Promise<CredentialStore>;
  environment: { host?: string; publicKey?: string; secretKey?: string };
  hostFlag?: string;
  publicKeyFlag?: string;
  profileFlag?: string;
  apiVersionFlag?: string;
}

function flagKey(flag: string): string {
  return flag.replace(/^--/, "");
}

function extractGlobals(args: string[]): ParsedGlobals {
  const values: Record<string, string> = {};
  const booleans = new Set<string>();
  const remaining: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const token = args[index];
    const equals = token.indexOf("=");
    const name = equals === -1 ? token : token.slice(0, equals);
    // A removed option must not fall through and be reinterpreted as an
    // operation argument; say what replaced it instead.
    const removed = REMOVED_FLAGS.get(flagKey(name));
    if (removed && name.startsWith("--")) {
      throw new CliError(removed, EXIT_USAGE);
    }
    if (VALUE_FLAGS.has(name)) {
      const value = equals === -1 ? args[index + 1] : token.slice(equals + 1);
      if (value === undefined || (equals === -1 && value.startsWith("--"))) {
        throw new CliError(`${name} requires a value`);
      }
      if (Object.hasOwn(values, flagKey(name))) throw new CliError(`${name} was specified more than once`);
      if (!value.trim() && !(name === "--api-version" && args.includes("update"))) throw new CliError(`${name} requires a non-empty value`);
      values[flagKey(name)] = value;
      if (equals === -1) index++;
      continue;
    }
    if (BOOLEAN_FLAGS.has(name)) {
      if (equals !== -1) throw new CliError(`${name} takes no value`);
      if (booleans.has(flagKey(name))) throw new CliError(`${name} was specified more than once`);
      booleans.add(flagKey(name));
      continue;
    }
    remaining.push(token);
  }
  return { values, booleans, args: remaining };
}

function parseEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const separator = trimmed.indexOf("=");
    if (separator === -1) continue;
    const key = trimmed.slice(0, separator).trim();
    let value = trimmed.slice(separator + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

/**
 * The output format --output, --json or --raw asks for, or undefined for
 * `auto`.
 *
 * `auto` — the default — prints a table on a terminal and the JSON envelope
 * everywhere else, so a human reads columns while a pipeline receives parseable
 * output without having to pass a flag.
 */
function requestedOutputMode(globals: ParsedGlobals): OutputMode | undefined {
  const requested = globals.values.output;
  if (requested && !["auto", "json", "raw", "table", "text"].includes(requested)) {
    throw new CliError(`Unknown --output value: ${requested} (expected auto, table, text, json or raw)`);
  }
  if (globals.booleans.has("raw") || requested === "raw") return "raw";
  if (globals.booleans.has("json") || requested === "json") return "json";
  if (requested === "table" || requested === "text") return "table";
  return undefined;
}

function timeoutFromFlags(globals: ParsedGlobals): number {
  if (globals.values.timeout && globals.values["timeout-seconds"]) throw new CliError("Choose --timeout or --timeout-seconds");
  const timeoutMs = globals.values["timeout-seconds"] === undefined
    ? Number(globals.values.timeout ?? DEFAULT_TIMEOUT_MS)
    : Number(globals.values["timeout-seconds"]) * 1000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) {
    throw new CliError("--timeout must be a positive number of milliseconds");
  }
  return timeoutMs;
}

async function runtimeConfig(globals: ParsedGlobals): Promise<RuntimeConfig> {
  let fileEnv: Record<string, string> = {};
  if (globals.values.env) {
    try {
      fileEnv = parseEnv(await readFile(globals.values.env, "utf8"));
    } catch (error) {
      throw new CliError(
        `Cannot read --env file ${globals.values.env}: ${error instanceof Error ? error.message : String(error)}`,
        EXIT_CONFIG,
      );
    }
  }
  const env = { ...process.env, ...fileEnv };
  const timeoutMs = timeoutFromFlags(globals);
  const outputFlag = requestedOutputMode(globals);
  const outputMode = outputFlag ?? (process.stdout.isTTY && !globals.values["out-file"] ? "table" : "json");
  const configFilePath = globals.values["config-file"] ?? defaultConfigPath();
  const isDoctor = globals.args[0] === "doctor";
  const isConfigPath = globals.args[0] === "config" && globals.args[1] === "path";
  const isLocalMaintenance = isConfigPath || ["skills", "completion"].includes(globals.args[0])
    || (globals.args[0] === "api" && globals.args[1] === "search");
  let configFile = Config.empty(configFilePath);
  let configurationError: string | undefined;
  if (!isLocalMaintenance) {
    try {
      configFile = await Config.load(configFilePath);
    } catch (error) {
      if (!isDoctor && !globals.booleans.has("dry-run")) throw error;
      configurationError = `Configuration file ${configFilePath} is unreadable or invalid; repair it before connecting`;
    }
  }
  // The file fallback lives beside the config it belongs to, so pointing
  // --config-file at a scratch directory isolates credentials as well.
  // LANGFUSE_CREDENTIAL_STORE=file forces that backend, for tests and for hosts
  // with no reachable keyring.
  const options = {
    fallbackPath: fallbackCredentialPath(configFilePath),
    keychainScope: resolve(configFilePath) === resolve(defaultConfigPath()) ? undefined : resolve(configFilePath),
  };
  const backends = new Map<StoreKind, Promise<CredentialStore>>();
  const openStore = (kind: StoreKind): Promise<CredentialStore> => {
    let result = backends.get(kind);
    if (!result) {
      result = resolveCredentialStore({...options, forceFile: kind === "file", requireSystem: kind === "keychain"});
      backends.set(kind, result);
    }
    return result;
  };
  const offline = isLocalMaintenance || configurationError !== undefined || globals.booleans.has("dry-run")
    || (globals.args[0] === "auth" && globals.args[1] === "status");
  const forced = env.LANGFUSE_CREDENTIAL_STORE;
  const selected = forced ? (forced === "system" ? "keychain" : parseStoreKind(forced)) : configFile.credentialStore;
  const base: CredentialStore = offline || selected === "file" ? await openStore("file")
    : selected === "keychain" ? {
      id: "keychain", description: "system keychain", systemBacked: true,
      get: async name => (await openStore("keychain")).get(name),
      set: async (name, value) => (await openStore("keychain")).set(name, value),
      delete: async name => (await openStore("keychain")).delete(name),
    } : await resolveCredentialStore(options);
  const forProfile = async (name: string) => {
    const reference = configFile.profile(name)?.credentialStore;
    return reference ? openStore(reference) : base;
  };
  const store: CredentialStore = {
    ...base, forProfile,
    get: async name => configFile.profile(name)?.credentialStore === null ? null : (await forProfile(name)).get(name),
    set: async (name, value) => (await forProfile(name)).set(name, value),
    delete: async name => (await forProfile(name)).delete(name),
  };
  const environment = {
    host: env.LANGFUSE_BASE_URL ?? env.LANGFUSE_HOST,
    publicKey: env.LANGFUSE_PUBLIC_KEY,
    secretKey: env.LANGFUSE_SECRET_KEY,
  };

  // The host is resolved eagerly because contract selection needs it, but
  // credentials are not: `api help` and `api schema` must keep working on a
  // machine that has never been configured.
  let host = DEFAULT_HOST;
  let profile: string | undefined;
  try {
    const target = configFile.resolveTarget({
      explicitHost: globals.values.host,
      explicitPublicKey: globals.values["public-key"],
      selectedProfile: globals.values.profile,
      environmentHost: environment.host,
    });
    host = target.host;
    profile = target.profile;
  } catch (error) {
    // An explicitly named profile that does not exist is a real error; an
    // absent configuration simply falls back to the public cloud host.
    if (globals.args[0] !== "init" && !isDoctor && !isLocalMaintenance &&
        (globals.values.profile || globals.values.host || (globals.args[0] === "api" && environment.host))) throw error;
  }

  return {
    host,
    profile,
    publicKey: globals.values["public-key"] ?? environment.publicKey,
    // A version saved with the selected profile applies only when neither the
    // flag nor LANGFUSE_API_VERSION chooses one.
    apiVersion:
      globals.values["api-version"] ??
      env.LANGFUSE_API_VERSION ??
      (profile ? configFile.profile(profile)?.apiVersion : undefined),
    timeoutMs,
    outputMode,
    outputFlag,
    curl: globals.booleans.has("curl"),
    dryRun: globals.booleans.has("dry-run"),
    showSecrets: globals.booleans.has("show-secrets"),
    outFile: globals.values["out-file"],
    configFile,
    configurationError,
    store, openStore,
    environment,
    hostFlag: globals.values.host,
    publicKeyFlag: globals.values["public-key"],
    profileFlag: globals.values.profile,
    apiVersionFlag: globals.values["api-version"],
  };
}

/**
 * Resolves the credentials for an actual API call. Kept separate from
 * `runtimeConfig` so discovery commands never require a configured connection.
 */
async function connect(config: RuntimeConfig) {
  const target = config.configFile.resolveTarget({
    explicitHost: config.hostFlag,
    explicitPublicKey: config.publicKeyFlag,
    selectedProfile: config.profileFlag,
    environmentHost: config.environment.host,
  });
  return resolveCredentials(target, config.environment, config.store);
}

function printHelp(outFile?: string): void {
  writeOutput(outFile, `langfuse-cli — Interact with Langfuse from the command line

Usage: langfuse-cli [options] <command>

Commands:
  init                    Guided setup: create or repair a profile
  doctor [--no-update-check] Diagnose connection and package/Skill versions
  api                     Interact with the Langfuse REST API
  auth                    login | check | status | logout
  profile                 add | update | list | show | use | remove
  config                  path | show | use NAME | set default-profile NAME | set language en|zh
  version                 Show CLI version
  skills (alias: skill)   show (offline Markdown) | targets | status|install [--target NAME | --dir ROOT] (default: all; install supports --dry-run; status supports --check to exit 1 unless all current)
  completion              Emit a zsh, bash, fish, PowerShell or Elvish completion script

Options:
  --profile <name>        Use a named profile for this command
  --host <url>            Langfuse host (default: ${DEFAULT_HOST})
  --public-key <key>      Langfuse public key (or LANGFUSE_PUBLIC_KEY)
  --config-file <path>    Config file (default: ${defaultConfigPath()})
  --env <path>            Load env vars from a file
  --api-version <version> Exact/major version, latest, or auto
  --timeout-seconds <n>   Request timeout in seconds
  --timeout <ms>          Request timeout (default: ${DEFAULT_TIMEOUT_MS})
  --output <format>       auto | table | text | json | raw (default: auto)
  --json                  Versioned JSON envelope (same as --output json)
  --raw                   Payload only, no envelope
  --out-file <path>       Write output atomically to a regular file
  -h, --help              Show help
  -v, -V, --version       Show CLI version

There is no --secret-key flag: an argument-borne secret leaks into shell
history and the process list. Use \`langfuse-cli auth login\` or LANGFUSE_SECRET_KEY.

Connection order:
  --host, then --profile, then LANGFUSE_HOST, then the default profile.
  LANGFUSE_SECRET_KEY overrides a profile's stored key.

Exit codes:
  0 success · 2 usage · 3 configuration · 4 network · 5 HTTP error · 6 local file

Examples:
  langfuse-cli init
  langfuse-cli doctor --json
  langfuse-cli api prompts list
  langfuse-cli --profile prod api observations list --limit 20
  langfuse-cli api prompts create --body-json '{"name":"my-prompt","type":"text","prompt":"Hello"}'
`);
}

interface CommandBinding {
  operation: ApiOperation;
  action: string;
  alias: boolean;
}

function canonicalResourceMap(contract: ApiContract): Map<string, ApiOperation[]> {
  const resources = new Map<string, ApiOperation[]>();
  for (const operation of contract.operations) {
    const existing = resources.get(operation.command.resource) ?? [];
    existing.push(operation);
    resources.set(operation.command.resource, existing);
  }
  for (const operations of resources.values()) {
    operations.sort((left, right) =>
      left.command.action.localeCompare(right.command.action),
    );
  }
  return resources;
}

function resourceMap(contract: ApiContract): Map<string, CommandBinding[]> {
  const resources = new Map<string, CommandBinding[]>();
  const add = (resource: string, binding: CommandBinding) => {
    const existing = resources.get(resource) ?? [];
    existing.push(binding);
    resources.set(resource, existing);
  };
  for (const operation of contract.operations) {
    add(operation.command.resource, {
      operation,
      action: operation.command.action,
      alias: false,
    });
    for (const alias of operation.command.aliases ?? []) {
      add(alias.resource, { operation, action: alias.action, alias: true });
    }
  }
  for (const bindings of resources.values()) {
    bindings.sort((left, right) => left.action.localeCompare(right.action));
  }
  return resources;
}

function printApiHelp(contract: ApiContract, outFile?: string): void {
  const resources = [...canonicalResourceMap(contract)].sort(([left], [right]) =>
    left.localeCompare(right),
  );
  writeOutput(outFile, `Usage: langfuse-cli api <resource> <action> [options]

API snapshot: ${contract.apiVersion}

Resources:
${resources
  .map(
    ([resource, operations]) =>
      `  ${resource}${operations.some((operation) => operation.deprecated) ? " [contains deprecated actions]" : ""}`,
  )
  .join("\n")}

Discovery:
  api help [resource] [action]
  api search <terms...>      Search bundled operations offline (all terms must match)
  api schema [resource] [action] --json  Full or scoped command schema
  api __schema --json        Legacy command alias
  api versions list          Bundled historical snapshots
  Path commands are canonical; OpenAPI tag and route-version aliases also work

Action options:
  --body-json <json>         Lossless JSON request body
  --body-file <path|->       Read JSON body from file or stdin
  --all                      Fetch every page of a paginated list (--max-items caps it)
  --json                     Stable JSON response envelope
  --curl                     Print curl without executing
  --dry-run                  Validate and print one API request without sending it
`);
}

function printResourceHelp(contract: ApiContract, resource: string, outFile?: string): void {
  const bindings = resourceMap(contract).get(resource);
  if (!bindings) throw new CliError(`Unknown API resource: ${resource}`);
  writeOutput(outFile, `Usage: langfuse-cli api ${resource} <action> [options]

Actions:
${bindings
  .map(
    (binding) => {
      const label = `${binding.action}${binding.alias ? " [alias]" : ""}${binding.operation.deprecated ? " [deprecated]" : ""}`;
      return `  ${label.padEnd(43)} ${binding.operation.method} ${binding.operation.path}`;
    },
  )
  .join("\n")}
`);
}

function explicitDeprecationNote(operation: ApiOperation): string | undefined {
  const description = operation.description?.trim();
  if (!description || !/^(?:\*\*)?deprecated\b/i.test(description)) {
    return undefined;
  }
  return description
    .split(/\n\s*\n/, 1)[0]
    .replace(/^\*\*Deprecated\.\*\*\s*/i, "")
    .replace(/^Deprecated\.?\s*/i, "")
    .replace(/\s*\n\s*/g, " ")
    .trim();
}

export function assertOperationCallable(
  operation: ApiOperation,
  apiVersion: string,
  profile = "<profile>",
): void {
  if (!operation.deprecated) return;
  const note = explicitDeprecationNote(operation);
  throw new CliError(
    `Cannot call deprecated API operation "${operation.command.resource} ${operation.command.action}" (${operation.method} ${operation.path}) in API ${apiVersion}.` +
      (note ? ` ${note}` : " No replacement is declared in its OpenAPI description.") +
      ` Use "langfuse-cli api help ${operation.command.resource}" or "langfuse-cli api schema --json" to find supported operations.` +
      // ponytail: every deprecation in the bundled snapshots retires an endpoint
      // that recent v3 servers serve; word this per operation once one does not.
      ` Self-hosted v3 servers still serve this endpoint: rerun with --api-version auto, or save it with "langfuse-cli profile update ${profile} --api-version auto"; the v3 contract may name the command differently (see "langfuse-cli --api-version auto api help").`,
  );
}

function kindLabel(kind: ValueKind): string {
  if (kind === "array") return "value (repeatable)";
  return kind === "any" ? "json" : kind;
}

function flagUsage(name: string, kind: ValueKind): string {
  return kind === "boolean"
    ? `--${name}[=true|false] / --no-${name}`
    : `--${name} <${kindLabel(kind)}>`;
}

/** Where option descriptions start: two spaces, the option padded to 38, one space. */
const DESCRIPTION_COLUMN = 2 + 38 + 1;

/**
 * Appends `text` to `lead`, word-wrapped to the terminal (100 columns when
 * stdout is not one), with continuation lines under the description column.
 * Nothing is cut: a word longer than the line stays whole, and at least 20
 * columns are left for text however narrow the terminal is.
 */
function wrapDescription(lead: string, text: string): string {
  const width = Math.max(
    (process.stdout.isTTY && process.stdout.columns) || 100,
    DESCRIPTION_COLUMN + 20,
  );
  const indent = " ".repeat(DESCRIPTION_COLUMN);
  // An option wider than its column puts the description on the next line.
  const lines = lead.length > DESCRIPTION_COLUMN ? [lead.trimEnd(), indent] : [lead];
  let empty = true;
  for (const word of text.trim().split(/\s+/)) {
    const last = lines.length - 1;
    if (empty) lines[last] += word;
    else if (lines[last].length + 1 + word.length <= width) lines[last] += ` ${word}`;
    else lines.push(indent + word);
    empty = false;
  }
  return lines.join("\n");
}

function annotate(
  base: string,
  values?: Array<string | number>,
  description?: string,
): string {
  const notes = [
    ...(values?.length ? [`one of: ${values.join(", ")}`] : []),
    ...(description ? [description] : []),
  ];
  if (notes.length === 0) return `  ${base}`;
  return wrapDescription(`  ${base.padEnd(38)} `, notes.join(" — "));
}

function kindText(kind: ValueKind, itemKind?: ValueKind): string {
  if (kind === "array") return `array<${kindText(itemKind ?? "string")}>`;
  return kind === "any" ? "json" : kind;
}

function bodyFieldsSection(operation: ApiOperation): string {
  const body = operation.requestBody;
  if (!body || body.fieldFlags || body.fields.length === 0) return "";
  const fieldLine = (field: ApiBodyField, indent: string) =>
    annotate(
      `${indent}${field.name.padEnd(18)} ${kindText(field.kind, field.itemKind)}${field.required ? " (required)" : ""}`,
      field.enum,
      field.description,
    );
  if (body.discriminator) {
    // These fields are typed as flags, so show flag spellings (--commit-message),
    // not JSON wire keys (commitMessage).
    const groups = Object.entries(body.discriminator.variants).map(
      ([variant, fields]) =>
        `  --${body.discriminator!.cliName} ${variant}:\n${fields
          .filter((field) => field.name !== body.discriminator!.field)
          .map((field) =>
            annotate(
              `  ${flagUsage(field.cliName, field.kind)}${field.required ? " (required)" : ""}`,
              field.enum,
              field.description,
            ),
          )
          .join("\n")}`,
    );
    return `\nRequest body fields (field flags supported; select the variant with --${body.discriminator.cliName}, or pass --body-json):\n${groups.join("\n")}\n`;
  }
  const lines = body.fields.map((field) => fieldLine(field, ""));
  const unionNote = body.union
    ? "\n  This body is a union of shapes; fields are merged across variants. See the API reference for exact shapes.\n"
    : "";
  return `\nRequest body fields (pass with --body-json or --body-file):\n${lines.join("\n")}\n${unionNote}`;
}

function printOperationHelp(operation: ApiOperation, outFile?: string): void {
  const positionals = operation.pathParameterOrder
    .map((name) => `<${name}>`)
    .join(" ");
  const lines: string[] = [];
  for (const parameter of operation.parameters) {
    if (parameter.location === "path") continue;
    lines.push(
      annotate(
        `${flagUsage(parameter.cliName, parameter.kind)}${parameter.required ? " (required)" : ""}`,
        parameter.enum,
        parameter.description,
      ),
    );
  }
  if (operation.requestBody?.fieldFlags) {
    for (const field of operation.requestBody.fields) {
      lines.push(
        annotate(
          `${flagUsage(field.cliName, field.kind)}${field.required ? " (required)" : ""}`,
          field.enum,
          field.description,
        ),
      );
    }
  }
  if (operation.requestBody) {
    lines.push("  --body-json <json>             Lossless JSON body");
    lines.push("  --body-file <path|->          JSON body from file or stdin");
  }
  const window = timeWindow(operation);
  if (window) {
    lines.push(annotate("--since <duration>", undefined,
      `Look back 30s, 15m, 1h or 7d from --${window.to.cliName} or now. Replaces --${window.from.cliName}.`));
  }
  if (operation.pagination) {
    lines.push(
      `  --all                          Fetch every ${operation.pagination === "cursor" ? "cursor page" : "page"} (bounded by --max-items)`,
    );
    lines.push(
      `  --max-items <number>           Item cap for --all (default ${DEFAULT_MAX_ITEMS})`,
    );
  }
  writeOutput(outFile, `Usage: langfuse-cli api ${operation.command.resource} ${operation.command.action}${positionals ? ` ${positionals}` : ""} [options]

${operation.summary ?? operation.operationId}
${operation.description ? `\n${operation.description}\n` : ""}
${
  operation.deprecated
    ? `\nDEPRECATED\nThis operation is discoverable but cannot be called by this CLI.${explicitDeprecationNote(operation) ? ` ${explicitDeprecationNote(operation)}` : ""}\n`
    : ""
}${bodyFieldsSection(operation)}
Options:
${lines.length ? lines.join("\n") : "  (no operation-specific options)"}
  --json                         JSON response envelope
  --curl                         Print curl without executing
`);
}

export function operationByCommand(
  contract: ApiContract,
  resource: string,
  action: string,
): ApiOperation {
  const operation = contract.operations.find(
    (candidate) => {
      if (
        candidate.command.resource === resource &&
        candidate.command.action === action
      ) {
        return true;
      }
      return candidate.command.aliases?.some(
        (alias) => alias.resource === resource && alias.action === action,
      );
    },
  );
  if (!operation) {
    if (!resourceMap(contract).has(resource)) {
      throw new CliError(`Unknown API resource: ${resource}`);
    }
    throw new CliError(`Unknown action ${resource} ${action}`);
  }
  return operation;
}

function parseJsonValue(value: string, kind?: ValueKind): JsonValue {
  if (kind === "string") return value;
  if (kind === "boolean") {
    if (value === "true") return true;
    if (value === "false") return false;
    throw new CliError(`Expected boolean, got ${value}`);
  }
  if (kind === "number") {
    if (!value.trim()) throw new CliError("Expected a numeric value");
    const number = Number(value);
    if (!Number.isFinite(number)) throw new CliError(`Expected number, got ${value}`);
    return number;
  }
  if (kind === "object" || kind === "array" || kind === "null") {
    let parsed: JsonValue;
    try {
      parsed = JSON.parse(value) as JsonValue;
    } catch {
      throw new CliError(`Expected ${kind} as JSON, got ${value}`);
    }
    if (
      (kind === "object" &&
        (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))) ||
      (kind === "array" && !Array.isArray(parsed)) ||
      (kind === "null" && parsed !== null)
    ) {
      throw new CliError(`Expected ${kind} as JSON, got ${value}`);
    }
    return parsed;
  }
  try {
    return JSON.parse(value) as JsonValue;
  } catch {
    return value;
  }
}

function addParameterValue(
  input: ApiCallInput,
  parameter: ApiParameter,
  raw: string | undefined,
  typedFlag: string,
): void {
  const target =
    parameter.location === "path"
      ? input.path
      : parameter.location === "query"
        ? input.query
        : parameter.location === "header"
          ? input.headers
          : input.cookies;
  if (raw === undefined && parameter.kind !== "boolean") {
    throw new CliError(`--${typedFlag} requires a value`);
  }
  const parsed = parseJsonValue(raw ?? "true", parameter.itemKind ?? parameter.kind);
  if (parameter.kind === "array") {
    const existing = target[parameter.name];
    if (Array.isArray(existing)) existing.push(parsed);
    else target[parameter.name] = [parsed];
  } else {
    if (Object.hasOwn(target, parameter.name)) throw new CliError(`--${typedFlag} was specified more than once`);
    target[parameter.name] = parsed;
  }
}

function kindMatches(value: JsonValue, kind: ValueKind | undefined): boolean {
  if (kind === undefined || kind === "any") return true;
  if (kind === "string") return typeof value === "string";
  if (kind === "number") return typeof value === "number";
  if (kind === "boolean") return typeof value === "boolean";
  if (kind === "null") return value === null;
  if (kind === "array") return Array.isArray(value);
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function kindArticle(kind: ValueKind): string {
  if (kind === "object" || kind === "array") return `an ${kind}`;
  if (kind === "null") return "null";
  return `a ${kind}`;
}

function setBodyValue(
  body: Record<string, JsonValue>,
  raw: string | undefined,
  field: ApiBodyField,
): void {
  if (field.kind === "array") {
    // A JSON array value appends all its elements; otherwise the value is
    // one item. Both forms are repeatable and validated per item.
    let bulk: JsonValue[] | undefined;
    if (raw !== undefined) {
      try {
        const parsed = JSON.parse(raw) as JsonValue;
        if (Array.isArray(parsed)) bulk = parsed;
      } catch {}
    }
    const items = bulk ?? [parseJsonValue(raw ?? "true", field.itemKind)];
    if (field.itemKind !== undefined && field.itemKind !== "any") {
      items.forEach((item, index) => {
        if (!kindMatches(item, field.itemKind)) {
          throw new CliError(
            `--${field.cliName}: array item ${index} must be ${kindArticle(field.itemKind!)}`,
          );
        }
      });
    }
    const existing = body[field.name];
    if (Array.isArray(existing)) existing.push(...items);
    else body[field.name] = items;
    return;
  }
  if (Object.hasOwn(body, field.name)) throw new CliError(`--${field.cliName} was specified more than once`);
  body[field.name] = parseJsonValue(raw ?? "true", field.kind);
}

function splitOption(token: string): { name: string; inline?: string; negated: boolean } {
  const separator = token.indexOf("=");
  const rawName = separator === -1 ? token.slice(2) : token.slice(2, separator);
  return {
    name: rawName.startsWith("no-") ? rawName.slice(3) : rawName,
    ...(separator === -1 ? {} : { inline: token.slice(separator + 1) }),
    negated: rawName.startsWith("no-"),
  };
}

function booleanFlagError(name: string, value: string): CliError {
  return new CliError(
    value === "false"
      ? `--${name} is a boolean flag: use --no-${name} or --${name}=false`
      : `--${name} is a boolean flag: use --${name} or --${name}=true`,
  );
}

function bodyPlaceholder(field: ApiBodyField): string {
  if (field.enum?.length) return `"${field.enum.join("|")}"`;
  if (field.kind === "number") return "0";
  if (field.kind === "boolean") return "true";
  if (field.kind === "array") return "[…]";
  if (field.kind === "object") return "{…}";
  if (field.kind === "null") return "null";
  return `"…"`;
}

// Shape sketch for body-channel usage errors, derived from the contract's
// required fields. The … placeholders make it read as a shape, not as a
// valid payload (union bodies merge required fields across variants).
function bodyHint(operation: ApiOperation): string {
  const body = operation.requestBody;
  if (!body) return "";
  const required = body.fields.filter((field) => field.required);
  if (required.length === 0) return "";
  const sketch = required
    .map((field) => `"${field.name}":${bodyPlaceholder(field)}`)
    .join(",");
  const unionNote = body.discriminator
    ? `\n(or use field flags directly by selecting a variant: --${body.discriminator.cliName} ${Object.keys(body.discriminator.variants).join("|")} …)`
    : body.union
      ? `\n(union body: required fields are merged across variants — see \`langfuse-cli api help ${operation.command.resource} ${operation.command.action}\`)`
      : "";
  return `, e.g.\n\n  --body-json '{${sketch}}'\n${unionNote}`;
}

async function readBodyFile(path: string): Promise<JsonValue> {
  let text: string;
  try {
    text =
      path === "-" ? await streamText(process.stdin) : await readFile(path, "utf8");
  } catch (error) {
    throw new CliError(
      `Cannot read body file ${path}: ${error instanceof Error ? error.message : String(error)}`,
      EXIT_LOCAL,
    );
  }
  try {
    return JSON.parse(text) as JsonValue;
  } catch (error) {
    throw new CliError(
      `Invalid JSON in ${path === "-" ? "stdin" : path}: ${error instanceof Error ? error.message : String(error)}`,
      EXIT_LOCAL,
    );
  }
}

export async function parseOperationInput(
  operation: ApiOperation,
  tokens: string[],
): Promise<ApiCallInput> {
  const bodyOptions = tokens.filter((token) => token.startsWith("--"))
    .map(splitOption).filter((option) => ["body-json", "body-file"].includes(option.name));
  if (bodyOptions.length > 1) throw new CliError("Choose exactly one --body-json or --body-file; repeated body sources are not allowed");
  if (bodyOptions.some((option) => option.negated)) throw new CliError("--no-body-json and --no-body-file are not supported");
  const discriminator = operation.requestBody?.fieldFlags
    ? undefined
    : operation.requestBody?.discriminator;
  if (discriminator) {
    // Phase 1: a cheap scan for the discriminator flag and the lossless body
    // channel only — nothing else is interpreted. Runs solely for operations
    // whose contract carries a discriminated union.
    let selected: string | undefined;
    const bodyChannel = bodyOptions.length === 1;
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index];
      if (!token.startsWith("--")) continue;
      const equals = token.indexOf("=");
      const name = equals === -1 ? token.slice(2) : token.slice(2, equals);
      if (name === discriminator.cliName) {
        const value = equals === -1 ? tokens[index + 1] : token.slice(equals + 1);
        if (value !== undefined && !value.startsWith("--")) selected = value;
      }
    }
    if (selected !== undefined && bodyChannel) {
      throw new CliError(
        "Do not mix --body-json/--body-file with body field flags",
      );
    }
    if (selected !== undefined && !bodyChannel) {
      const fields = discriminator.variants[selected];
      if (!fields) {
        throw new CliError(
          `--${discriminator.cliName} must be one of: ${Object.keys(discriminator.variants).join(", ")} (got "${selected}")`,
        );
      }
      // Phase 2: the ordinary single-pass parse, against the selected
      // variant's fields — branch-specific kinds and required set apply.
      return parseOperationInput(
        {
          ...operation,
          requestBody: {
            ...operation.requestBody!,
            fieldFlags: true,
            fields,
          },
        },
        tokens,
      );
    }
  }
  const input: ApiCallInput = {
    path: {},
    query: {},
    headers: {},
    cookies: {},
  };
  let since: string | undefined;
  const parameterByFlag = new Map<string, ApiParameter>();
  for (const parameter of operation.parameters) {
    if (parameter.location !== "path") {
      parameterByFlag.set(parameter.cliName, parameter);
      for (const alias of parameter.cliAliases ?? []) {
        parameterByFlag.set(alias, parameter);
      }
    }
  }
  const positionals: string[] = [];
  // The first word left after a boolean flag; it may be a path argument.
  let afterBoolean: { name: string; value: string } | undefined;
  let fieldBody: Record<string, JsonValue> | undefined;
  let completeBody: JsonValue | undefined;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const option = splitOption(token);
    const parameter = parameterByFlag.get(option.name);
    const bodyField = operation.requestBody?.fieldFlags
      ? operation.requestBody.fields.find(
          (candidate) => candidate.cliName === option.name.split(".")[0],
        )
      : undefined;
    if (bodyField && option.name.includes(".")) {
      throw new CliError(
        `Nested body option --${option.name} is unsupported; pass --${bodyField.cliName} with a JSON object or use --body-json`,
      );
    }
    const isBoolean =
      parameter?.kind === "boolean" || bodyField?.kind === "boolean";
    let raw = option.inline;
    const next = tokens[index + 1];
    if (raw === undefined && next !== undefined && !next.startsWith("--")) {
      if (!isBoolean) {
        raw = tokens[++index];
      } else if (next === "true" || next === "false") {
        // A boolean flag never takes the next word, so a separate true/false
        // is a misplaced value rather than a path argument.
        throw booleanFlagError(option.name, next);
      } else {
        afterBoolean ??= { name: option.name, value: next };
      }
    }
    if (option.name === "since" && !parameter && !bodyField) {
      if (option.negated || raw === undefined || since !== undefined) throw new CliError("Specify --since once with a duration");
      since = raw;
      continue;
    }
    if (option.name === "body-json") {
      if (raw === undefined) throw new CliError("--body-json requires a value");
      try {
        completeBody = JSON.parse(raw) as JsonValue;
      } catch (error) {
        throw new CliError(
          `Invalid --body-json: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      continue;
    }
    if (option.name === "body-file") {
      if (!raw?.trim()) throw new CliError("--body-file requires a path or -");
      completeBody = await readBodyFile(raw);
      continue;
    }
    if (parameter) {
      if (option.negated && parameter.kind !== "boolean") {
        throw new CliError(`--no-${option.name} is only valid for boolean options`);
      }
      addParameterValue(input, parameter, option.negated ? "false" : raw, option.name);
      continue;
    }
    if (!operation.requestBody) {
      throw new CliError(`Unknown option --${option.name}`);
    }
    if (!operation.requestBody.fieldFlags) {
      const disc = operation.requestBody.discriminator;
      throw new CliError(
        disc
          ? `${operation.operationId} field flags require --${disc.cliName} (one of: ${Object.keys(disc.variants).join(", ")}) to select the body variant, or use --body-json/--body-file${bodyHint(operation)}`
          : `${operation.operationId} requires --body-json or --body-file for request bodies${bodyHint(operation)}`,
      );
    }
    const field = bodyField;
    if (!field) throw new CliError(`Unknown option --${option.name}`);
    if (option.negated && field.kind !== "boolean") {
      throw new CliError(`--no-${option.name} is only valid for boolean options`);
    }
    if (raw === undefined && field.kind !== "boolean") {
      throw new CliError(`--${option.name} requires a value`);
    }
    fieldBody ??= {};
    setBodyValue(fieldBody, option.negated ? "false" : raw, field);
  }
  if (completeBody !== undefined && fieldBody !== undefined) {
    throw new CliError("Do not mix --body-json/--body-file with body field flags");
  }
  if (positionals.length !== operation.pathParameterOrder.length) {
    // A surplus word after a boolean flag was meant as its value.
    if (afterBoolean && positionals.length > operation.pathParameterOrder.length) {
      throw booleanFlagError(afterBoolean.name, afterBoolean.value);
    }
    throw new CliError(
      `${operation.operationId} expects ${operation.pathParameterOrder.length} path argument(s), got ${positionals.length}`,
    );
  }
  for (let index = 0; index < operation.pathParameterOrder.length; index++) {
    const name = operation.pathParameterOrder[index];
    const parameter = operation.parameters.find(
      (candidate) => candidate.location === "path" && candidate.name === name,
    );
    if (!parameter) throw new CliError(`Missing path parameter contract: ${name}`);
    input.path[name] = parseJsonValue(positionals[index], parameter.kind);
  }
  // Freeze the window before any page is fetched, including during offline previews.
  if (since !== undefined) setTimeWindow(operation, input.query, since);
  for (const parameter of operation.parameters) {
    const target =
      parameter.location === "path"
        ? input.path
        : parameter.location === "query"
          ? input.query
          : parameter.location === "header"
            ? input.headers
            : input.cookies;
    if (parameter.required && target[parameter.name] === undefined) {
      throw new CliError(`Missing required option --${parameter.cliName}`);
    }
  }
  let body = completeBody !== undefined ? completeBody : fieldBody;
  if (completeBody === undefined && operation.requestBody?.fieldFlags) {
    const missing = operation.requestBody.fields
      .filter((field) => field.required && fieldBody?.[field.name] === undefined)
      .map((field) => `--${field.cliName}`);
    if (missing.length > 0) {
      throw new CliError(`Missing required body option(s): ${missing.join(", ")}`);
    }
    if (body === undefined && operation.requestBody.required) body = {};
  }
  if (operation.requestBody?.required && body === undefined) {
    throw new CliError(
      `${operation.operationId} requires a request body${bodyHint(operation)}`,
    );
  }
  if (body !== undefined) input.body = body;
  return input;
}

const DEFAULT_MAX_ITEMS = 1000;
// Bounds the number of requests one --all run may issue, independently of
// --max-items: a small --limit must not turn an item cap into a request
// storm against the server.
const MAX_PAGES = 100;

export interface PaginationFlags {
  tokens: string[];
  all: boolean;
  maxItems?: number;
}

export function extractPaginationFlags(tokens: string[]): PaginationFlags {
  const rest: string[] = [];
  let all: boolean | undefined;
  let maxItems: number | undefined;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    const equals = token.indexOf("=");
    const name = equals === -1 ? token : token.slice(0, equals);
    if (name === "--all") {
      if (all !== undefined) throw new CliError("--all was specified more than once");
      const value = equals === -1 ? "true" : token.slice(equals + 1);
      if (value !== "true" && value !== "false") throw new CliError("--all accepts only true or false via --all=true/false");
      all = value === "true";
      continue;
    }
    if (name === "--max-items") {
      if (maxItems !== undefined) throw new CliError("--max-items was specified more than once");
      const value = equals === -1 ? tokens[++index] : token.slice(equals + 1);
      if (value === undefined || value.startsWith("--")) {
        throw new CliError("--max-items requires a value");
      }
      maxItems = Number(value);
      if (!Number.isSafeInteger(maxItems) || maxItems <= 0) {
        throw new CliError("--max-items must be a positive safe integer");
      }
      continue;
    }
    rest.push(token);
  }
  return { tokens: rest, all: all ?? false, maxItems };
}

export function assertPaginationUsage(
  operation: ApiOperation,
  flags: PaginationFlags,
  curl: boolean,
): void {
  if (!flags.all) {
    if (flags.maxItems !== undefined) {
      throw new CliError("--max-items requires --all");
    }
    return;
  }
  if (!operation.pagination) {
    throw new CliError(
      `${operation.command.resource} ${operation.command.action} is not a paginated list operation; --all is unsupported`,
    );
  }
  if (curl) {
    throw new CliError("--all cannot be combined with --curl");
  }
}

interface PageClient {
  call(operation: ApiOperation, input: ApiCallInput): Promise<ApiResult>;
}

export async function callAllPages(
  client: PageClient,
  operation: ApiOperation,
  input: ApiCallInput,
  maxItems = DEFAULT_MAX_ITEMS,
): Promise<ApiResult> {
  const items: JsonValue[] = [];
  const seenCursors = new Set<string>();
  if (typeof input.query.cursor === "string") seenCursors.add(input.query.cursor);
  let pages = 0;
  let truncated = false;
  let totalItems: number | undefined;
  let last: ApiResult;
  if (operation.pagination === "page" && input.query.page === undefined) {
    input.query.page = 1;
  }
  for (;;) {
    const result = await client.call(operation, input);
    if (!result.ok) {
      if (pages > 0) {
        process.stderr.write(
          `--all aborted after ${pages} page(s) and ${items.length} item(s): HTTP ${result.status}\n`,
        );
      }
      return result;
    }
    last = result;
    pages++;
    const record =
      result.body && typeof result.body === "object" && !Array.isArray(result.body)
        ? (result.body as Record<string, JsonValue>)
        : undefined;
    const data =
      record && Array.isArray(record.data) ? (record.data as JsonValue[]) : undefined;
    if (data === undefined) {
      throw new CliError(
        `--all page ${pages} has no data array; refusing to report partial results as complete`,
        EXIT_NETWORK,
      );
    }
    const received = items.length + data.length;
    const take = Math.min(data.length, maxItems - items.length);
    for (let i = 0; i < take; i++) items.push(data[i]!);
    const meta = (record?.meta ?? record?.pagination) as
      | Record<string, JsonValue>
      | undefined;
    let hasMore = false;
    let nextCursor: string | undefined;
    if (operation.pagination === "cursor") {
      const cursor = meta?.cursor;
      if ((meta != null && (typeof meta !== "object" || Array.isArray(meta))) ||
          (cursor != null && typeof cursor !== "string")) {
        throw new CliError("--all received invalid cursor metadata", EXIT_NETWORK);
      }
      nextCursor = cursor || undefined;
      hasMore = nextCursor !== undefined;
    } else {
      const page = Number(input.query.page);
      const totalPages = meta?.totalPages;
      if (!Number.isSafeInteger(page) || page < 1 || meta?.page !== page ||
          typeof totalPages !== "number" || !Number.isSafeInteger(totalPages) || totalPages < 0) {
        throw new CliError("--all received missing or inconsistent page metadata", EXIT_NETWORK);
      }
      if (meta.totalItems !== undefined) {
        const total = meta.totalItems;
        if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0) {
          throw new CliError("--all received an invalid item total", EXIT_NETWORK);
        }
        totalItems = total;
      }
      hasMore = page < totalPages;
      if ((hasMore && data.length === 0) ||
          (!hasMore && pages === page && totalItems !== undefined && received < totalItems)) {
        throw new CliError("--all received incomplete results for the reported totals", EXIT_NETWORK);
      }
      if (hasMore) input.query.page = page + 1;
    }
    if (items.length >= maxItems) {
      truncated = hasMore || received > maxItems;
      if (truncated) {
        process.stderr.write(
          `--all stopped at ${items.length} item(s) (--max-items ${maxItems}); more data is available\n`,
        );
      }
      break;
    }
    if (!hasMore) break;
    if (pages >= MAX_PAGES) {
      truncated = true;
      process.stderr.write(
        `--all stopped after ${MAX_PAGES} requests with ${items.length} item(s); raise --limit for larger pages or --max-items to continue\n`,
      );
      break;
    }
    if (operation.pagination === "cursor") {
      if (seenCursors.has(nextCursor!)) {
        throw new CliError("--all received a repeated cursor; refusing to collect duplicate pages", EXIT_NETWORK);
      }
      seenCursors.add(nextCursor!);
      input.query.cursor = nextCursor!;
    }
  }
  return {
    status: last.status,
    headers: last.headers,
    ok: true,
    body: {
      data: items,
      meta: {
        pages,
        fetchedItems: items.length,
        ...(totalItems !== undefined ? { totalItems } : {}),
        truncated,
      },
    },
  };
}

export function schemaOutput(contract: ApiContract, resource?: string, action?: string) {
  let operations = contract.operations;
  if (resource !== undefined) {
    const bindings = resourceMap(contract).get(resource);
    if (!bindings) throw new CliError(`Unknown API resource: ${resource}`);
    operations = action !== undefined
      ? [operationByCommand(contract, resource, action)]
      : [...new Set(bindings.map((binding) => binding.operation))];
  }
  return {
    schemaVersion: 1,
    apiVersion: contract.apiVersion,
    sourceSha256: contract.sourceSha256,
    resources: [...canonicalResourceMap({ ...contract, operations })].map(([name, operations]) => ({
      name,
      actions: operations.map((operation) => ({
        name: operation.command.action,
        aliases: operation.command.aliases ?? [],
        operationId: operation.operationId,
        method: operation.method,
        path: operation.path,
        deprecated: Boolean(operation.deprecated),
        ...(operation.pagination ? { pagination: operation.pagination } : {}),
        auth: operation.auth,
        pathParameterOrder: operation.pathParameterOrder,
        parameters: operation.parameters,
        ...(operation.requestBody
          ? { requestBody: operation.requestBody }
          : {}),
        ...(operation.summary ? { summary: operation.summary } : {}),
        ...(operation.description
          ? { description: operation.description }
          : {}),
      })),
    })),
  };
}

export async function writeResult(result: ApiResult, config: RuntimeConfig, command = "api", meta: Meta = {}): Promise<void> {
  if (!result.ok) {
    throw new CliError(`Langfuse returned HTTP ${result.status}`, EXIT_HTTP);
  }
  writeOutput(config.outFile, renderSuccess(config.outputMode, command, result.body, {
    status: result.status, profile: config.profile, host: config.host, ...meta,
  }));
}

const VERSIONS_USAGE = `Usage: langfuse-cli api versions <action>

Actions:
  list      Bundled API snapshots (default)
  current   The snapshot this command line resolves to
  detect    The server's version and the snapshot --api-version auto picks
`;
export async function runApi(
  config: RuntimeConfig,
  args: string[],
  providedCatalog?: ApiContractCatalog,
): Promise<void> {
  if (config.dryRun) {
    if (config.curl) throw new CliError("--dry-run cannot be combined with --curl");
    if (config.apiVersion === "auto") throw new CliError("--dry-run is offline; choose a bundled --api-version instead of auto");
    if (!args[1] || ["versions", "schema", "__schema", "__spec", "help", "search"].includes(args[0])) throw new CliError("--dry-run requires an API resource and action");
  }
  const catalog = providedCatalog ?? (await loadContractCatalog());
  if (args[0] === "search") {
    if (config.apiVersion === "auto") throw new CliError("api search is offline; choose a bundled --api-version instead of auto");
    if (config.curl) throw new CliError("api search does not support --curl");
    const terms = args.slice(1).flatMap((term) => term.toLowerCase().trim().split(/\s+/)).filter(Boolean);
    if (!terms.length || args.slice(1).some((term) => term.startsWith("-"))) {
      throw new CliError("Usage: langfuse-cli api search <terms...> [--api-version VERSION] [--json]");
    }
    const resolved = await resolveContractVersion({ requested: config.apiVersion, host: config.host, timeoutMs: config.timeoutMs, catalog });
    const contract = await loadApiContract(resolved.version);
    const matches = contract.operations.filter((operation) => {
      const text = [operation.command.resource, operation.command.action, operation.operationId,
        operation.method, operation.path, operation.summary, operation.description,
        ...(operation.command.aliases ?? []).map((alias) => `${alias.resource} ${alias.action}`)].join(" ").toLowerCase();
      return terms.every((term) => text.includes(term));
    }).map((operation) => ({
      command: `api ${operation.command.resource} ${operation.command.action}`,
      method: operation.method, path: operation.path, operationId: operation.operationId,
      summary: operation.summary ?? "", deprecated: operation.deprecated ?? false,
      apiVersion: contract.apiVersion,
    })).sort((left, right) => left.command.localeCompare(right.command));
    writeOutput(config.outFile, renderSuccess(config.outputMode, "api.search", matches));
    return;
  }
  if (args[0] === "versions") {
    const action = args[1] ?? "list";
    if (args.length > 2) throw new CliError("Unexpected argument for api versions");
    if (action === "help" || action === "--help" || action === "-h") {
      writeOutput(config.outFile, VERSIONS_USAGE);
      return;
    }
    let data: Record<string, unknown>;
    let text: string;
    if (action === "list") {
      const versions = catalog.versions.map((entry) => entry.version);
      data = { versions };
      text = versions.join("\n");
    } else if (action === "current") {
      const requested = config.apiVersion ?? "latest";
      const resolved = await resolveContractVersion({
        requested,
        host: config.host,
        timeoutMs: config.timeoutMs,
        catalog,
      });
      data = {
        version: resolved.version,
        requested,
        ...(resolved.detected ? { detected: resolved.detected } : {}),
      };
      text = resolved.version;
    } else if (action === "detect") {
      const resolved = await resolveContractVersion({
        requested: "auto",
        host: config.host,
        timeoutMs: config.timeoutMs,
        catalog,
      });
      data = { detected: resolved.detected, version: resolved.version };
      text = `${resolved.detected} -> ${resolved.version}`;
    } else {
      throw new CliError(`Unknown versions action: ${action}`);
    }
    // Plain text unless a flag asks for a format: scripts capture
    // `$(langfuse-cli api versions current)` from a pipe, where `auto` means JSON.
    const mode = config.outputFlag ?? (config.outFile ? config.outputMode : undefined);
    writeOutput(config.outFile,
      mode === "json" || mode === "raw"
        ? renderSuccess(mode, `api.versions.${action}`, data, {
            profile: config.profile,
            host: config.host,
          })
        : `${text}\n`,
    );
    return;
  }
  const resolved = await resolveContractVersion({
    requested: config.apiVersion,
    host: config.host,
    timeoutMs: config.timeoutMs,
    catalog,
  });
  const contract = await loadApiContract(resolved.version);
  if (
    args.length === 0 ||
    (args[0] === "help" && args.length === 1) ||
    args[0] === "--help" ||
    args[0] === "-h"
  ) {
    printApiHelp(contract, config.outFile);
    return;
  }
  if (["schema", "__schema", "__spec"].includes(args[0])) {
    if (args.length === 2 && ["help", "--help", "-h"].includes(args[1])) {
      writeOutput(config.outFile, "Usage: langfuse-cli api schema [resource] [action] --json\n");
      return;
    }
    if (args.length > 3 || args.slice(1).some((arg) => arg.startsWith("-"))) {
      throw new CliError("Usage: langfuse-cli api schema [resource] [action] --json");
    }
    const schema = schemaOutput(contract, args[1], args[2]);
    if (config.outputMode === "table") {
      if (args[2]) printOperationHelp(operationByCommand(contract, args[1], args[2]), config.outFile);
      else if (args[1]) printResourceHelp(contract, args[1], config.outFile);
      else printApiHelp(contract, config.outFile);
    } else {
      writeOutput(config.outFile,
        renderSuccess(config.outputMode, "api.schema", schema, {
          profile: config.profile,
          host: config.host,
        }),
      );
    }
    return;
  }
  if (args[0] === "help") {
    if (args.length > 3) throw new CliError("Usage: langfuse-cli api help [resource] [action]");
    if (!args[1]) printApiHelp(contract, config.outFile);
    else if (!args[2]) printResourceHelp(contract, args[1], config.outFile);
    else printOperationHelp(operationByCommand(contract, args[1], args[2]), config.outFile);
    return;
  }
  const resource = args[0];
  if (!args[1] || args[1] === "help" || args[1] === "--help" || args[1] === "-h") {
    printResourceHelp(contract, resource, config.outFile);
    return;
  }
  const operation = operationByCommand(contract, resource, args[1]);
  if (args[2] === "help" || args[2] === "-h" || args.slice(2).includes("--help")) {
    printOperationHelp(operation, config.outFile);
    return;
  }
  assertOperationCallable(operation, contract.apiVersion, config.profile);
  const pagination = extractPaginationFlags(args.slice(2));
  assertPaginationUsage(operation, pagination, config.curl);
  if (config.dryRun && (pagination.all || pagination.maxItems !== undefined)) throw new CliError("--dry-run previews one request; omit --all and --max-items");
  const input = await parseOperationInput(operation, pagination.tokens);
  if (config.dryRun) {
    const request = prepareRequest({ host: config.host, timeoutMs: config.timeoutMs }, operation, input, false);
    const plan = {
      executed: false, apiVersion: contract.apiVersion, operationId: operation.operationId,
      method: request.method, url: request.url.href, headers: Object.fromEntries(request.headers),
      ...(request.body === undefined ? {} : {body: JSON.parse(request.body)}),
      authenticationRequired: operation.auth.required, validation: "local_contract_only",
    };
    writeOutput(config.outFile, renderSuccess(config.outputMode, "api.plan", plan));
    return;
  }
  // Credentials are resolved here, at the last possible moment, so every
  // discovery path above stays usable without a configured connection.
  const connection = await connect(config);
  const client = createApiClient({
    host: connection.host,
    publicKey: connection.publicKey,
    secretKey: connection.secretKey,
    timeoutMs: config.timeoutMs,
  });
  if (config.curl) {
    writeOutput(config.outFile,
      `${renderCurl(client.prepare(operation, input), { showSecrets: config.showSecrets })}\n`,
    );
    return;
  }
  const started = Date.now();
  const result = pagination.all
    ? await callAllPages(client, operation, input, pagination.maxItems)
    : await client.call(operation, input);
  await writeResult(
    result,
    config,
    `api.${operation.command.resource}.${operation.command.action}`,
    { elapsedMs: Date.now() - started, profile: connection.profile },
  );
}

/** Options that exist only inside a connection subcommand. */
const SUBCOMMAND_BOOLEANS = new Set(["check", "secret-key-stdin", "no-verify", "no-update-check", "migrate"]);

const PROFILE_USAGE = `Usage:
  langfuse-cli profile add <name> --host <url> --public-key <pk> [--description <text>] [--api-version <version>]
  langfuse-cli profile update <name> [--host <url>] [--public-key <pk>] [--description <text>] [--api-version <version>]
  langfuse-cli profile list
  langfuse-cli profile show [<name>]
  langfuse-cli profile use <name>
  langfuse-cli profile remove <name>

--description records what the environment is for, in one line of at most 200
characters; profile list and profile show return it, and an empty value clears it.

--api-version saves the API contract for the profile's calls: an exact or major
version, latest, or auto to detect it from the server. An --api-version flag on
an api command, or LANGFUSE_API_VERSION, still overrides it; an empty value
clears it.
`;

interface SubcommandArgs {
  values: Record<string, string>;
  booleans: Set<string>;
  positional: string[];
}

function parseSubcommandArgs(args: string[]): SubcommandArgs {
  const values: Record<string, string> = {};
  const booleans = new Set<string>();
  const positional: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const token = args[index];
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const equals = token.indexOf("=");
    const name = flagKey(equals === -1 ? token : token.slice(0, equals));
    if (booleans.has(name) || Object.hasOwn(values, name)) throw new CliError(`--${name} was specified more than once`);
    if (SUBCOMMAND_BOOLEANS.has(name)) {
      if (equals !== -1) throw new CliError(`--${name} takes no value`);
      booleans.add(name);
      continue;
    }
    const value = equals === -1 ? args[index + 1] : token.slice(equals + 1);
    if (value === undefined || (equals === -1 && value.startsWith("--"))) {
      throw new CliError(`--${name} requires a value`);
    }
    values[name] = value;
    if (equals === -1) index++;
  }
  return { values, booleans, positional };
}

function validateSubcommand(command: string, sub: SubcommandArgs): void {
  const [action] = sub.positional;
  const key = ["init", "doctor", "completion"].includes(command) ? command : `${command} ${action}`;
  // Counts include the action when it is present.
  const spec: Record<string, [number, number, ...string[]]> = {
    init: [0, 0], doctor: [0, 0, "no-update-check"], completion: [1, 1],
    "auth login": [1, 1, "secret-key-stdin", "no-verify"], "auth status": [1, 1],
    "auth check": [1, 1], "auth logout": [1, 1], "profile list": [1, 1],
    "profile add": [2, 2, "description"], "profile update": [2, 2, "description"],
    "profile show": [1, 2], "profile use": [2, 2], "profile remove": [2, 2],
    "config path": [1, 1], "config show": [1, 1], "config use": [2, 2],
    "config set": [3, 3, "migrate"], "skills status": [1, 1, "target", "dir", "check"], "skills install": [1, 1, "target", "dir"],
    "skills targets": [1, 1],
  };
  const definition = spec[key];
  if (!definition) throw new CliError(`Unknown command: ${key.trim()}`);
  const [min, max, ...options] = definition;
  if (sub.positional.length < min || sub.positional.length > max || sub.positional.some(word => !word.trim())) {
    throw new CliError(`Unexpected or missing argument for ${key}`);
  }
  for (const flag of [...Object.keys(sub.values), ...sub.booleans]) {
    if (!options.includes(flag)) throw new CliError(`--${flag} is not supported by ${key}`);
  }
}

function commandContext(
  config: RuntimeConfig,
  sub: SubcommandArgs,
): CommandContext {
  return {
    config: config.configFile,
    configurationError: config.configurationError,
    store: config.store, openStore: config.openStore,
    outputMode: config.outputMode,
    outFile: config.outFile,
    timeoutMs: config.timeoutMs,
    environment: config.environment,
    profileFlag: config.profileFlag,
    hostFlag: config.hostFlag,
    publicKeyFlag: config.publicKeyFlag,
    apiVersionFlag: config.apiVersionFlag,
    apiVersion: config.apiVersion,
    flags: sub.values,
    booleans: sub.booleans,
  };
}

function requirePositional(sub: SubcommandArgs, usage: string): string {
  const name = sub.positional[1];
  if (!name) throw new CliError(`Usage: ${usage}`, EXIT_USAGE);
  return name;
}

async function runAuth(
  config: RuntimeConfig,
  sub: SubcommandArgs,
): Promise<void> {
  const context = commandContext(config, sub);
  switch (sub.positional[0]) {
    case "login":
      return authLogin(context);
    case "status":
      return authStatus(context);
    case "check":
      return authCheck(context);
    case "logout":
      return authLogout(context);
    default:
      throw new CliError(
        "Usage: langfuse-cli auth <login|check|status|logout>",
        EXIT_USAGE,
      );
  }
}

async function runProfile(
  config: RuntimeConfig,
  sub: SubcommandArgs,
): Promise<void> {
  const context = commandContext(config, sub);
  switch (sub.positional[0]) {
    case "add":
      return profileAdd(
        context,
        requirePositional(
          sub,
          "langfuse-cli profile add <name> --host <url> --public-key <pk> [--description <text>] [--api-version <version>]",
        ),
      );
    case "update":
      return profileUpdate(
        context,
        requirePositional(
          sub,
          "langfuse-cli profile update <name> [--host <url>] [--public-key <pk>] [--description <text>] [--api-version <version>]",
        ),
      );
    case "list":
      return profileList(context);
    case "show":
      return profileShow(context, sub.positional[1]);
    case "use":
      return profileUse(
        context,
        requirePositional(sub, "langfuse-cli profile use <name>"),
      );
    case "remove":
      return profileRemove(
        context,
        requirePositional(sub, "langfuse-cli profile remove <name>"),
      );
    default:
      throw new CliError(
        "Usage: langfuse-cli profile <add|update|list|show|use|remove>",
        EXIT_USAGE,
      );
  }
}

async function runConfig(
  config: RuntimeConfig,
  sub: SubcommandArgs,
): Promise<void> {
  const context = commandContext(config, sub);
  switch (sub.positional[0]) {
    case "use":
    case "set": {
      const args = sub.positional;
      const set = args[0] === "set";
      if (set && args[1] === "credential-store") return setCredentialStore(context, args[2], sub.booleans.has("migrate"));
      if (sub.booleans.has("migrate")) throw new CliError("--migrate applies only to credential-store");
      if (set && args[1] === "language" && args.length === 3) return setLanguage(context, args[2]);
      if (args.length !== (set ? 3 : 2) || (set && args[1] !== "default-profile")) {
        throw new CliError("Usage: langfuse-cli config use NAME | config set default-profile NAME | set language en|zh", EXIT_USAGE);
      }
      return profileUse(context, args[set ? 2 : 1], set ? "config.set" : "config.use");
    }
    case "path":
      return configPath(context);
    case "show":
      return configShow(context);
    default:
      throw new CliError("Usage: langfuse-cli config <path|show|use|set>", EXIT_USAGE);
  }
}

async function runSkills(
  config: RuntimeConfig,
  sub: SubcommandArgs,
): Promise<void> {
  if (sub.positional[0] === "targets") {
    const rows = skillTargets();
    writeOutput(config.outFile, config.outputMode === "table"
      ? renderTable(["target", "directory"], rows.map(row => [row.target, row.path])) + "\n"
      : renderSuccess(config.outputMode, "skills.targets", rows));
    return;
  }
  const { target, dir } = sub.values;
  if (dir !== undefined && target !== undefined) throw new CliError("Use --dir without --target", EXIT_USAGE);
  if (sub.positional[0] === "status" || config.dryRun) {
    const results = await inspectSkills(parseSkillTarget(target), {dir, output: config.outFile});
    if (config.outputMode === "table") {
      writeOutput(config.outFile, `${renderTable(["target", "status", "installed", "bundled", "directory"], results.map((result) => [result.target, result.status, result.installedVersion ?? "unknown", result.bundledVersion, result.directory]))}\n`);
    } else writeOutput(config.outFile, renderSuccess(config.outputMode, config.dryRun ? "skills.plan" : "skills.status", results));
    if (sub.booleans.has("check") && results.some(row => row.status !== "current")) process.exitCode = 1;
    return;
  }
  const results = await installSkills(parseSkillTarget(target), {dir, output: config.outFile});
  if (config.outputMode === "table") {
    writeOutput(config.outFile,
      `${renderTable(
        ["target", "installed", "updated", "unchanged", "directory"],
        results.map((result) => [
          result.target,
          String(result.installed.length),
          String(result.updated.length),
          String(result.unchanged.length),
          result.directory,
        ]),
      )}\n`,
    );
    return;
  }
  writeOutput(config.outFile,
    renderSuccess(config.outputMode, "skills.install", results),
  );
}

export async function run(argv: string[]): Promise<void> {
  const raw = argv.slice(2);

  // Completion runs on every keypress, so it takes a deliberately short path:
  // it reads the config for profile names but never probes the credential
  // store, and it consumes the raw argv because global options must stay
  // visible to decide what the cursor is completing. Any failure yields no
  // candidates rather than an error, which would corrupt the shell's display.
  if (raw[0] === "__complete") {
    try {
      const configPath = flagValue(raw, "--config-file");
      const path = configPath ?? defaultConfigPath();
      const config = await Config.load(path).catch(() => Config.empty(path));
      process.stdout.write(
        renderCompletions(await complete(raw.slice(1), { config })),
      );
    } catch {
      process.stdout.write(renderCompletions([]));
    }
    return;
  }

  try {
    const globals = extractGlobals(raw);
    timeoutFromFlags(globals);
    if (globals.args[0] === "help") {
      globals.args.shift();
      globals.args.push("--help");
    }
    if (globals.args[0] === "skill") globals.args[0] = "skills";
    const [command, ...args] = globals.args;
    const file = globals.values["out-file"];
    if (file) checkOutputPath(file, globals.values["config-file"] ?? defaultConfigPath());
    const mode = requestedOutputMode(globals) ?? (process.stdout.isTTY && !file ? "table" : "json");
    if (globals.booleans.has("dry-run") && command !== "api" && !(command === "skills" && args[0] === "install")) throw new CliError("--dry-run requires an API operation or skills install");
    if (command !== "api" && (globals.booleans.has("curl") || globals.booleans.has("show-secrets"))) {
      throw new CliError("--curl and --show-secrets require an API operation");
    }
    if (command === "version" && !args.length) {
      writeOutput(file, mode === "table" ? `langfuse-cli ${packageJson.version}\n` : renderSuccess(mode, "version", {version: packageJson.version}));
      return;
    }
    if (["--version", "-V", "-v"].includes(command) && !args.length) {
      writeOutput(file, `${packageJson.version}\n`);
      return;
    }
    if (!command || command === "--help" || command === "-h") {
      if (args.length) throw new CliError("Unexpected argument after help");
      printHelp(file);
      return;
    }
    if (command === "get-skill") {
      throw new CliError(
        "get-skill was replaced by `langfuse-cli skills install`, which installs the bundled SKILL.md together with every references/*.md it links to.",
        EXIT_USAGE,
      );
    }
    // Connection commands parse their own options and would read --help as an
    // option that needs a value; `api` resolves its help from the contract.
    if (command !== "api" && (args.includes("--help") || args.includes("-h"))) {
      const topic = args.filter(arg => arg !== "--help" && arg !== "-h");
      const actions: Record<string, string[]> = {
        profile: ["add", "update", "list", "show", "use", "remove"],
        skills: ["show", "status", "install", "targets"], auth: ["login", "check", "logout", "status"],
        config: ["set", "show", "use", "path"], completion: ["zsh", "bash", "fish", "powershell", "elvish"],
      };
      if (topic.length && (topic.length > 1 || !actions[command]?.includes(topic[0]))) {
        throw new CliError(`Unknown help topic: ${[command, ...topic].join(" ")}`);
      }
      if (command === "profile") writeOutput(file, PROFILE_USAGE);
      else if (command === "skills") writeOutput(file, "Usage: langfuse-cli skill show | skills targets | status|install [--target NAME | --dir ROOT] (default: all; install supports --dry-run; status supports --check to exit 1 unless all current)\n");
      else if (command === "auth") writeOutput(file, "Usage: langfuse-cli auth login|status|check|logout [--profile NAME]\n");
      else if (command === "config") writeOutput(file, "Usage: langfuse-cli config path | show | use NAME | set default-profile NAME | set language en|zh | set credential-store keychain|file [--migrate]\n");
      else if (["init", "doctor", "version", "completion"].includes(command)) printHelp(file);
      else throw new CliError(`Unknown help topic: ${command}`);
      return;
    }
    if (command === "skills" && args[0] === "show") {
      if (args.length !== 1) throw new CliError("Usage: langfuse-cli skill show", EXIT_USAGE);
      writeOutput(file, await bundledMarkdown());
      return;
    }
    // Contract operations parse flags against their selected API version.
    if (command === "api") return await runApi(await runtimeConfig(globals), args);
    const sub = parseSubcommandArgs(args);
    if (command === "profile" && !sub.positional.length) sub.positional.push("list");
    validateSubcommand(command, sub);
    const config = await runtimeConfig(globals);
    switch (command) {
      case "init":
        return await init(commandContext(config, sub));
      case "doctor":
        return await doctor(commandContext(config, sub));
      case "auth":
        return await runAuth(config, sub);
      case "profile":
        return await runProfile(config, sub);
      case "config":
        return await runConfig(config, sub);
      case "skills":
        return await runSkills(config, sub);
      case "completion":
        writeOutput(file,
          renderCompletionScript(parseCompletionShell(sub.positional[0])),
        );
        return;
      default:
        throw new CliError(`Unknown command: ${command}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = error instanceof CliError ? error.exitCode : 1;
    const format = flagValue(raw, "--output");
    const human = (format === "table" || format === "text" || ((!format || format === "auto") && process.stdout.isTTY && !flagValue(raw, "--out-file")))
      && !raw.includes("--raw") && !raw.includes("--json");
    process.stderr.write((human ? message : JSON.stringify(errorEnvelope(status, message))) + "\n");
    process.exitCode = status;
  }
}

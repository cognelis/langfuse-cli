// Shell completion.
//
// The generated script is a thin bridge, exactly like cobra's: it carries no
// command table and instead calls back into `__complete` on every keypress.
// That matters here more than it would for a static command tree, because the
// command surface depends on --api-version — 68 operations on 3.50, 114 on
// 4.16 — so a script generated once would complete commands that do not exist
// on the version actually in use.
//
// Completion must never touch the network: a TAB keypress cannot wait on an
// HTTP round trip, so version detection falls back to the newest bundled
// contract instead of probing the server.
import { skillTargetLabel, skillTargetNames } from "../skill-targets";
import type { Config } from "../config";
import { CliError, EXIT_USAGE } from "../errors";
import { loadApiContract, loadContractCatalog } from "../contracts/loader";
import { timeWindow } from "../time-window";
import { chineseDescription } from "./completion-zh";
import type { ApiContract, ApiOperation } from "../contracts/types";
import {
  GLOBAL_BOOLEAN_FLAG_NAMES,
  GLOBAL_VALUE_FLAG_NAMES,
} from "../flags";

export const COMPLETION_SHELLS = ["zsh", "bash", "fish", "powershell", "elvish"] as const;
export type CompletionShell = (typeof COMPLETION_SHELLS)[number];

/** Candidate groups, so a shell can list commands apart from options. */
export type CompletionGroup = "command" | "option" | "value";

export interface CompletionItem {
  value: string;
  description: string;
  group: CompletionGroup;
}

export function parseCompletionShell(value: string | undefined): CompletionShell {
  if (value && (COMPLETION_SHELLS as readonly string[]).includes(value)) {
    return value as CompletionShell;
  }
  throw new CliError(
    `Usage: langfuse-cli completion <${COMPLETION_SHELLS.join("|")}>`,
    EXIT_USAGE,
  );
}

const command = (value: string, description: string): CompletionItem => ({
  value,
  description,
  group: "command",
});
const option = (value: string, description: string): CompletionItem => ({
  value,
  description,
  group: "option",
});
const literal = (value: string, description: string): CompletionItem => ({
  value,
  description,
  group: "value",
});

const TOP_LEVEL: CompletionItem[] = [
  command("init", "Set up a connection"),
  command("doctor", "Check connection health"),
  command("api", "Interact with the Langfuse REST API"),
  command("auth", "Manage credentials"),
  command("profile", "Manage profiles"),
  command("config", "Manage configuration"),
  command("help", "Show command help"),
  command("version", "Show the CLI version"),
  command("skill", "Manage agent Skills"),
  command("skills", "Manage agent Skills"),
  command("completion", "Generate shell completions"),
];

const SUBCOMMANDS: Record<string, CompletionItem[]> = {
  auth: [
    command("status", "Show the credential source"),
    command("login", "Save credentials"),
    command("check", "Verify credentials"),
    command("logout", "Remove saved credentials"),
  ],
  profile: [
    command("add", "Add a profile"),
    command("update", "Update a profile"),
    command("list", "List saved profiles"),
    command("show", "Show profile details"),
    command("use", "Select the current profile"),
    command("remove", "Remove a profile"),
  ],
  config: [
    command("use", "Select the current profile"),
    command("set", "Change a configuration setting"),
    command("path", "Show the configuration file path"),
    command("show", "Show configuration"),
  ],
  skills: [command("targets", "List Skill targets and directories"), command("show", "Show the bundled Skill"), command("install", "Install or update Skills"), command("status", "Check installed Skill files")],
  completion: COMPLETION_SHELLS.map((shell) =>
    literal(shell, `Generate a ${shell} completion script`),
  ),
};

/** Subcommands whose next positional argument is a profile name. */
const PROFILE_POSITIONAL = new Set(["show", "use", "remove", "update"]);

const flagDescriptions: Record<(typeof GLOBAL_VALUE_FLAG_NAMES)[number] | (typeof GLOBAL_BOOLEAN_FLAG_NAMES)[number], string> = {
  "public-key": "Set the project public key", host: "Select the Langfuse host",
  profile: "Select a profile", "config-file": "Select the configuration file",
  env: "Load environment variables from a file", "api-version": "Select a bundled API version",
  timeout: "Set the request timeout", "timeout-seconds": "Set the timeout in seconds", "out-file": "Save output to a regular file",
  output: "Select the output format", json: "Print JSON", raw: "Print only the JSON payload",
  curl: "Print the corresponding curl command", "dry-run": "Preview without executing", "show-secrets": "Include secrets in curl output",
};
const GLOBAL_FLAGS = [...GLOBAL_VALUE_FLAG_NAMES, ...GLOBAL_BOOLEAN_FLAG_NAMES].map(name => option(`--${name}`, flagDescriptions[name]));
const LOCAL_FLAGS = GLOBAL_FLAGS.filter(item => ["--output", "--json", "--raw", "--out-file", "--config-file", "--profile"].includes(item.value));

export function flagValue(words: string[], flag: string): string | undefined {
  for (let index = 0; index < words.length; index++) {
    if (words[index] === flag) return words[index + 1];
    if (words[index].startsWith(`${flag}=`)) {
      return words[index].slice(flag.length + 1);
    }
  }
  return undefined;
}

/** Words that are not options or option values, in order. */
function positionals(words: string[]): string[] {
  const valueFlags = new Set(GLOBAL_VALUE_FLAG_NAMES.map((name) => `--${name}`));
  const result: string[] = [];
  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    if (word.startsWith("--")) {
      if (valueFlags.has(word) && !word.includes("=")) index++;
      continue;
    }
    result.push(word);
  }
  return result;
}

async function contractFor(words: string[]): Promise<ApiContract | undefined> {
  const requested = flagValue(words, "--api-version");
  try {
    const catalog = await loadContractCatalog();
    // "auto" would need an HTTP probe, which completion must not do.
    const version =
      requested && requested !== "auto" && requested !== "latest"
        ? (catalog.versions.find((entry) => entry.version === requested)?.version ??
          catalog.latest)
        : catalog.latest;
    return await loadApiContract(version);
  } catch {
    return undefined;
  }
}

function resourceItems(contract: ApiContract): CompletionItem[] {
  const seen = new Map<string, number>();
  for (const operation of contract.operations) {
    const resource = operation.command.resource;
    seen.set(resource, (seen.get(resource) ?? 0) + 1);
  }
  return [...seen]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([resource, count]) =>
      command(resource, `${count} action${count === 1 ? "" : "s"}`),
    );
}

function actionItems(
  contract: ApiContract,
  resource: string,
): CompletionItem[] {
  return contract.operations
    .filter((operation) => operation.command.resource === resource)
    .sort((left, right) =>
      left.command.action.localeCompare(right.command.action),
    )
    .map((operation) =>
      command(
        operation.command.action,
        `${operation.method} ${operation.path}${operation.deprecated ? " [deprecated]" : ""}`,
      ),
    );
}

function operationFlagItems(operation: ApiOperation): CompletionItem[] {
  const items: CompletionItem[] = [];
  for (const parameter of operation.parameters) {
    if (parameter.location === "path") continue;
    items.push(
      option(
        `--${parameter.cliName}`,
        `${parameter.kind}${parameter.required ? ", required" : ""}`,
      ),
    );
  }
  for (const field of operation.requestBody?.fields ?? []) {
    items.push(
      option(
        `--${field.cliName}`,
        `body field${field.required ? ", required" : ""}`,
      ),
    );
  }
  items.push(
    option("--body-json", "lossless JSON request body"),
    option("--body-file", "read JSON body from a file or -"),
  );
  if (timeWindow(operation)) items.push(option("--since", "look back by a duration"));
  if (operation.method === "GET") {
    items.push(
      option("--all", "fetch every page"),
      option("--max-items", "cap --all"),
    );
  }
  return items;
}

export interface CompletionDeps {
  config: Config;
}

/**
 * Returns the candidates for the words typed so far. The shell filters them by
 * the partial word being typed, so everything valid at this position is
 * returned unfiltered.
 */
export async function complete(
  words: string[],
  deps: CompletionDeps,
): Promise<CompletionItem[]> {
  const items = await candidates(words, deps);
  return deps.config.language === "zh"
    ? items.map(item => ({ ...item, description: chineseDescription(item.description) }))
    : items;
}

async function candidates(words: string[], deps: CompletionDeps): Promise<CompletionItem[]> {
  const previous = words[words.length - 1];

  // A value-taking global option: complete its value, not a new command.
  if (previous === "--profile") {
    return deps.config
      .names()
      .map((name) => literal(name, deps.config.profile(name)?.host ?? ""));
  }
  if (previous === "--target") {
    return skillTargetNames.map(name => literal(name, skillTargetLabel(name)[0]));
  }
  if (previous === "--dir") return [];
  if (previous === "--output") {
    return [
      literal("auto", "Choose automatically"),
      literal("text", "Text"),
      literal("table", "Table"),
      literal("json", "JSON envelope"),
      literal("raw", "JSON payload"),
    ];
  }
  if (previous === "--api-version") {
    try {
      const catalog = await loadContractCatalog();
      return [
        literal("latest", `alias for ${catalog.latest}`),
        literal("auto", "Choose automatically"),
        ...catalog.versions.map((entry) =>
          literal(entry.version, "bundled snapshot"),
        ),
      ];
    } catch {
      return [];
    }
  }
  if (previous === "--host" || previous === "--config-file" || previous === "--out-file" || previous === "--env" || previous === "--timeout" || previous === "--timeout-seconds" || previous === "--public-key" || previous === "--max-items" || previous === "--since") {
    return [];
  }

  const parts = positionals(words);
  const [first, second, third] = parts;
  const head = first === "skill" ? "skills" : first;

  if (!head) return [...TOP_LEVEL, ...GLOBAL_FLAGS, option("--help", "Show command help"), option("--version", "Show the CLI version")];

  if (head === "api") {
    const contract = await contractFor(words);
    if (!contract) return [];
    if (!second) {
      return [
        ...resourceItems(contract),
        command("help", "Show API help"),
        command("schema", "Machine-readable command schema"),
        command("search", "Search bundled operations offline"),
        command("versions", "Bundled contract versions"),
      ];
    }
    if (second === "search") return [];
    if (second === "versions") {
      return third
        ? []
        : [
            command("list", "List bundled versions"),
            command("current", "Show the selected version"),
            command("detect", "Detect the server version"),
          ];
    }
    if (["schema", "__schema", "__spec"].includes(second)) {
      if (!third) return resourceItems(contract);
      return parts.length === 3 ? actionItems(contract, third) : [];
    }
    if (second === "help") return !third ? resourceItems(contract) : [];
    if (!third) return actionItems(contract, second);
    const operation = contract.operations.find(
      (candidate) =>
        candidate.command.resource === second &&
        candidate.command.action === third,
    );
    if (!operation) return [];
    const flags = operationFlagItems(operation);
    return [...flags, ...GLOBAL_FLAGS.filter(flag => !flags.some(item => item.value === flag.value))];
  }

  const subcommands = SUBCOMMANDS[head];
  if (subcommands) {
    if (!second) return subcommands;
    // `profile show|use|remove|update <name>` takes a profile name.
    if (head === "config" && second === "set" && !third) return [literal("default-profile", "Default profile"), literal("language", "Completion language"), literal("credential-store", "Credential store")];
    if (head === "config" && second === "set" && third === "credential-store") {
      if (parts.length === 3) return [
        literal("keychain", "System keychain"),
        ...(process.platform === "darwin" ? [literal("security", "macOS keychain via security")] : []),
        literal("file", "Private local file"),
      ];
      return [option("--migrate", "Migrate stored credentials"), ...LOCAL_FLAGS];
    }
    if (head === "config" && second === "set" && third === "language" && parts.length === 3) return [literal("en", "English"), literal("zh", "Chinese")];
    if (head === "config" && ((second === "use" && !third) || (second === "set" && third === "default-profile" && parts.length === 3))) {
      return deps.config.names().map(name => literal(name, "Saved profile"));
    }
    if (head === "profile" && !third && PROFILE_POSITIONAL.has(second)) {
      return deps.config
        .names()
        .map((name) => literal(name, deps.config.profile(name)?.host ?? ""));
    }
    if (head === "skills" && (second === "install" || second === "status")) {
      return [option("--target", "Select an agent"), option("--dir", "Choose a skills root directory"),
        second === "install" ? option("--dry-run", "Preview without executing") : option("--check", "Exit 1 unless all Skills match"), ...LOCAL_FLAGS];
    }
    if (head === "auth" && second === "login") {
      return [
        option("--secret-key-stdin", "read the secret from stdin"),
        option("--no-verify", "Skip connection verification"),
        option("--public-key", "set the profile's public key"), ...LOCAL_FLAGS,
      ];
    }
    return subcommands.some(item => item.value === second) && head !== "completion" ? LOCAL_FLAGS : [];
  }

  if (head === "doctor") return [...GLOBAL_FLAGS, option("--no-update-check", "Skip the update check")];
  if (head === "init") return GLOBAL_FLAGS;
  return [];
}

/**
 * Serializes candidates for the shell bridge: value TAB description TAB group.
 *
 * The group is what lets zsh list commands and options as separate blocks;
 * without it every candidate lands in one alphabetical column and `--json`
 * sorts in among the subcommands.
 */
export function renderCompletions(items: CompletionItem[]): string {
  const lines = items.map(
    (item) =>
      `${item.value}\t${item.description.replace(/\s+/g, " ")}\t${item.group}`,
  );
  // Trailing directive line, mirroring cobra: 4 = do not fall back to files.
  return `${[...lines, ":4"].join("\n")}\n`;
}

export function renderCompletionScript(shell: CompletionShell): string {
  if (shell === "zsh") return ZSH_SCRIPT;
  if (shell === "bash") return BASH_SCRIPT;
  if (shell === "powershell") return POWERSHELL_SCRIPT;
  if (shell === "elvish") return ELVISH_SCRIPT;
  return FISH_SCRIPT;
}

const ZSH_SCRIPT = `#compdef langfuse-cli
# zsh completion for langfuse-cli.
#
# Install: write it to any directory on $fpath, then restart zsh.
#   langfuse-cli completion zsh > ~/.zsh/completions/_langfuse-cli
#   exec zsh
#
# If that directory is new, add it to $fpath before compinit runs:
#   fpath=(~/.zsh/completions $fpath)
#
# The script holds no command table: it asks the CLI on every keypress, so it
# stays correct across upgrades, --api-version changes and profile edits.
#
# Candidates arrive as "value<TAB>description<TAB>group" and are offered as
# separate blocks, so subcommands are not listed alphabetically among options.
zstyle ':completion:*:*:langfuse-cli:*' list-grouped no
zstyle ':completion:*:*:langfuse-cli:*' verbose yes
zstyle ':completion:*:*:langfuse-cli:*' file-list all

_langfuse-cli() {
  local -a subcommands options literals
  local line value description group output

  local -a prior
  prior=("\${(@)words[2,CURRENT-1]}")
  if [[ "$PREFIX" == --*=* ]]; then
    prior+=("\${PREFIX%%=*}")
    compset -P '*='
  fi
  case "$prior[-1]" in
    --dir) _files -/; return ;;
    --out-file|--config-file|--body-file|--env) _files; return ;;
  esac
  output="$(command langfuse-cli __complete "\${prior[@]}" 2>/dev/null)" || return 1

  for line in \${(f)output}; do
    [[ "$line" == ':'* ]] && continue
    value="\${line%%$'\\t'*}"
    line="\${line#*$'\\t'}"
    description="\${line%%$'\\t'*}"
    group="\${line##*$'\\t'}"
    # _describe takes "value:description"; a literal colon must be escaped.
    description="\${description//:/\\\\:}"
    case "$group" in
      command) subcommands+=("\${value}:\${description}") ;;
      option)  options+=("\${value}:\${description}") ;;
      *)       literals+=("\${value}:\${description}") ;;
    esac
  done

  local ret=1
  (( \${#subcommands} )) && { _describe -t commands 'command' subcommands -l && ret=0 }
  (( \${#literals} ))    && { _describe -t values 'value' literals -l && ret=0 }
  (( \${#options} ))     && { _describe -t options 'option' options -l && ret=0 }
  return ret
}

if [[ "$funcstack[1]" == _langfuse-cli ]]; then
  _langfuse-cli "$@"
else
  compdef _langfuse-cli langfuse-cli
fi
`;

const BASH_SCRIPT = `# bash completion for langfuse-cli.
#
# Install:
#   langfuse-cli completion bash > /usr/local/etc/bash_completion.d/langfuse-cli
#   # or: langfuse-cli completion bash > ~/.langfuse-cli-completion.bash
#   #     echo 'source ~/.langfuse-cli-completion.bash' >> ~/.bashrc
_langfuse-cli() {
  local output line current
  COMPREPLY=()

  current="\${COMP_WORDS[COMP_CWORD]}"
  output="$(langfuse-cli __complete "\${COMP_WORDS[@]:1:COMP_CWORD-1}" 2>/dev/null)" || return

  while IFS= read -r line; do
    [[ "$line" == ':'* ]] && continue
    line="\${line%%$'\\t'*}"
    if [[ -n "$line" && "$line" == "$current"* ]]; then COMPREPLY+=("$line"); fi
  done <<< "$output"
}

complete -F _langfuse-cli langfuse-cli
`;

const FISH_SCRIPT = `# fish completion for langfuse-cli.
#
# Install:
#   langfuse-cli completion fish > ~/.config/fish/completions/langfuse-cli.fish
function __langfuse_cli_complete
    set -l tokens (commandline -opc)
    # fish renders "value<TAB>description" natively.
    langfuse-cli __complete $tokens[2..-1] 2>/dev/null \\
        | string match -r -v '^:' \\
        | string replace -r '\\t[^\\t]*$' ''
end

complete -c langfuse-cli -f -a '(__langfuse_cli_complete)'
`;

const POWERSHELL_SCRIPT = `# Load in PowerShell 7.3+.
Register-ArgumentCompleter -Native -CommandName 'langfuse-cli' -ScriptBlock {
    param($wordToComplete, $commandAst, $cursorPosition)
    $prior = @(foreach ($element in $commandAst.CommandElements | Select-Object -Skip 1) {
        if ($element.Extent.EndOffset -ge $cursorPosition) { break }
        if ($element -is [System.Management.Automation.Language.StringConstantExpressionAst]) { $element.Value }
        else { $element.Extent.Text }
    })
    & langfuse-cli __complete @prior | ForEach-Object {
        if ($_.StartsWith(':')) { return }
        $candidate = ($_ -split [char]9)[0]
        if ($candidate -and $candidate.StartsWith($wordToComplete, [StringComparison]::OrdinalIgnoreCase)) {
            [System.Management.Automation.CompletionResult]::new($candidate, $candidate, 'ParameterValue', $candidate)
        }
    }
}
`;

const ELVISH_SCRIPT = `use str
set edit:completion:arg-completer[langfuse-cli] = {|@words|
    var prior = $words[1..-1]
    langfuse-cli __complete $@prior | each {|line|
        if (not (str:has-prefix $line ':')) {
            var fields = [(str:split "\\t" $line)]
            if (str:has-prefix $fields[0] $words[-1]) { put $fields[0] }
        }
    }
}
`;

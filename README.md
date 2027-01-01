# langfuse-cli

**English** · [简体中文](README.zh-CN.md)

Use `langfuse-cli` to work with [Langfuse](https://langfuse.com) prompts, observations, datasets, and scores from your terminal or CI. Named profiles keep projects separate. Interactive commands show tables, and scripts can consume JSON.

The repository also ships one Agent Skill and plugin manifests, so Codex and Claude Code can use the CLI without inventing commands or handling credentials.

[Install](#install) · [Authenticate](#authenticate) · [Query Langfuse](#query-langfuse) · [Shell completion](#shell-completion) · [Offline API request plans](#offline-api-request-plans)

## Quick start

On macOS and Linux, install with [Homebrew](https://github.com/cognelis/homebrew-tools) to include Bash, Zsh and Fish completions.

```sh
brew install cognelis/tools/langfuse-cli
langfuse-cli --version
```

Alternatively, install with npm using Node.js 20 or later.

```sh
npm install -g @cognelis/langfuse-cli
langfuse-cli --version
```

Before connecting, you can [generate an offline request plan](#offline-preview-and-file-output) without a profile or credentials.

Enter the Langfuse host and project keys when prompted. After the connection check succeeds, list up to five prompts in that project.

```sh
langfuse-cli init
langfuse-cli doctor --json
langfuse-cli api prompts list --limit 5
```

## Everyday CLI commands

| Task | Commands |
|---|---|
| Get help or the version | `help`, `help profile`, `version`, `--version` |
| Set up and diagnose | `init`, `doctor` |
| Manage a profile | `profile add/update/list/show/use/remove` |
| Check authentication | `auth status` inspects local settings. `auth check` verifies identity with the service. Use `auth login/logout` to manage the saved credential. |
| Inspect configuration | `config path`, `config show`, `config use NAME`, `config set` (settings vary by CLI) |
| Read or maintain the Agent Skill | `skill show` prints bundled Markdown. `skill status/install --target NAME` inspects or refreshes installed copies. The plural `skills` works too. |

Prefix each command with `langfuse-cli`. For example, `langfuse-cli skill show` works before login. Use `langfuse-cli profile list --output json` in a script and `langfuse-cli completion zsh` for shell completion.

Use `langfuse-cli config set default-profile NAME` to select a saved profile.

### Scripting quick reference

| Command | Result to read |
| --- | --- |
| `langfuse-cli --version` | Bare package version. |
| `langfuse-cli version --json` | Package version in `.data.version`. |
| `langfuse-cli profile list --json`, `langfuse-cli config show --json` | An empty configuration returns `.data.current` as `null` and `.data.profiles` as `[]`. |
| `langfuse-cli skills status --json` | Read `.data[].status` for each installation. A `missing` entry can accompany exit code 0 when inspection succeeds. |

## Install

Node.js 20+ or Bun. Development, CI and npm packaging use Node.js 26 (see `.node-version`). The CLI has zero runtime dependencies. To install from a checkout:

```sh
bun install
bun run build
npm i -g .
```

The binary is named `langfuse-cli`. The package is scoped because the bare
`langfuse-cli` name belongs to [upstream](https://github.com/langfuse/langfuse-cli).

### Single-file executable

An `npm i -g` install ties the CLI to the Node version it was installed under.
Every [release](https://github.com/cognelis/langfuse-cli/releases) also carries
a standalone executable with no Node dependency and all six API contracts
embedded, for macOS, Linux and Windows on both x86-64 and arm64:

```sh
# pick the asset for your platform: langfuse-cli-{darwin,linux}-{arm64,amd64}
# or langfuse-cli-windows-{arm64,amd64}.exe
curl -fLO https://github.com/cognelis/langfuse-cli/releases/latest/download/langfuse-cli-darwin-arm64
curl -fLO https://github.com/cognelis/langfuse-cli/releases/latest/download/checksums.txt
```

Each asset is built and started on a runner of its own platform before the
release is published, and `checksums.txt` in the same release verifies a
download:

```sh
shasum -a 256 --ignore-missing -c checksums.txt &&
  chmod +x langfuse-cli-darwin-arm64 && ./langfuse-cli-darwin-arm64 --version
```

Or build it from a checkout:

```sh
bun run compile              # writes dist/langfuse-cli
bun run compile ~/bin/langfuse-cli
bun run compile ./langfuse-cli --target bun-linux-arm64   # cross-compile
```

The contracts have to be embedded rather than read from disk: a compiled binary
has no `dist/contracts/` beside it, and Bun's bundler cannot see a runtime
`readFile(new URL(...))`. They are carried as unparsed strings and parsed on
demand, so startup does not pay for six snapshots. The result is ~60 MB (Bun
bundles its runtime) and starts in about 10 ms once the page cache is warm.

## Authenticate

For a workstation, start the guided setup. It creates or repairs a profile, masks the secret key while typing, verifies the connection before saving, stores the key in the operating-system credential store, activates the profile, and offers Skill installation for Codex, Claude, both, or neither. A failed verification can be retried with the same settings or edited before saving.

```sh
langfuse-cli init
```

The setup is deliberately terminal-only and never starts implicitly. If input or output is redirected it exits without changing anything and prints the equivalent non-interactive commands.

For CI and short-lived shells, use environment variables. Keep the secret in the CI provider's secret store and disable shell tracing.

```sh
set +x
export LANGFUSE_HOST="https://cloud.langfuse.com"
export LANGFUSE_PUBLIC_KEY="pk-lf-..."
export LANGFUSE_SECRET_KEY="...from a secret store..."
langfuse-cli doctor --json
```

New profile names start with a letter or digit and accept up to 64 ASCII letters, digits, periods, underscores or hyphens. Adding a profile leaves the current selection alone. Removing the active profile clears the selection. Use `profile use NAME` to choose an environment explicitly. Previously saved names remain usable.

For scripts that intentionally persist a profile, profiles store only the host and the public key. The secret key is verified before it is stored in the keyring.

```sh
langfuse-cli profile add production --host https://langfuse.example.com --public-key pk-lf-... --description "Production traces"
langfuse-cli profile use production
printf '%s' "$LANGFUSE_SECRET_KEY" | langfuse-cli auth login --secret-key-stdin
langfuse-cli doctor --json
```

Running `langfuse-cli auth login` without `--secret-key-stdin` opens a masked prompt. Use `--no-verify` only for an intentional offline setup; the result records a warning. **There is intentionally no `--secret-key` flag**, so the secret never enters shell history or process listings. `config show` and `profile list` read only public settings. `profile show` also checks whether a secret exists.

Keep test and production instances in separate profiles. Select one for a single command with `--profile`, or change the default with `profile use`:

```sh
langfuse-cli --profile test init
langfuse-cli --profile prod init
langfuse-cli profile use test
langfuse-cli --profile prod profile show
langfuse-cli --profile prod api projects list
```

Connections resolve in this order: `--host`, then `--profile`, then `LANGFUSE_HOST` (or `LANGFUSE_BASE_URL`), then the default profile. `LANGFUSE_SECRET_KEY` overrides the selected profile's stored key; unset it to use that profile's credential. Because `--host` and `LANGFUSE_HOST` name an address directly, they take their credentials from the environment — a stray profile can never silently supply a key for an address you typed by hand.

Host URLs may include a reverse-proxy path, but must not contain user information, a query, or a fragment. This applies to flags, environment hosts, and saved profiles. If an older profile contains such a URL, edit the config file named in the error to remove those components; keep credentials in `auth login` or the supported key environment variables. Invalid URLs are rejected without echoing their contents or rewriting the config.

Changing an instance address with `profile update <name> --host <url>` clears the saved secret key before saving the new address, and tells you to authenticate again. An equivalent normalized URL preserves the key. If the credential store cannot clear the old key, the address is left unchanged.

`profile add` and `profile update` accept `--description` to record what an environment is for; `profile list` and `profile show` return it. A description is trimmed and must be one line of at most 200 characters, `--description ""` clears it, and changing only the description keeps the saved secret key. The bundled skill chooses a profile by its name and description: it uses a profile the user names, uses a production profile only when the request names production, matches the request against `profile list`, asks the user when several profiles or none could match one project, answers a question about a whole environment from each of its profiles, and otherwise keeps the environment already in use or the default profile.

`profile add` and `profile update` also accept `--api-version` to save the API contract a profile's calls use: an exact or major version, `latest`, or `auto` to detect it from the server, which suits a self-hosted v3 deployment (`profile update selfhosted --api-version auto`). The version resolves from `--api-version`, then `LANGFUSE_API_VERSION`, then the saved version of the profile the connection comes from, then the newest bundled contract. `--api-version ""` clears it, and a version that no bundled contract matches is rejected when saved.

### Where the secret actually goes

| Platform | Backend | Command used |
|---|---|---|
| macOS | login keychain | `security` |
| Linux | Freedesktop secret service | `secret-tool` |
| Windows | DPAPI, per-user encryption | `powershell` |
| fallback | `credentials.json`, mode 0600 | — |

On macOS, `langfuse-cli config set credential-store security --migrate` explicitly selects `/usr/bin/security`. The macOS `keychain` backend uses the same tool. Switching between them with `--migrate` preserves the same items and reports zero copies. Credentials stored in files are copied and verified. Without `--migrate`, existing profiles keep their saved backend. Neither explicit system option falls back to a plaintext file. Test access in a terminal before scheduling unattended work.

For secrets that exceed the macOS `security` command buffer, the CLI uses `/usr/bin/osascript` to write directly to the same Keychain through Security.framework. macOS may ask you to approve access.

Set the default for new credentials with `langfuse-cli config set credential-store keychain` or `langfuse-cli config set credential-store file`. File storage uses private 0600 plaintext files and requires interactive confirmation when selected. Existing profiles continue reading their saved backend until `auth login` or `init` replaces the key. A replacement is saved to the effective default (including an environment override), and the old entry is cleared after commit. Add `--migrate` to copy and verify credentials across all profiles, switch their references together and remove the old entries. The receipt includes `credentialStore` and the number `migrated`. Inspect the preference with `config show`.

`LANGFUSE_CREDENTIAL_STORE=security` (macOS), `LANGFUSE_CREDENTIAL_STORE=system` (or `keychain`) and `LANGFUSE_CREDENTIAL_STORE=file` still override the default backend for new credentials in the current process. With no explicit preference the CLI detects the system store and falls back to the private file when the platform tool is unavailable. Profile references continue to select the store containing each saved key.

The default config retains its original keychain accounts. Other config paths use distinct accounts. A file named `config.json` uses its directory's `credentials.json`; other filenames use `<filename>.credentials.json`. If an older custom config used an unscoped keychain entry or a shared legacy credential file, run `langfuse-cli --config-file PATH auth login --profile NAME` once for each affected profile when upgrading to 4.0.0. The old credentials stay in place.

## Diagnose a connection

Run the read-only diagnostic before remote automation or when a connection fails:

```sh
langfuse-cli doctor --json
```

It checks the CLI version, connection configuration, credential availability, API connectivity, and authentication **in that order** — nothing downstream is meaningful until the step before it passes. A completed run without `--out-file` writes its ordered `pass`/`fail`/`skipped` report to stdout, then exits with the code matching the first failure, so scripts should capture stdout before testing the status.

A last `contract` check compares the server version from that same health probe with the API contract in use. When `--api-version auto` would pick a different contract — a self-hosted Langfuse 3.162.0 against the bundled 4.16.0, for example — its message names both versions and the fix: `langfuse-cli profile update <profile> --api-version auto`, or `--api-version auto` / `LANGFUSE_API_VERSION=auto` without a profile. It is advice, so the check passes and never changes `healthy` or the exit code:

```text
contract        pass    API contract 4.16.0 does not fit Langfuse 3.162.0 (auto picks 3.150.0): run `langfuse-cli profile update selfhosted --api-version auto`
```

On a failed check, `doctor --no-update-check --json --out-file report.json` preserves the previous file and still prints the diagnostic report to stdout. Check the exit code and read `.data.healthy` and `.data.checks`.

## Query Langfuse

```sh
# Discover resources
langfuse-cli api help
langfuse-cli api prompts help         # or: api prompts --help
langfuse-cli api prompts create help  # or: api prompts create --help
langfuse-cli api schema --json        # machine-readable discovery

# Prompts
langfuse-cli api prompts list
langfuse-cli api prompts get my-prompt
langfuse-cli api prompts create --type text --name my-prompt --prompt 'Hello {{name}}'
langfuse-cli api prompts create --type chat --name support \
  --prompt '{"role":"system","content":"be nice"}' \
  --prompt '{"role":"user","content":"{{question}}"}'

# Observations, traces, datasets, scores
langfuse-cli api observations list --limit 10
# Freeze a window across all pages. Use --to-start-time to anchor a past incident.
langfuse-cli api observations list --since 30m --all --max-items 500
langfuse-cli api prompts list --since 7d --to-updated-at 2026-01-08T00:00:00Z
# Set TRACE_ID to a trace ID from this project.
langfuse-cli api observations list --trace-id "$TRACE_ID"
langfuse-cli api observations list --is-root-observation   # booleans: --flag, --flag=false or --no-flag
langfuse-cli api datasets list
langfuse-cli api dataset-items list --dataset-name my-dataset
langfuse-cli api scores list --limit 20

# Fetch every page of a paginated list (page- and cursor-based), max 1000 items
langfuse-cli api observations list --all
langfuse-cli api observations list --limit 100 --all --max-items 5000 --json  # Check .data.meta.truncated for a partial result.

# Preview the request without sending it
langfuse-cli api observations list --limit 5 --curl

# Pin an API snapshot for an older self-hosted deployment
langfuse-cli --api-version 3 api traces list
langfuse-cli --api-version 3.150.0 api traces list
langfuse-cli --api-version auto api prompts list   # detect via /api/public/health
langfuse-cli profile update selfhosted --api-version auto   # or save it with the profile

# Bundled snapshots, the one in use, and what auto picks for the server
langfuse-cli api versions list
langfuse-cli api versions current --json   # data: {"version":"4.16.0","requested":"latest"}
langfuse-cli api versions detect           # 3.162.0 -> 3.150.0
```

Action help prints every option's full description, wrapped to the terminal width (100 columns when stdout is not a terminal) with continuation lines under the description column; long ones such as `--filter` document their columns and examples in full.

`api versions list|current|detect` print plain text — one version per line, the resolved version, `<server> -> <contract>` — even in a pipe, so `$(langfuse-cli api versions current)` keeps working. With `--json` or `--raw` they emit `{"versions": [...]}`, `{"version", "requested"}` (plus `"detected"` under `auto`) and `{"detected", "version"}` in the usual envelope or as the bare payload.

OpenAPI tags and explicit route versions remain accepted aliases, for example `scores-v3 list` for the canonical `scores list`. Verbose OpenAPI `operationId` values remain available in `api schema --json` but are never required as CLI commands.

`--body-json` and `--body-file` provide a lossless input path for nested objects, arrays, unions, and free-form JSON. Simple request-body fields also get generated kebab-case flags (for example `--object-id` for the `objectId` field), consistent with query-parameter flags; wire names are never affected.

Union bodies with a discriminator (for example prompt create's chat vs. text variants) support field flags directly: the discriminator flag selects the variant and the CLI validates against that variant's schema — `langfuse-cli api help <resource> <action>` shows the per-variant fields. Unions without a clean discriminator stay `--body-json`-only rather than guessing.

## Command groups

```text
init
doctor
api <resource> <action>
auth login|check|logout
profile add|update|list|show|use|remove
config path|show
skills targets
skills install [--target NAME | --dir ROOT] [--dry-run]
skills status [--target NAME | --dir ROOT] [--check]
completion zsh|bash|fish|powershell|elvish
```

## Output contract

When reviewing an API command, append `--help` to its operation arguments to see the accepted inputs without reading its body file. Use a fixed bundled API version for offline discovery.

Successful JSON output has a stable versioned envelope:

```json
{
  "schemaVersion": "1",
  "command": "api.projects.list",
  "data": {},
  "meta": {
    "status": 200,
    "profile": "prod",
    "host": "https://langfuse.example.com",
    "elapsedMs": 72
  }
}
```

Format selection follows `--output`:

| value | behaviour |
|---|---|
| `auto` (default) | a table on a terminal, the JSON envelope everywhere else |
| `table` | human-readable columns |
| `json` | the versioned envelope (same as `--json`) |
| `raw` | the payload only, no envelope (same as `--raw`) |

A human sees columns and a pipeline receives parseable output, neither having to
pass a flag:

```console
$ langfuse-cli profile list
current  name  host                                public key
-------  ----  ----------------------------------  ------------
         prod  https://langfuse.example.com        pk-lf-prod
*        test  https://langfuse-test.example.com   pk-lf-test
Profile: test

$ langfuse-cli profile list | jq -r '.data.profiles[].name'
prod
test
```

Table output matches signoz-cli: a header over a dashed rule, columns sized to
their widest cell, `key: value` blocks with aligned colons, and the trailing
`Profile:` line on stderr so stdout stays clean even when a table is piped.

Diagnostics and warnings go to stderr; stdout stays clean for pipelines. The single exception is `doctor`, whose report *is* the result and so is written to stdout even when it exits nonzero. On success, `--out-file <path>` atomically exports the selected output and leaves stdout empty. The default file format is the JSON envelope. Use `--raw` for the bare payload and `--output text` for a table. Completion scripts and Skill Markdown stay plain text. JSON errors on stderr include `schemaVersion` and `error.code/message`.

Use `--timeout-seconds 30` for a 30-second request timeout. Existing `--timeout 30000` continues to use milliseconds.

## Exit codes

| Code | Meaning |
| ---: | --- |
| 0 | Successful API response or local command |
| 1 | Unexpected internal failure |
| 2 | Invalid command or input (usage); no request sent |
| 3 | Missing or invalid configuration/credentials; no request sent |
| 4 | Network, DNS, TLS, timeout, or unusable version-detection/pagination response |
| 5 | HTTP request rejected. In JSON mode stdout is empty and stderr contains `error.code` and the HTTP status in `error.message`. The CLI omits the server response body. |
| 6 | Local file or bundled-contract failure |

## Install the agent skill

The default installs to the shared `~/.agents/skills/` directory and Claude Code’s `~/.claude/skills/`. Both `all` and `both` select just these two destinations. Set `CLAUDE_CONFIG_DIR` to use its `skills/` subdirectory for Claude. The `skill` alias also works.

```sh
langfuse-cli skills targets
langfuse-cli skills install --target agents --dry-run
langfuse-cli skills install --target agents
langfuse-cli skills install --target trae-cn
langfuse-cli skills install --dir "$PWD/.agents/skills"
langfuse-cli skills status --dir "$PWD/.agents/skills" --check --json
```

Use `--check` in CI. It exits 0 when every selected Skill is `current`, or 1 with the full report if any is missing, different or unreadable. Without this flag, a completed inspection still exits 0. Save status, install and preview reports separately from managed files.

- `agents`, `codex`, `cursor`, `gemini`, `copilot`, `opencode`, `kimi` and `qwen` share a directory. Other local agents that read this directory can see the same files. `skills targets` lists names and resolved roots without probing for installed clients.
- `claude`, `antigravity`, `trae`, `trae-cn`, `codebuddy`, `hermes`, `qoder` and `windsurf` use dedicated directories. Select them individually when needed to avoid duplicate discovery.
- `--dir ROOT` writes only to `<skill-name>/` under that root. Relative paths work. Omit `--target` and pass the same root again to check or refresh it.
- `skills install --dry-run` compares files without installing them. Its JSON command is `skills.plan`. Review differences before dropping `--dry-run`. Installation replaces edited managed files and preserves extra files. Reload the agent afterward. `current` means the files match the bundle.

The bundle records its CLI version in `metadata.cli-version`. Older copies with a top-level `version` remain readable.

Read the bundled guide offline with `langfuse-cli skills show`.

### Inspect Skill installations

```sh
langfuse-cli skills status --target codex --output json
langfuse-cli skills status --target claude --output json
```

`--target all` is the default. This read-only, offline command inspects the same
managed global installation locations as `skills install`, honoring
`CLAUDE_CONFIG_DIR`, and works without valid connection configuration. It does
not call the service, open the credential store, create directories, or change
files.

Each result includes `bundledVersion`, `installedVersion` (null when unknown),
`changedFiles`, `missingFiles`, and `unreadableFiles`. Status is `current` when
all managed bytes match, `missing` when SKILL.md is absent, `unreadable` when a
managed path cannot be read as a regular file, and `different` for other changes
or missing references. Even same-version edits are detected. Unmanaged files
are outside this comparison and remain untouched.

Without `--check`, exit 0 means inspection completed. Scripts can inspect the result statuses.
Review local customizations before an intended `skills install`, verify status
again afterward, then reload the agent context. File alignment does not prove
that the running agent loaded the new Skill. Doctor remains the connection and
version overview; this command provides per-file installation detail.

### Install for your agent

```sh
# Install for both Codex and Claude Code (default)
langfuse-cli skills install
# Only one agent
langfuse-cli skills install --target codex
langfuse-cli skills install --target claude
```

The skill ships **inside the package**, so installation needs no network access, no host, and no credentials. It installs `SKILL.md` together with every `references/*.md` the skill links to — printing only the top-level file, as the removed `get-skill` command did, left those links dangling. The operation is idempotent: rerunning updates managed files, reports `unchanged` when nothing differs, and preserves unrelated files in the target directory.

Targets are `~/.agents/skills/langfuse` for Codex and `$CLAUDE_CONFIG_DIR/skills/langfuse` (default `~/.claude/skills/langfuse`) for Claude Code.

### Advanced: plugin lifecycle alternatives

The same skill directory is packaged for both agents at `plugins/langfuse-cli/skills/langfuse`. Use the plugin lifecycle instead when you want the repository marketplace installation.

For Claude Code:

```text
/plugin marketplace add /absolute/path/to/langfuse-cli
/plugin install langfuse-cli@langfuse-cli
```

For Codex:

```sh
codex plugin marketplace add /absolute/path/to/langfuse-cli
```

The Claude Code manifest is `plugins/langfuse-cli/.claude-plugin/plugin.json`; the Codex manifest is `plugins/langfuse-cli/.codex-plugin/plugin.json`.

## Shell completion

To keep zsh completion across sessions, save the generated function in a user-owned directory:

```zsh
mkdir -p ~/.zsh/completions && langfuse-cli completion zsh --out-file ~/.zsh/completions/_langfuse-cli
```

If this directory is new to your `fpath`, add this line to `${ZDOTDIR:-$HOME}/.zshrc` before the existing `compinit` call or the framework that runs it:

```zsh
fpath=(~/.zsh/completions $fpath)
```

If your startup file does not initialize completion yet, add `autoload -Uz compinit && compinit` immediately after that line. Open a new zsh, type `langfuse-cli profile li` and press Tab to complete `list`. If a cached setup misses the new function, run `autoload -Uz compinit && compinit` once in that shell. Regenerate the file after upgrading the CLI.

For the current zsh session only, run `autoload -Uz compinit && compinit`, then `source <(langfuse-cli completion zsh)`. The CLI also generates completion for bash, fish, powershell and elvish.

Completion descriptions default to English. Choose English or Chinese during `langfuse-cli init`, or run `langfuse-cli config set language zh` later. Use `en` to switch back and `langfuse-cli config show` to see the setting. The language applies to all profiles in this CLI.

```sh
# bash
langfuse-cli completion bash > /usr/local/etc/bash_completion.d/langfuse-cli

# fish
langfuse-cli completion fish > ~/.config/fish/completions/langfuse-cli.fish
```

Completion covers commands, subcommands, global options, profile names, API
resources, their actions, and each action's own parameters:

```text
langfuse-cli <TAB>                     init doctor api auth profile config skills completion
langfuse-cli --profile <TAB>           test  prod                    (from your config)
langfuse-cli api <TAB>                 prompts traces observations datasets scores ...
langfuse-cli api prompts <TAB>         create delete get list update-version
langfuse-cli api prompts list --<TAB>  --name --label --tag --page --limit --all ...
```

Candidates are grouped, so subcommands are listed as their own block instead of
sorting alphabetically among the options — `--json` no longer lands between
`init` and `profile`. The wire format is `value<TAB>description<TAB>group`, and
the zsh script offers each group through a separate `_describe` call.

The generated script contains no command table. It calls back into a hidden
`__complete` command on every keypress, which is what keeps it correct when the
CLI is upgraded, when profiles change, and — the reason a static script would
be wrong here — when `--api-version` changes the command surface: 3.50 exposes
22 resources, 4.16 exposes 37. Completion never performs network I/O, so
`--api-version auto` falls back to the newest bundled contract rather than
probing the server.

The callback reads the config for profile names but never opens the credential
store, and any failure yields no candidates instead of an error, so a broken
config cannot corrupt the shell's display.

## Relationship to upstream

This is a fork of [`langfuse/langfuse-cli`](https://github.com/langfuse/langfuse-cli), maintained as a companion to `signoz-cli` with the same operational contract: keyring-backed credentials, named profiles, an ordered `doctor`, a versioned JSON envelope, stable exit codes, and a bundled agent skill. It diverges from upstream deliberately:

- `--secret-key` was removed; use `auth login` or `LANGFUSE_SECRET_KEY`.
- Use `--out-file <path>` to write the response to a file.
- `--json` now emits the versioned envelope rather than `{status, headers, body}`.
- `get-skill` became `skills install`.
- `completion zsh|bash|fish|powershell|elvish` was added, backed by a `__complete` callback.
- `bun run compile` produces a standalone executable with the contracts embedded.
- `--output` selects the format (`auto|table|json|raw`) instead of naming a file,
  and human-readable output is rendered as tables aligned with signoz-cli.

The multi-version OpenAPI contract system and the conformance suite are inherited from upstream unchanged.

## API Reference

See the full [Langfuse API Reference](https://api.reference.langfuse.com/).

## Contributing

The CLI is implemented in TypeScript and runs on Node.js 20+ or Bun. It has zero external runtime dependencies and never parses OpenAPI during invocation.

See [MAINTENANCE.md](MAINTENANCE.md) for build, API snapshot, testing, and release workflows. The version-pinned black-box suite is documented separately in [`conformance/README.md`](conformance/README.md).

Doctor still prints its report if the config file is unreadable or invalid, marks configuration failed, and skips service probes. Package/Skill diagnostics remain independent. Use `config path` to locate the file without parsing it; regular commands still refuse invalid configuration, and no repair is performed automatically.

### Doctor version checks

Doctor appends `package` and `skill` checks without changing the existing report
layout, connection health, or exit codes. The package check compares the running
CLI with the latest stable `cognelis/langfuse-cli` GitHub release, with a five-second
limit (or the command timeout if shorter). `doctor --no-update-check` skips
that request; offline, malformed, oversized, or unavailable release responses
are reported as skipped. No service credentials are sent to the release API.

The Skill check compares the bundled version with installed Codex/Agents and
Claude copies in global and current-project skill directories, honoring
`CLAUDE_CONFIG_DIR`. `LANGFUSE_CLI_SKILL` carries the version actually loaded
by the agent; without it, installed files do not prove the agent loaded them.
Messages distinguish current, outdated, unknown, not installed, installed but
not loaded, and reload-required states. Refresh with `langfuse-cli skills install`
and reload the agent context after upgrading. Legacy Skills without a version
are reported as unknown; reinstall them to establish version alignment.

`LANGFUSE_CLI_RELEASE_API` can select a trusted GitHub-compatible release
metadata mirror (JSON with `tag_name`). It is independent of service profiles.

## Contributors

Maintained by **dnvyrn**, with Codex and Claude available as AI collaborators. Actual participation is recorded per commit. See [Contributors](https://github.com/cognelis/langfuse-cli/blob/main/CONTRIBUTORS.md) and the [commit policy](https://github.com/cognelis/langfuse-cli/blob/main/docs/commit-conventions.md).

For the informational `package` and `skill` rows, `pass` means the inspection
completed; the message states whether an update or reload is needed.

## Offline API request plans

```sh
langfuse-cli --api-version 4.16.0 --dry-run --output json api prompts create --type text --name draft --prompt 'Hello {{name}}'
```

`--dry-run` validates the same operation inputs and serializes the same URL,
query, and body as execution, but does not fetch, resolve authentication, or
probe the system credential store. The result is `api.plan`, with `executed:
false`, the selected API version, request details, and whether authentication
will be needed. It uses the normal host/profile selection; a missing setup can
use the default cloud host. Supplied request values are included, so plans can
contain sensitive data even though stored/environment authentication is omitted.

Choose an explicit bundled version or `latest`; `auto` would need a server
probe and is refused. Preview covers one request: enabled `--all`/`--all=true`, `--max-items`,
and `--curl` are refused. Use `--out-file` to save a plan atomically, or redirect JSON stdout.
Local contract validation does not replace server validation or authorization.
For execution, keep the reviewed input and version, perform the usual profile
and doctor preflight, and remove `--dry-run` only for an authorized operation.

### Find an API command offline

```sh
langfuse-cli --api-version 4.16.0 --json api search prompts create
langfuse-cli --api-version 4.16.0 --json api search /api/public/experiments
```

Search uses case-insensitive substrings; all whitespace-separated terms must
match the same operation. It checks canonical names, aliases, operation IDs,
HTTP methods, routes, summaries, and descriptions. Results contain canonical
commands, routes, methods, API versions, and deprecation markers; no matches is
an empty array with exit 0. Follow with `api help <resource> <action>` and a dry-run.

Search ignores connection configuration, profiles and credentials. Select the
snapshot with `--api-version` or `LANGFUSE_API_VERSION` (default `latest`);
`auto` is refused because it would contact a server. `--out-file` can export search results. `--curl` and
`--dry-run` do not apply. Discovery is not proof that the target server supports
an endpoint; check its version and permissions before execution.

### Inspect only the schema you need

```sh
langfuse-cli --api-version 4.16.0 --json api schema prompts
langfuse-cli --api-version 4.16.0 --json api schema prompts create
```

The shape stays `{schemaVersion, apiVersion, sourceSha256, resources}` inside
`data`; only the resource/action set is narrowed. Parameter, request-body,
authentication, alias and deprecation details are preserved. A resource or
operation alias resolves to canonical names. Omitting the scope keeps the full
schema; unknown names or extra arguments exit 2. `__schema` and `__spec` accept
the same scope. Table mode shows the corresponding resource or operation help.
Choose a fixed bundled version for local inspection; `auto` retains its existing
server detection behavior. After `api search`, inspect a scoped schema before
constructing a dry-run instead of loading the whole API inventory.

### Save a reviewed API plan

```sh
langfuse-cli --api-version 4.16.0 --dry-run --out-file plan.json api prompts create --type text --name draft --prompt 'Hello'
```

The file contains the plan object (`executed`, URL, headers, body, API version)
under `data`. Add `--raw` to export that object directly. Stdout is empty. Validation completes before the
file is replaced, so invalid input does not overwrite an earlier plan. Both plans
and ordinary `--out-file` responses are written to a private sibling temporary
directory and renamed into place; Unix file mode is 0600. Missing parent
directories are created. Symlinks are replaced rather than followed: pass the
actual target path if that is what should be updated.

A plan is a review artifact, not an API request body or a replay command. Keep
original body files separate. For authorized execution, reuse the original
inputs/version and remove `--dry-run`; omit or change `--out-file` so the response
does not overwrite the reviewed plan. Input values can be sensitive even though
stored/environment authentication is omitted. Failed HTTP responses leave an existing output file intact.

### Select one complete request body

Use one `--body-json JSON` or one `--body-file PATH|-`, or the supported body
field flags. Repeating either complete-body option or mixing them now fails
with exit 2 before reading any body file/stdin. The old last-body-wins behavior
could execute a different request from the one reviewed. `--no-body-json` and
`--no-body-file` are invalid; omit the option instead. Existing repeatable array
field flags remain supported. For a complex body, keep one reviewed file:

```sh
langfuse-cli --api-version 4.16.0 --dry-run --out-file plan.json api prompts create --body-file prompt.json
```

The body-source rules apply to dry-run, curl rendering and normal execution.
Keep the input body file separate from the output plan.

### Control multi-page reads explicitly

```sh
langfuse-cli api prompts list --limit 10 --all=false
langfuse-cli api prompts list --limit 10 --all=true --max-items 50
```

With `--all --json`, check `.data.meta.truncated` before treating the export as complete. If more items remain at `--max-items` (default 1000) or at the 100-request cap, the CLI returns the collected items, sets `truncated` to `true`, warns on stderr and exits 0.

Omitting `--all` or setting `--all=false` makes one request, even if the server
reports more pages. Bare `--all` and `--all=true` enable traversal within the
existing item/page caps. Use equals for explicit boolean values, not `--all false`.
Other values fail instead of silently fetching all pages. `--max-items` requires
traversal to be enabled and a positive safe integer (at most 9007199254740991).
A successful single-page result is not proof that the complete result was read.
Migration: scripts passing `--all=false` now get the requested single-page behavior.

## Offline preview and file output

Use `--out-file` with a regular file separate from the configuration, its lock and managed credentials. When using `--all`, missing page counts, mismatched page numbers or premature final pages abort the export. An HTML login page is a failed connection check even when the proxy returns HTTP 200.

Select a bundled API version for offline previews. Add --all only when executing a paginated operation.

Preview the request offline.

```sh
langfuse-cli --dry-run --api-version 4.16.0 api prompts list --out-file plan.json
```

With a configured connection, run the query and save its result.

```sh
langfuse-cli --api-version 4.16.0 api prompts list --out-file result.json
```

For Tab completion, see [Shell completion](#shell-completion).

## License

The project's original code and documentation are available under the [MIT License](LICENSE). Upstream code and third-party components retain their original licenses and copyright notices.

The fork retains the upstream Langfuse GmbH copyright and MIT terms. The Skill includes the original notices. See [third-party notices](plugins/langfuse-cli/skills/langfuse/THIRD_PARTY_NOTICES.md).

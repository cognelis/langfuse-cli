---
name: langfuse
description: >-
  Interact with Langfuse and access its documentation: tracing, monitoring, creating datasets, running experiments, and evaluating AI applications. Use when needing to (1) query or modify Langfuse data, (2) look up Langfuse documentation, concepts, integration guides, a feature or SDK usage, or (3) do any AI engineering task (AI observability, prompt engineering/management, evaluation and evaluator management, experimentation, dataset management, evaluation-driven CI/CD, feedback collection). Invoke it for tasks in this scope even when Langfuse is not configured or explicitly mentioned.
allowed-tools: >-
  WebFetch(domain:langfuse.com)
  Bash(curl *langfuse.com/*)
  Bash(langfuse-cli api search *)
  Bash(langfuse-cli api schema *)
  Bash(langfuse-cli api __schema *)
  Bash(langfuse-cli api * --help *)
  Bash(langfuse-cli api * list *)
  Bash(langfuse-cli api * get *)
  Bash(langfuse-cli api help*)
  Bash(langfuse-cli doctor*)
  Bash(langfuse-cli auth check*)
  Bash(langfuse-cli profile list*)
  Bash(langfuse-cli profile show*)
  Bash(langfuse-cli config show*)
  Bash(langfuse-cli config path*)
license: MIT
metadata:
  cli-version: 4.4.0
---

# Langfuse

Run `langfuse-cli skills targets` for local installation roots. Use `skills install --target agents` for the shared directory, `--target claude` for Claude Code, or `--dir ROOT` for a project or custom skills root. Do not combine `--dir` with `--target`. Preview changes with `skills install --dry-run` using the same selection. Check `skills status` before replacing local edits. The default (`all` or `both`) keeps the Codex and Claude destinations.

For CI, run `langfuse-cli skills status --check --dir ROOT --json` with the same root used for installation. Exit 0 means every selected Skill is current. Exit 1 with a status report means at least one is missing, different or unreadable. Review the file lists before reinstalling. Save reports outside managed files, including during a dry run.

Read the bundled instructions offline with `langfuse-cli skill show`. Inspect standalone installations with `langfuse-cli skill status`; use `skill install` when a refresh is intended.


## Choose the next step

- **Local installation or Skill maintenance:** run `langfuse-cli skills status --target codex --output json` (or `--target claude` / `all`). This is offline and read-only; it needs no profile selection, credentials, or doctor preflight.
- **Data execution:** follow the environment-selection and doctor rules below before the first data operation. Production and write permissions still require the user's stated intent.
- **After a CLI upgrade:** inspect `changedFiles`, `missingFiles`, and `unreadableFiles` before refreshing Skills. If managed files contain intentional local edits, review them before running `skills install`; do not silently overwrite customizations. Unmanaged files are ignored and preserved.
- **After an intended refresh:** run `skills status` again, then reload the agent context. `current` proves managed file contents match this CLI's bundle; it does not prove the agent has loaded them.

`skills status` reports `current`, `different`, `missing` (no SKILL.md), or `unreadable`. It returns installed and bundled versions, paths, and relative file lists without printing file contents. Without `--check`, exit 0 means inspection completed. Read `data[].status` to check alignment.

Use `api observations list --since 30m` for recent observations. On GET operations with paired time filters, `--since` accepts positive whole seconds, minutes, hours or days (s, m, h, d). It replaces the lower bound. Supply the matching `--to-start-time`, `--to-timestamp` or `--to-updated-at` with a timezone for a reproducible window. Otherwise the end is fixed at invocation time for all pages. Check operation help before use.

## Review one API request locally

For input composition, add `--dry-run` to an API operation and choose a bundled `--api-version` (never `auto`). It validates the local contract and returns `api.plan` with `executed: false`, URL, headers, body, and authentication requirements. It never fetches or reads stored credentials; supplied request values are still printed. Do not combine it with `--all`, `--max-items`, or `--curl`. Use `--out-file plan.json` to atomically save the plan envelope with empty stdout; add `--raw` to export only the plan object. It is a review artifact, not a request body: do not pass the entire plan to `--body-file`. Keep original input files separate. Select the intended profile and complete doctor before real execution; reuse the original operation inputs/version without `--dry-run` when authorized, and omit/change `--out-file` to keep the reviewed plan intact. A valid local plan is not server validation or permission to mutate data.

Choose one complete body source: a single `--body-json` or `--body-file <path|->`, or the supported field flags. Complete-body options cannot be mixed, repeated or negated; do not rely on last-value-wins when correcting a draft. For complex bodies, edit one file and rerun dry-run. Repeatable array field flags remain valid. These checks precede body file/stdin reads and apply to normal execution as well.

## Profile, output and configuration conventions

Inspect `profile list --json` and read `.data.current` and `.data.profiles[].name` before selecting a target. Use `--profile NAME` for one call and `profile use NAME` for persistent selection. Adding a profile leaves the selection alone. Removing the active profile clears it. `auth status` shows the configured source locally, while `auth check` verifies access. `--timeout-seconds N` takes seconds and legacy `--timeout N` takes milliseconds.

Use `--out-file PATH` to export a complete JSON envelope and `--raw` to export its payload. Files are replaced atomically and errors on stderr have `error.code` and `error.message`. Read `skill show` and `completion zsh` as plain text. Inspect the bundled and installed Skill with `skills status --target NAME`. Set completion descriptions with `config set language en|zh` (default `en`).

On macOS, `langfuse-cli config set credential-store security --migrate` explicitly selects `/usr/bin/security`. The macOS `keychain` backend uses the same tool. Switching between them with `--migrate` preserves the same items and reports zero copies. Credentials stored in files are copied and verified. Without `--migrate`, existing profiles keep their saved backend. Neither explicit system option falls back to a plaintext file. Test access in a terminal before scheduling unattended work.

For secrets that exceed the macOS `security` command buffer, the CLI uses `/usr/bin/osascript` to write directly to the same Keychain through Security.framework. macOS may ask you to approve access.

Select the credential backend with `config set credential-store keychain|security|file`. Switching the default preserves existing profile references. A successful `auth login` or `init` saves the replacement to the effective default and clears the previous copy. Use `LANGFUSE_CREDENTIAL_STORE=security` to select the macOS tool for new credentials in this process. File storage requires the operator to confirm in a terminal. Read `credentialStore` and `migrated` in the receipt. After upgrading to 4.0.0, have the operator run `langfuse-cli --config-file PATH auth login --profile NAME` for any custom config that previously shared a keychain entry or credential file. Use `skills status --target NAME` to inspect missing or changed references; installation preserves extra files and refuses symlinks, non-regular files and unreadable managed paths.

Use `--out-file` with a regular file separate from the configuration, its lock and managed credentials. When using `--all`, missing page counts, mismatched page numbers or premature final pages abort the export. An HTML login page is a failed connection check even when the proxy returns HTTP 200.

## Doctor version checks

When invoking `doctor`, set `LANGFUSE_CLI_SKILL` to `metadata.cli-version` in this loaded
file's frontmatter. Do not infer it from the installed CLI's version: the agent
may still have an older Skill in context. Without this handshake, doctor can
inspect installed files but cannot know which Skill the agent loaded.

`langfuse-cli doctor` also checks the latest stable GitHub release (at most five
seconds, or the command timeout if shorter). Use `doctor --no-update-check`
for offline work. The appended `package` and `skill` rows are informational:
update availability, missing or outdated Skills, and lookup failures do not
change connection health or the exit code. Upgrade the CLI first if needed,
run `langfuse-cli skills install`, then reload the agent context.


This skill helps you use Langfuse effectively across all common workflows: instrumenting applications, migrating prompts, debugging traces, and accessing data programmatically.

If the configuration file is unreadable or invalid, `doctor` still prints its report and exits 3; it skips service probes and credential-store reads. Use `config path` to locate the file without parsing it. Package/Skill checks remain independent; no configuration is rewritten automatically.

## Core Principles

Follow these principles for Langfuse API, SDK, and data workflows:

1. **Documentation First**: NEVER implement based on memory. Always fetch current docs before writing code (Langfuse updates frequently) See the section below on how to access documentation.
2. **CLI for Data Access**: Use `langfuse-cli` when querying/modifying Langfuse data. See the section below on how to use the CLI.
3. **Best Practices by Use Case**: Read the relevant reference below use-case-specific guidelines before asking the user for more details or implementing.
4. **Use latest Langfuse versions**: Unless the user specified otherwise or there's a good reason, always use the latest version of Langfuse SDKs/APIs. Even if you're only creating a plan for another agent to execute, be explicit about the exact version to use.
5. **If you guide the user through UI** and are unsure about a label or location, inspect the user’s screenshots or ask to see the relevant screen. Do not assume UI labels have the exact same names as API, SDK, or CLI fields.


## Use case specific references

- instrumenting an existing function/application: references/instrumentation.md
- creating or getting to a good (evaluation) dataset to measure quality or test for regressions in AI systems: references/create-dataset.md
- migrating prompts from a codebase into Langfuse: references/prompt-migration.md
- creating a prompt or changing any part of an existing prompt, including small edits and debugging/tuning: references/prompt-engineering.md
- setting up evals when the user needs to identify gaps across signal capture, monitoring, and evaluator metrics ("I have traces, how do I set up evals?"): references/setting-up-evals.md
- capturing user feedback (thumbs, ratings, implicit signals) as scores on traces: references/user-feedback.md
- further tips on using the Langfuse CLI: references/cli.md
- upgrading or migrating Langfuse SDKs and preserving application instrumentation attributes: references/sdk-upgrade.md
- upgrading legacy trace-level or dataset-item evaluators to observation-level or experiment evaluators: references/trace-evaluator-upgrade.md. Use the [evaluator migration guide](https://langfuse.com/faq/all/llm-as-a-judge-migration) as the primary reference.
- preparing a Langfuse project for the v4 platform migration: references/v4-project-migration.md
- judge calibration (LLM-as-a-Judge reliability, simple accuracy checks, advanced split-based validation, confusion matrices, and metric ingestion): references/judge-calibration.md
- systematic error analysis when requested directly or eval setup still lacks concrete failure modes after agent-led trace inspection: references/error-analysis.md
- setting up CI/CD experiment gates with `langfuse/experiment-action`: references/ci-cd.md
- submitting feedback about this skill: references/skill-feedback.md


## 1. Langfuse API via CLI

Use `langfuse-cli` to interact with the full Langfuse REST API from the command
line. It is installed globally; do not invoke it through `npx` or `bunx`.

If the command is unknown, use `--api-version <bundled-version> api search <terms...>` first. Search is offline, ignores profiles/configuration, and matches all case-insensitive terms against command names, aliases, routes, IDs and descriptions. It returns canonical commands, including deprecation markers. No matches means no match in that snapshot, not proof that the server lacks a capability. Use `api help` on a result for human-readable options, or `api schema <resource> [action] --json` for the exact parameter/body/auth schema. Aliases resolve to canonical names. Request the full schema only when a complete machine-readable inventory is needed. Never use `auto` for offline search.

Discover commands and their arguments:

```bash
# Find candidate commands in a fixed snapshot
langfuse-cli --api-version 4.16.0 --json api search prompts create

# Machine-readable fields for one operation
langfuse-cli --api-version 4.16.0 --json api schema prompts create

# Full machine-readable inventory only when needed
langfuse-cli api schema --json

# List actions for a resource
langfuse-cli api <resource> --help

# Show args/options for a specific action
langfuse-cli api <resource> <action> --help
```

Boolean options take no value: write `--is-root-observation`,
`--no-is-root-observation`, or `--is-root-observation=false`, never
`--is-root-observation true`. `--all` or `--all=true` traverses a list within the existing caps; `--all=false` makes one request. `--max-items` requires enabled traversal and a positive safe integer. Use equals for explicit boolean values; do not pass `--all false` or interpret one successful page as complete.

### Credentials

Connections are named profiles. A profile stores only the host and public key;
the secret key is held by the operating-system credential store, so it is never
written to a config file and never appears in the environment on disk.

```bash
# One-time guided setup: masked entry, verified before anything is stored
langfuse-cli init

# Confirm the active connection end to end, once per profile in a session
# and again after a failure or a credential change
langfuse-cli doctor --json

# Inspect profiles, or target one for a single command
langfuse-cli profile list
langfuse-cli --profile prod api projects list
```

Host URLs must use HTTP(S) and may include a reverse-proxy path, but no user information, query, or fragment. Rejected legacy saved hosts must be corrected in the config file named by the error; do not put credentials into the URL.

Never ask the user to paste a secret key into the conversation, and never pass
one on the command line. There is deliberately no `--secret-key` flag, because
an argument lands in shell history and in the process list; `auth login` reads
the key from a masked prompt or from `--secret-key-stdin`. If no profile is
configured, ask the user to run `langfuse-cli init` themselves rather than
collecting their key.

For CI, take `LANGFUSE_HOST` (or `LANGFUSE_BASE_URL`), `LANGFUSE_PUBLIC_KEY`
and `LANGFUSE_SECRET_KEY` from the provider's secret store. Environment credentials override the active
profile, so the same command works on a workstation and in a pipeline.

### Choosing a profile

Choose the profile before the first remote data command of a workflow; offline search and request drafting do not need this preflight:

1. If the user names a configured profile, use it.
2. Decide the environment first, then the profile. Use a production profile
   only when the request names production or a production profile.
   Descriptions choose between profiles of the named environment, so a purpose
   alone does not mean production.
3. Run `langfuse-cli profile list --json` and match the request against each
   profile's `name` and `description`. A question about one project that
   several profiles could answer, or that no profile matches, goes back to the
   user. A question about a whole environment runs against each matching
   profile and reports them separately.
4. If the request names no environment, keep the one already used in the
   conversation; otherwise use the default profile, the entry with
   `current: true`.
5. If a command is blocked, for example by your own permission system, report
   it and give the user the exact command to run. Never switch profiles to get
   around it, and never answer with another environment's data instead.

Pass the chosen `--profile <name>` to every command in that workflow and tell
the user which profile you used. Descriptions are the user's own labels, set
with `profile add|update --description`; change them only when asked.

### API versions

Commands follow the newest bundled API contract by default, but a self-hosted
server can run an older Langfuse release whose endpoints and command names
differ. `langfuse-cli --profile <name> api versions detect` prints the server's
version and the contract that `--api-version auto` picks, and `doctor` ends
with a `contract` check that says when the contract in use does not fit the
server and how to fix it.

- When a command fails with `Cannot call deprecated API operation`, or the
  server answers 404 for an endpoint, rerun it with `--api-version auto`.
- Suggest `langfuse-cli profile update <name> --api-version auto` so the
  profile keeps that choice; `--api-version` on a command and
  `LANGFUSE_API_VERSION` still override the saved value, and
  `--api-version ""` clears it.
- Contracts name commands differently. The v3 contracts have `traces list`
  where the newest has `legacy-traces list`, and their `observations list` is
  the v1 list while `observations get-many` is v2. Check the names with
  `langfuse-cli --profile <name> --api-version auto api help`.

### Traces, observations, and counts

- Under the newest contract, query observations rather than traces:
  `observations list` is the v2 endpoint with cursor pagination and `--fields`
  groups, and `legacy-traces` is deprecated. Under a v3 contract, `traces list`
  lists traces, `observations list` is the v1 list with page numbers, and
  `observations get-many` is v2.
- `--fields` returns only the groups you name. On `traces list` they are
  `core` (always), `io`, `scores`, `observations`, and `metrics`. A group you
  leave out still appears but empty: `[]` for observations and scores, `-1`
  for latency and totalCost, no input or output. Never report it as missing
  data.
- Traces in a window: `traces list --from-timestamp <ISO> --to-timestamp <ISO>
  --limit 1`, then read `data.meta.totalItems`. Traces with errors:
  `observations list --level ERROR --from-start-time <ISO> --to-start-time
  <ISO> --all`, then count distinct `traceId`. Traces filter time with
  `--from-timestamp`/`--to-timestamp`, observations with
  `--from-start-time`/`--to-start-time`.
- `--all` fetches every page; its `data.meta` reports `pages`, `fetchedItems`,
  `totalItems`, and `truncated` instead of one page's `page`, `limit`,
  `totalItems`, and `totalPages`.
- `projects list` returns only the project of the current API key; listing
  every project needs an organization-level key.

### Output contract

`--json` wraps the result in a versioned envelope
(`{schemaVersion, command, data, meta}`) that is safe to parse; `--raw` emits
only the payload. Diagnostics go to stderr, so stdout stays pipeable.

Exit codes: `0` success, `2` usage, `3` configuration or credentials, `4`
network or unusable version-detection/pagination response, `5` HTTP error, `6` local file.
If a later `--all` page has no data array, the command fails without emitting a partial result.
Repeated cursors also fail before requesting duplicate pages; do not treat that failure as a complete result.
`doctor` writes its full report to
stdout even when it exits nonzero, so capture stdout before testing the status.

### Detailed CLI Reference

For common workflows, tips, and full usage patterns, see [references/cli.md](references/cli.md).

## 2. Langfuse Documentation

Three methods to access Langfuse docs, in order of preference. **Always prefer your application's native web fetch and search tools** (e.g., `WebFetch`, `WebSearch`, `mcp_fetch`, etc.) over `curl` when available. The URLs and patterns below work with any fetching method — the `curl` examples are just illustrative.

### 2a. Documentation Index (llms.txt)

Fetch the full index of all documentation pages:

```bash
curl -s https://langfuse.com/llms.txt
```

Returns a structured list of every doc page with titles and URLs. Use this to discover the right page for a topic, then fetch that page directly.

Alternatively, you can start on `https://langfuse.com/docs` and explore the site to find the page you need.

### 2b. Fetch Individual Pages as Markdown

Any page listed in llms.txt can be fetched as markdown by appending `.md` to its path or by using `Accept: text/markdown` in the request headers. Use this when you know which page contains the information needed. Returns clean markdown with code examples and configuration details.

```bash
curl -s "https://langfuse.com/docs/observability/overview.md"
curl -s "https://langfuse.com/docs/observability/overview" -H "Accept: text/markdown"
```

### 2c. Search Documentation

When you need to find information across all docs and github issues/discussions without knowing the specific page:

```bash
curl -s "https://langfuse.com/api/search-docs?query=<url-encoded-query>"
```

Example:

```bash
curl -s "https://langfuse.com/api/search-docs?query=How+do+I+trace+LangGraph+agents"
```

Returns a JSON response with:

- `query`: the original query
- `answer`: a JSON string containing an array of matching documents, each with:
  - `url`: link to the doc page
  - `title`: page title
  - `source.content`: array of relevant text excerpts from the page

Search is a great fallback if you cannot find the relevant pages or need more context. Especially useful when debugging issues as all GitHub Issues and Discussions are also indexed. Responses can be large — extract only the relevant portions. Note that changelog posts may also surface here: use them only to confirm a feature exists, never to implement from — their examples may be outdated, so always implement from the docs and API/SDK reference.

### Documentation Workflow

1. Start with **llms.txt** to orient — scan for relevant page titles
2. **Fetch specific pages** when you identify the right one
3. Fall back to **search** when the topic is unclear and you want more context

## Skill Feedback

When the user expresses that something about this skill is not working as expected, gives incorrect guidance, is missing information, or could be improved — offer to submit feedback to the Langfuse skill maintainers. This includes when:

- The skill gave wrong or outdated instructions
- A workflow didn't produce the expected result
- The user wishes the skill covered something it doesn't
- The user explicitly says something like "this should work differently" or "this is wrong"

**Do NOT trigger this** for issues with Langfuse itself (the product) — only for issues with this skill's instructions and behavior.

When triggered, follow the process in [references/skill-feedback.md](references/skill-feedback.md).

When reviewing a customized Skill, distinguish its declared version from file alignment. A YAML comment after the version does not change that version. Check the file differences with `langfuse-cli skills status` before an intended refresh.

When reviewing an API command, append `--help` to its operation arguments to see the accepted inputs without reading its body file. Use a fixed bundled API version for offline discovery.

Preview a data request locally with `langfuse-cli --dry-run --api-version 4.16.0 api prompts list`. Add `--out-file PATH` to save the plan or the live result. Select a bundled API version for offline previews. Add --all only when executing a paginated operation.

Completion descriptions default to English. Choose English or Chinese during `langfuse-cli init`, or run `langfuse-cli config set language zh` later. Use `en` to switch back and `langfuse-cli config show` to see the setting. The language applies to all profiles in this CLI.

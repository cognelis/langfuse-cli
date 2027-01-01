# langfuse-cli

[English](README.md) · **简体中文**

用终端检索 Langfuse 提示词、观测记录、数据集和评分，也可以在 CI 中调用同一套 API。用具名 profile 区分项目和环境，交互时看表格，脚本读取 JSON。仓库附带 Codex 和 Claude Code 可用的 Agent Skill。

[安装](#安装) · [认证与多环境](#认证与多环境) · [查询 Langfuse](#查询-langfuse) · [Shell 补全](#shell-补全) · [离线发现和预览请求](#离线发现和预览请求)

## 快速开始

在 macOS 或 Linux 上可通过 [Homebrew](https://github.com/cognelis/homebrew-tools) 安装，包含 Bash、Zsh 和 Fish 补全。

```sh
brew install cognelis/tools/langfuse-cli
langfuse-cli --version
```

也可以通过 npm 安装，需要 Node.js 20 或更高版本。

```sh
npm install -g @cognelis/langfuse-cli
langfuse-cli --version
```

连接前可以先[生成离线请求计划](#离线预览与文件导出)，无需配置 profile 或凭据。

在提示中输入 Langfuse 地址和项目密钥。连接检查通过后，列出该项目的前五个提示词。

```sh
langfuse-cli init
langfuse-cli doctor --json
langfuse-cli api prompts list --limit 5
```

## 日常管理命令

| 用途 | 命令 |
|---|---|
| 查看帮助或版本 | `help`、`help profile`、`version`、`--version` |
| 初次配置和诊断 | `init`、`doctor` |
| 管理连接配置 | `profile add/update/list/show/use/remove` |
| 管理认证 | `auth status` 查看本地凭据来源，`auth check` 向服务验证身份。用 `auth login/logout` 保存或移除登录。 |
| 管理配置文件 | `config path`、`config show`、`config use NAME`、`config set`（可设置的项目因 CLI 而异） |
| 阅读或维护 Agent Skill | `skill show` 输出内置 Markdown；`skill status/install --target NAME` 检查或更新已安装的副本。也可以用复数 `skills`。 |

命令前加 `langfuse-cli`。例如，首次登录前就能运行 `langfuse-cli skill show`。脚本可用 `langfuse-cli profile list --output json`，生成补全脚本可用 `langfuse-cli completion zsh`。

用 `langfuse-cli config set default-profile NAME` 指定已有的默认 profile。

### 脚本速查

| 命令 | 脚本读取的结果 |
| --- | --- |
| `langfuse-cli --version` | 仅包版本号。 |
| `langfuse-cli version --json` | 包版本号在 `.data.version`。 |
| `langfuse-cli profile list --json`、`langfuse-cli config show --json` | 空配置的 `.data.current` 为 `null`，`.data.profiles` 为 `[]`。 |
| `langfuse-cli skills status --json` | 逐项读取 `.data[].status`。检查成功返回 0，其中仍可有 `missing` 项。 |

## 安装

npm 版支持 Node.js 20 及以上版本，也可用 Bun 运行。开发、CI 和打包使用 Node.js 26。npm 包名是 `@cognelis/langfuse-cli`，安装后的命令名是 `langfuse-cli`。从源码安装可运行：

```sh
bun install
bun run build
npm i -g .
```

### 独立可执行文件

[GitHub Releases](https://github.com/cognelis/langfuse-cli/releases) 提供 macOS、Linux、Windows 的 x86-64 和 ARM64 程序，内嵌 Bun 运行时和六份 API 快照，无需安装 Node.js。在同一版本的 Release 页面下载对应文件和 `checksums.txt`。以下以 macOS ARM64 为例，在下载目录运行：

```sh
shasum -a 256 --ignore-missing -c checksums.txt &&
  chmod +x langfuse-cli-darwin-arm64 && ./langfuse-cli-darwin-arm64 --version
```

从源码编译独立程序：

```sh
bun run compile              # 输出到 dist/langfuse-cli
bun run compile ~/bin/langfuse-cli
bun run compile ./langfuse-cli --target bun-linux-arm64   # 交叉编译
```

## 认证与多环境

`langfuse-cli init` 在交互终端中创建或修复 profile，隐藏输入的 Secret Key。它先验证连接，再保存密钥并激活 profile，验证失败时可重试或修改输入，安装 Skill 时可选择 Codex、Claude、两者或跳过。重定向输入或输出时会列出可用的非交互命令。

新 profile 名称以 ASCII 字母或数字开头，之后可使用字母、数字、点、下划线和连字符，总长最多 64 个字符。已有名称仍可使用。添加 profile 后可用 `profile use NAME` 选中，删除当前 profile 会清空选择。

在 CI 的密钥管理中配置 `LANGFUSE_HOST`、`LANGFUSE_PUBLIC_KEY`、`LANGFUSE_SECRET_KEY`，关闭 shell 跟踪后运行 `langfuse-cli doctor --json`。需要在脚本中持久化 profile 时，可以通过标准输入传递已注入的密钥：

```sh
langfuse-cli profile add production --host https://langfuse.example.com --public-key pk-lf-... --description "Production traces"
langfuse-cli profile use production
printf '%s' "$LANGFUSE_SECRET_KEY" | langfuse-cli auth login --secret-key-stdin
langfuse-cli doctor --json
```

交互运行 `auth login` 会隐藏输入。仅在有意离线配置时使用 `--no-verify`。`config show` 和 `profile list` 只读取公开配置。`profile show` 还会检查密钥是否存在。用 `--profile` 临时选择环境，用 `profile use` 修改默认环境：

```sh
langfuse-cli --profile test init
langfuse-cli --profile prod init
langfuse-cli profile use test
langfuse-cli --profile prod profile show
langfuse-cli --profile prod api projects list
```

连接地址依次取自 `--host`、`--profile`、`LANGFUSE_HOST`（或 `LANGFUSE_BASE_URL`）、默认 profile。直接指定主机时使用环境凭据；选择 profile 时，已设置的 `LANGFUSE_SECRET_KEY` 会覆盖保存的密钥。地址可含反向代理路径，不能含用户名、密码、查询参数或片段。`profile update <name> --host <url>` 更换主机前会清除旧密钥，之后需重新认证。

`profile add` 和 `profile update` 支持 `--description`，可写一行、最多 200 字符，传空字符串即可清除。Skill 根据名称和说明选择环境，多个 profile 都符合时会请用户选择。`--api-version` 支持完整版本、主版本、`latest` 或 `auto`；命令行参数优先于 `LANGFUSE_API_VERSION`、profile 和内置默认值。自托管旧版可用 `profile update selfhosted --api-version auto`。

### 密钥保存位置

| 平台 | 存储位置 | 工具 |
|---|---|---|
| macOS | 登录钥匙串 | `security` |
| Linux | Freedesktop Secret Service | `secret-tool` |
| Windows | 当前用户的 DPAPI 加密存储 | `powershell` |
| 系统存储不可用时 | `credentials.json`，权限 0600 | 文件后备存储 |

在 macOS 上，运行 `langfuse-cli config set credential-store security --migrate` 可显式选择 `/usr/bin/security`。macOS 上的 `keychain` 也使用这个系统工具。加上 `--migrate` 在两者间切换时会保留原条目，复制数量为 0。文件中的密钥会复制并验证。不加 `--migrate` 时，已有 profile 保留原后端。显式选择这两种方式都不会自动转存到明文文件。安排后台任务前，建议先在终端验证访问。

当密钥长度超过 macOS `security` 命令的缓冲区时，CLI 会通过 `/usr/bin/osascript` 调用 Security.framework 写入同一钥匙串。macOS 可能提示授权访问。

运行 `langfuse-cli config set credential-store keychain` 或 `langfuse-cli config set credential-store file` 可持久设置新凭据的存储位置。选择本地明文文件时需要在交互终端确认，文件权限为 0600。已保存的 profile 仍从原后端读取。再次运行 `auth login` 或 `init` 替换密钥时，会使用当前默认后端（包括环境变量覆盖），提交成功后清理原条目。添加 `--migrate` 会复制并验证所有待迁移的密钥，再统一切换引用、清理旧凭据。回执中 `credentialStore` 是目标后端，`migrated` 是迁移数量。使用 `config show` 查看设置。

`LANGFUSE_CREDENTIAL_STORE=security`（macOS）、`LANGFUSE_CREDENTIAL_STORE=system`（或 `keychain`）及 `LANGFUSE_CREDENTIAL_STORE=file` 继续覆盖本次进程中新凭据的默认后端。没有显式设置时，CLI 自动探测系统工具，工具不可用时使用受限文件。已保存凭据仍按各自的后端引用读取。

默认配置继续使用原钥匙串条目。其他配置路径使用独立条目。同目录的 `config.json` 对应 `credentials.json`，其他配置文件对应 `<配置文件名>.credentials.json`。旧的自定义配置如使用了共享钥匙串条目或共享凭据文件，升级到 4.0.0 时请对每个受影响的 profile 执行一次 `langfuse-cli --config-file PATH auth login --profile NAME`，原条目会保留。

## 连接诊断

```sh
langfuse-cli doctor --json
```

`doctor` 依次检查 CLI 版本、配置、凭据、API 连通性和认证。即使诊断失败，报告仍写到 stdout，退出码对应首个失败项。`contract` 会比较服务器版本和当前 API 快照，给出切换建议，例如改用 `--api-version auto`。这条建议不影响连接健康状态。

检查失败时，`doctor --no-update-check --json --out-file report.json` 会保留原文件，诊断报告仍输出到 stdout。脚本应检查退出码，并读取 `.data.healthy` 和 `.data.checks`。

## 查询 Langfuse

`api help` 列出资源，`api help <resource> <action>` 展示参数及用法。以下包括查询和创建提示词的示例；`api prompts create` 会向当前项目写入数据。

```sh
# 列出资源
langfuse-cli api help
langfuse-cli api prompts help         # 也可使用 api prompts --help
langfuse-cli api prompts create help  # 也可使用 api prompts create --help
langfuse-cli api schema --json        # 供脚本读取的命令清单

# 提示词
langfuse-cli api prompts list
langfuse-cli api prompts get my-prompt
langfuse-cli api prompts create --type text --name my-prompt --prompt 'Hello {{name}}'
langfuse-cli api prompts create --type chat --name support \
  --prompt '{"role":"system","content":"be nice"}' \
  --prompt '{"role":"user","content":"{{question}}"}'

# 观测记录、链路、数据集和评分
langfuse-cli api observations list --limit 10
# 所有分页使用同一时间窗。用 --to-start-time 将时间窗固定到历史事件。
langfuse-cli api observations list --since 30m --all --max-items 500
langfuse-cli api prompts list --since 7d --to-updated-at 2026-01-08T00:00:00Z
# 将 TRACE_ID 设为项目中已有的 trace ID。
langfuse-cli api observations list --trace-id "$TRACE_ID"
langfuse-cli api observations list --is-root-observation   # 布尔选项：--flag、--flag=false 或 --no-flag
langfuse-cli api datasets list
langfuse-cli api dataset-items list --dataset-name my-dataset
langfuse-cli api scores list --limit 20

# 自动翻页，默认最多读取 1000 项
langfuse-cli api observations list --all
langfuse-cli api observations list --limit 100 --all --max-items 5000 --json  # 读取 .data.meta.truncated 判断结果是否被截断。

# 预览请求，不发送
langfuse-cli api observations list --limit 5 --curl

# 为自托管旧部署指定 API 快照
langfuse-cli --api-version 3 api traces list
langfuse-cli --api-version 3.150.0 api traces list
langfuse-cli --api-version auto api prompts list   # 通过 /api/public/health 探测
langfuse-cli profile update selfhosted --api-version auto   # 也可保存到 profile

# 列出内置快照、当前快照及自动探测结果
langfuse-cli api versions list
langfuse-cli api versions current --json   # data: {"version":"4.16.0","requested":"latest"}
langfuse-cli api versions detect           # 3.162.0 -> 3.150.0
```

`api versions list|current|detect` 默认输出可供 shell 读取的版本文本；用 `--json` 或 `--raw` 获取结构化结果。资源也接受 OpenAPI 别名，例如 `scores-v3 list`。复杂请求体可由 `--body-json` 或 `--body-file` 提供；简单字段有对应参数，例如 `objectId` 对应 `--object-id`。有类型判别字段时，CLI 会按选中的变体验证字段。

## 命令分组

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

## 终端与脚本输出

可在操作参数后追加 `--help` 查看该命令的用法，无需读取请求体文件。离线查询帮助时请选择固定的内置 API 版本。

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

| 格式 | 输出 |
|---|---|
| `auto`（默认） | 终端显示表格，管道接收带版本信息的 JSON |
| `table` | 对齐的人类可读列 |
| `json` 或 `--json` | 含 `schemaVersion`、`command`、`data`、`meta` 的完整结果 |
| `raw` 或 `--raw` | 仅输出数据 |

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

表格的 profile 信息及一般诊断写到 stderr。`doctor` 的检查报告属于结果，写到 stdout。成功时，`--out-file <path>` 将所选格式的结果原子写入文件，stdout 为空。文件默认保存 JSON 外层结构，`--raw` 仅保存数据，`--output text` 保存表格。Skill 和补全脚本始终是纯文本。JSON 错误会写入 stderr，含 `schemaVersion` 和 `error.code/message`。

用 `--timeout-seconds 30` 设置 30 秒超时。原来的 `--timeout 30000` 继续按毫秒计。

## 退出码

| 码 | 含义 |
|---:|---|
| 0 | API 请求或本地命令成功 |
| 1 | 未预期的内部错误 |
| 2 | 命令或输入无效，未发送请求 |
| 3 | 配置或凭据缺失、无效，未发送请求 |
| 4 | 网络、DNS、TLS、超时，或版本探测、分页响应不可用 |
| 5 | HTTP 请求被拒绝。JSON 模式下 stdout 为空，stderr 的 `error.code` 给出错误码，`error.message` 包含 HTTP 状态。CLI 省略服务端响应正文。 |
| 6 | 本地文件或内置 API 快照错误 |

## 安装和检查 Agent Skill

默认安装到共享目录 `~/.agents/skills/` 和 Claude Code 的 `~/.claude/skills/`。`all` 与 `both` 都只选这两处。设置 `CLAUDE_CONFIG_DIR` 后，Claude 副本改用该目录下的 `skills/`。`skill` 和 `skills` 两种命令写法都可用。

```sh
langfuse-cli skills targets
langfuse-cli skills install --target agents --dry-run
langfuse-cli skills install --target agents
langfuse-cli skills install --target trae-cn
langfuse-cli skills install --dir "$PWD/.agents/skills"
langfuse-cli skills status --dir "$PWD/.agents/skills" --check --json
```

在 CI 中加上 `--check`。所有选中的 Skill 都是 `current` 时返回 0。只要有一项缺失、内容不同或不可读，就返回 1 并保留完整报告。省略该选项时，检查完成仍返回 0。状态检查、安装和预览的报告请保存到托管文件之外。

- `agents`、`codex`、`cursor`、`gemini`、`copilot`、`opencode`、`kimi` 和 `qwen` 等名称共用一个目录。其他读取该目录的本地 Agent 也能看到这些文件。`skills targets` 列出每个名称和解析后的根目录，不检测客户端是否已安装。
- `claude`、`antigravity`、`trae`、`trae-cn`、`codebuddy`、`hermes`、`qoder`、`windsurf` 各用专属目录。按需指定，避免在同一客户端中重复加载。
- `--dir ROOT` 只写指定根目录下的 `<Skill 名>/`，可以使用相对路径。不要同时传 `--target`。检查或更新自定义目录时需再次指定该路径。
- `skills install --dry-run` 只比较文件，JSON 命令名为 `skills.plan`。确认差异后，去掉 `--dry-run` 执行安装。安装会替换有改动的托管文件，保留额外文件。`current` 只说明内容匹配，更新后请重新加载 Agent。

随包版本写在 `metadata.cli-version` 中，旧副本的顶层 `version` 仍可读取。

运行 `langfuse-cli skills show` 可离线阅读随包指南。

```sh
langfuse-cli skills status --target codex --output json
langfuse-cli skills status --target claude --output json
```

`skills status` 离线比较每个受管理文件，即使版本号相同也能检测改动。结果包含 `bundledVersion`、`installedVersion`、`changedFiles`、`missingFiles`、`unreadableFiles`。退出 0 表示检查完成；脚本还应读取各项状态。检查本地定制后再重装并重新加载 Agent。

### 安装到目标 Agent

```sh
# 默认安装到 Codex 和 Claude Code
langfuse-cli skills install
# 选择单个安装目录
langfuse-cli skills install --target codex
langfuse-cli skills install --target claude
```

Skill 和引用文档随包分发，安装时无需联网或配置 Langfuse。默认安装到 Codex 的 `~/.agents/skills/langfuse` 和 Claude Code 的 `$CLAUDE_CONFIG_DIR/skills/langfuse`（默认在 `~/.claude` 下）。重复运行会更新受管理的文件。

### 通过插件安装

Claude Code：

```text
/plugin marketplace add /absolute/path/to/langfuse-cli
/plugin install langfuse-cli@langfuse-cli
```

Codex：

```sh
codex plugin marketplace add /absolute/path/to/langfuse-cli
```

两个插件共用 `plugins/langfuse-cli/skills/langfuse`。

## Shell 补全

要让新开的 zsh 都能用 Tab 补全，先把脚本保存到自己的补全目录：

```zsh
mkdir -p ~/.zsh/completions && langfuse-cli completion zsh --out-file ~/.zsh/completions/_langfuse-cli
```

如果这个目录还没加入 `fpath`，在 `${ZDOTDIR:-$HOME}/.zshrc` 里加入下面这行，放在已有的 `compinit` 或调用它的框架之前：

```zsh
fpath=(~/.zsh/completions $fpath)
```

如果启动文件还没有初始化补全，就在下一行加上 `autoload -Uz compinit && compinit`。新开 zsh，输入 `langfuse-cli profile li` 再按 Tab，应补全为 `list`。如果缓存漏掉了新脚本，在这个终端运行一次 `autoload -Uz compinit && compinit` 即可刷新。升级 CLI 后重新执行生成脚本的命令。

只想在当前 zsh 临时使用时，执行 `autoload -Uz compinit && compinit`，再执行 `source <(langfuse-cli completion zsh)`。也支持为 bash、fish、powershell 和 elvish 生成脚本。

补全说明默认使用英文。在 `langfuse-cli init` 中可以选择英文或中文，也可以随时运行 `langfuse-cli config set language zh` 切换到中文。用 `en` 切回英文，用 `langfuse-cli config show` 查看当前设置。该设置适用于此 CLI 的所有 profile。

```sh
# bash
langfuse-cli completion bash > /usr/local/etc/bash_completion.d/langfuse-cli

# fish
langfuse-cli completion fish > ~/.config/fish/completions/langfuse-cli.fish
```

```text
langfuse-cli <TAB>                     init doctor api auth profile config skills completion
langfuse-cli --profile <TAB>           test  prod                    (from your config)
langfuse-cli api <TAB>                 prompts traces observations datasets scores ...
langfuse-cli api prompts <TAB>         create delete get list update-version
langfuse-cli api prompts list --<TAB>  --name --label --tag --page --limit --all ...
```

补全按子命令和参数分组，也能补全 profile、API 资源及操作参数。每次按 Tab 会调用本地 `__complete`，根据 API 快照和配置生成候选。补全不会联网或打开凭据存储；`auto` 在补全时使用最新内置快照。

## 离线发现和预览请求

```sh
langfuse-cli --api-version 4.16.0 --dry-run --output json api prompts create --type text --name draft --prompt 'Hello {{name}}'
```

`--dry-run` 生成 `api.plan`，包含请求地址、查询、请求体、API 版本、是否需要认证和 `executed: false`。预览在本地验证参数，不读取凭据。请选择明确的内置版本或 `latest`；`auto` 需要联网探测。预览只覆盖一个请求，不能与启用的 `--all`、`--max-items` 或 `--curl` 合用。计划中包含用户提供的值，分享前应检查。

### 查找命令

```sh
langfuse-cli --api-version 4.16.0 --json api search prompts create
langfuse-cli --api-version 4.16.0 --json api search /api/public/experiments
```

多个搜索词须同时匹配一个操作，忽略大小写。可搜索名称、别名、操作 ID、HTTP 方法、路径和描述。零匹配返回空数组和退出码 0。命令发现使用本地快照；目标服务实际支持哪些操作取决于其版本和权限。

### 只查看所需的 schema

```sh
langfuse-cli --api-version 4.16.0 --json api schema prompts
langfuse-cli --api-version 4.16.0 --json api schema prompts create
```

按资源或操作过滤可减少传给 Agent 的数据。结果保留参数、请求体、认证要求、别名和弃用信息；未知名称或多余参数以 2 退出。省略范围时返回完整 schema。`__schema`、`__spec` 接受相同范围。

### 保存待审阅的请求计划

```sh
langfuse-cli --api-version 4.16.0 --dry-run --out-file plan.json api prompts create --type text --name draft --prompt 'Hello'
```

`--out-file` 在验证成功后原子替换目标文件，Unix 权限为 0600，自动创建缺少的父目录；目标若为符号链接，将替换链接本身。文件内的 `data` 是计划对象。添加 `--raw` 可直接保存该对象。执行时复用原始请求体和相同的 API 版本，移除 `--dry-run`，并为响应另选路径，避免覆盖计划。

### 选择一个请求体来源

```sh
langfuse-cli --api-version 4.16.0 --dry-run --out-file plan.json api prompts create --body-file prompt.json
```

完整请求体只能来自一次 `--body-json` 或 `--body-file PATH|-`，也可改用支持的字段参数。重复或混合完整请求体来源会在读取文件或 stdin 前以 2 退出。这些规则同样适用于预览、生成 curl 和实际执行。

### 分页读取

```sh
langfuse-cli api prompts list --limit 10 --all=false
langfuse-cli api prompts list --limit 10 --all=true --max-items 50
```

使用 `--all --json` 导出时，读取 `.data.meta.truncated` 判断结果是否完整。如果达到 `--max-items`（默认 1000 条）或 100 次请求上限时仍有数据，CLI 返回已收集的条目，将 `truncated` 设为 `true`，向 stderr 输出提示，并以 0 退出。

默认或 `--all=false` 只发一次请求。`--all` 或 `--all=true` 开启翻页；`--max-items` 只能用于自动翻页，取正的安全整数。显式布尔值写作 `--all=false`。单页请求成功时，服务端可能仍有下一页。

## 版本检查、上游与贡献

`doctor` 附加的 `package` 和 `skill` 检查不会改变连接退出码。`--no-update-check` 跳过 GitHub 版本请求；请求超时或不可用时标为跳过。`LANGFUSE_CLI_RELEASE_API` 可指定可信的发布元数据镜像。`LANGFUSE_CLI_SKILL` 表示 Agent 实际载入的 Skill 版本。配置损坏时可用 `config path` 定位文件。

本项目派生自 [Langfuse 官方 CLI](https://github.com/langfuse/langfuse-cli)，沿用多版本 OpenAPI 快照和一致性测试。迁移时用 `auth login` 或环境变量提供密钥，用 `--out-file` 保存响应，用 `--output` 选格式，用 `skills install` 安装 Skill。

[Langfuse API 参考](https://api.reference.langfuse.com/) · [维护与构建](MAINTENANCE.md) · [一致性测试](conformance/README.md) · [变更记录](CHANGELOG.md) · [贡献者](CONTRIBUTORS.md)

## 离线预览与文件导出

请为 `--out-file` 指定普通文件，避开配置、配置锁和托管凭据。使用 `--all` 按页码导出时，如果总页数缺失、页码不符或提前结束，命令会失败并保留原文件。代理返回 HTML 登录页时，即使 HTTP 状态为 200，连接验证也会失败。

离线预览使用随包的 API 版本。执行分页请求时可以加 --all。

离线生成请求计划。

```sh
langfuse-cli --dry-run --api-version 4.16.0 api prompts list --out-file plan.json
```

配置连接后，执行实际查询并保存结果。

```sh
langfuse-cli --api-version 4.16.0 api prompts list --out-file result.json
```

Tab 补全配置见[Shell 补全](#shell-补全)。

## 许可证

本项目的原创代码和文档采用 [MIT 许可证](LICENSE)。上游代码及第三方组件保留各自原有的许可和版权声明。

本项目保留上游 Langfuse GmbH 的版权和 MIT 许可条款，原始声明随 Skill 一同安装。详见[第三方许可声明](plugins/langfuse-cli/skills/langfuse/THIRD_PARTY_NOTICES.md)。

# langfuse-cli

[English](README.md) · **简体中文**

用终端检索 Langfuse 提示词、观测记录、数据集和评分，也可以在 CI 中调用同一套 API。用具名 profile 区分项目和环境，交互时看表格，脚本读取 JSON。仓库附带 Codex 和 Claude Code 可用的 Agent Skill。

[安装](#安装) · [认证与多环境](#认证与多环境) · [查询 Langfuse](#查询-langfuse) · [Shell 补全](#shell-补全) · [离线发现和预览请求](#离线发现和预览请求)

## 快速开始

使用 Node.js 20+ 安装。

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

`langfuse-cli init` 在交互终端中创建或修复 profile，隐藏输入的 Secret Key。它先验证连接，再保存密钥并激活 profile，最后可按提示安装 Skill。重定向输入或输出时会列出可用的非交互命令。

在 CI 的密钥管理中配置 `LANGFUSE_HOST`、`LANGFUSE_PUBLIC_KEY`、`LANGFUSE_SECRET_KEY`，关闭 shell 跟踪后运行 `langfuse-cli doctor --json`。需要在脚本中持久化 profile 时，可以通过标准输入传递已注入的密钥：

```sh
langfuse-cli profile add production --host https://langfuse.example.com --public-key pk-lf-... --description "Production traces"
langfuse-cli profile use production
printf '%s' "$LANGFUSE_SECRET_KEY" | langfuse-cli auth login --secret-key-stdin
langfuse-cli doctor --json
```

交互运行 `auth login` 会隐藏输入。仅在有意离线配置时使用 `--no-verify`。`config show` 和 `profile show` 只报告密钥是否存在。用 `--profile` 临时选择环境，用 `profile use` 修改默认环境：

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

密钥通过标准输入交给存储工具。使用文件后备存储时 CLI 会提示；也可以用 `LANGFUSE_CREDENTIAL_STORE=file` 显式选择。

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
skills install [--target all|codex|claude]
completion zsh|bash|fish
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
current  name  host                                key
-------  ----  ----------------------------------  ------
         prod  https://langfuse.example.com        stored
*        test  https://langfuse-test.example.com   stored
Profile: test

$ langfuse-cli profile list | jq -r '.data[].name'
prod
test
```

表格的 profile 信息及一般诊断写到 stderr。`doctor` 的检查报告属于结果，写到 stdout。成功时，`--out-file <path>` 将所选格式的结果原子写入文件，stdout 为空。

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
# 只安装到一个 Agent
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

```sh
# zsh：选择 $fpath 已包含的目录
langfuse-cli completion zsh > ~/.zsh/completions/_langfuse-cli
exec zsh

# 若为新目录，在现有 compinit 前加入 $fpath
#   fpath=(~/.zsh/completions $fpath)
# oh-my-zsh 也可使用 ~/.oh-my-zsh/completions
# 该目录一般已在 $fpath 中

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

`--out-file` 在验证成功后原子替换目标文件，Unix 权限为 0600，父目录须已存在；目标若为符号链接，将替换链接本身。文件里是计划对象，不含输出外层结构。执行时复用原始请求体和相同的 API 版本，移除 `--dry-run`，并为响应另选路径，避免覆盖计划。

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

离线生成请求计划。

```sh
langfuse-cli --dry-run --api-version 4.16.0 api prompts list --out-file plan.json
```

配置连接后，执行实际查询并保存结果。

```sh
langfuse-cli --api-version 4.16.0 api prompts list --out-file result.json
```

Tab 补全配置见[Shell 补全](#shell-补全)。

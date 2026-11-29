# web-access

<img src=".claude-plugin/icon.png" alt="" width="96" align="right">

[English](README.md) · [Bahasa Indonesia](README.id.md) · [Changelog](CHANGELOG.md) · MIT 许可证 · [![test](https://github.com/ling9ling7/web-access/actions/workflows/test.yml/badge.svg)](https://github.com/ling9ling7/web-access/actions/workflows/test.yml)

一个零依赖的本地 [MCP](https://modelcontextprotocol.io) 服务器，以 Claude Code 插件形式打包，通过 **[Exa](https://exa.ai) 和 [Tavily](https://tavily.com)** 为 AI 编码代理提供联网能力：

> **本仓库是 [mahdyarief/web-access](https://github.com/mahdyarief/web-access) 的 fork（MIT 许可）。** 此 fork 将 `web_search` 固定为始终返回 **来自 Exa 的 4 条 + 来自 Tavily 的 4 条**（两个分区，不做合并），并移除了 `provider` / `numResults` / `queries` 参数以及 `web_search_exa` / `web_search_tavily` 工具。下文涉及 provider 模式的说明在本 fork 中不适用。

- **网页搜索**：始终并行查询 Exa + Tavily，各 4 条结果。支持域名包含/排除、日期区间与类目、AI 答案与精简摘要。
- **API 密钥轮换**：两家提供商均支持，对被耗尽、限流或无效的密钥做持久化冷却，另可选**每日预算**。
- **以 Markdown 读取网页**：保留链接、表格和代码块。可在长页面中 `find` 到相关片段、一次读取多个 URL，并对 PDF 与 JS 渲染页面回退到 Tavily Extract 或 Exa。Tavily Map/Crawl 可覆盖整个站点。
- **默认安全**：拒绝内网与私有网络地址，含防 DNS 重绑定。下载有大小上限，且不发送任何遥测。
- **GitHub**：搜索仓库、代码、issue、提交与主题，并读取某个仓库的 README、文件或目录。

开箱即用，因为未配置密钥时 Exa 以**免密钥**方式使用。配了密钥能解锁更多能力：

| | 无密钥 | + Exa 密钥 | + Tavily 密钥 |
|---|---|---|---|
| 网页搜索 | ✅ Exa 4 条（匿名） | ✅ Exa REST：原生过滤、`category`、`type` | ✅ + Tavily 4 条：新闻/金融类 |
| 单侧失败 | — | 仅 Exa + 若缺 Tavily 则提示 | ✅ 返回另一侧 + 提示 |
| AI 答案（`includeAnswer`） | — | ✅ Exa `/answer` | ✅ Tavily 答案 |
| `web_get_contents` | ✅ HTML → Markdown | ✅ 另含 PDF 与 JS 页面（Exa 内容） | ✅ 另含 PDF 与 JS 页面（Tavily Extract） |
| `web_extract_tavily`、`web_map`、`web_crawl` | — | — | ✅ |
| `github_search`、`github_read` | ✅ | ✅ | ✅ |

## 目录

- [需求](#需求)
- [安装](#安装)
- [快速上手](#快速上手)
- [工具参考](#工具参考)
- [工作原理](#工作原理)
- [配置](#配置)
- [密钥轮换与冷却](#密钥轮换与冷却)
- [额度与费用](#额度与费用)
- [隐私与安全](#隐私与安全)
- [故障排查](#故障排查)
- [更新与卸载](#更新与卸载)
- [项目结构](#项目结构)
- [开发与发布](#开发与发布)

## 需求

- `PATH` 上需有 **Node.js 18.17 或更新版本**。用 `node -v` 查看。因无任何依赖，无需 `npm install`。
- 安装插件需 **Claude Code**，或任何支持 stdio 服务器的 MCP 客户端。
- 可选：[Tavily API 密钥](https://app.tavily.com)（免费档：1,000 credits/月）、[Exa API 密钥](https://dashboard.exa.ai)，以及用于 GitHub 代码搜索的 [GitHub CLI](https://cli.github.com)（`gh auth login`）。

支持 Windows、macOS 与 Linux。CI 覆盖 Linux 与 Windows 上的 Node 18、20、22。

## 安装

### Claude Code 插件（推荐）

```
/plugin marketplace add ling9ling7/web-access
/plugin install web-access@ling9ling7
```

Claude Code 2.1.275 及以上可用一条命令同时完成：

```
/plugin install web-access --marketplace ling9ling7/web-access
```

安装时 Claude Code 会询问插件选项。**它们全部是可选的**：

| 选项 | 键 | 含义 |
|---|---|---|
| **Tavily API 密钥** | `tavily_api_keys` | `tvly-...` 密钥，逗号分隔，自动轮换。 |
| **Exa API 密钥** | `exa_api_keys` | 逗号分隔。留空则使用 Exa 免密钥模式。 |
| **默认搜索提供商** | `search_provider` | 在本 fork 中被忽略（搜索恒为 4 + 4）。 |

密钥字段被标记为*敏感*。Claude Code 将它们存入你的操作系统凭据库，而非 `settings.json`，且绝不经过聊天。日后修改，运行 `/plugin configure web-access@ling9ling7`，然后重启 Claude Code（或在 `/mcp` 中重新连接 `web-access`）。

从 shell（脚本或 CI）：

```bash
claude plugin marketplace add ling9ling7/web-access
claude plugin install web-access@ling9ling7
echo '{"tavily_api_keys":"tvly-aaa,tvly-bbb"}' \
  | claude plugin configure web-access@ling9ling7 --values-stdin
```

该插件包含：

| 组件 | 名称 | 作用 |
|---|---|---|
| MCP 服务器 | `web-access` | 下方这些工具，以 `mcp__plugin_web-access_web-access__<tool>` 暴露。 |
| 技能 | `web-research` | 教 Claude 针对每类问题使用哪个工具和哪种模式。 |
| 技能 | `/web-access:research <问题>` | 分步、有来源的研究：子问题、多查询搜索、阅读最佳来源、交叉核对，给出带引用的答案。 |
| 技能 | `/web-access:setup` | 引导式密钥配置、状态检查与诊断。 |

### 其他 MCP 客户端

服务器与客户端无关。其配置与状态都在普通文件里，而非任何客户端专属目录。克隆仓库并让你的客户端指向 `server.js`：

```bash
git clone https://github.com/ling9ling7/web-access.git
```

```json
{
  "mcpServers": {
    "web-access": {
      "command": "node",
      "args": ["/absolute/path/to/web-access/server.js"],
      "env": {
        "TAVILY_API_KEYS": "tvly-aaa,tvly-bbb",
        "EXA_API_KEYS": ""
      }
    }
  }
}
```

你也可以省略 `env`，改用[配置文件](#配置)。

## 快速上手

安装后，直接问 Claude：

- *"最新 Node.js 版本改了什么？"* → `web_search` 加 `recency`
- *"读一下 https://example.com/docs/api，总结 auth 部分"* → `web_get_contents` 加 `find: "auth"`
- *"对比这三个定价页"* → `web_get_contents` 加 `urls: [...]`
- *"docs.tavily.com 上有哪些关于 API 的页面？"* → `web_map`
- *"把这个文档站的所有 API 参考页都读了"* → `web_crawl` 加 `selectPaths`
- *"找出用 TypeScript 写的高星 MCP server 仓库，给我看最好的那个 README"* → `github_search`，然后 `github_read`
- *"调研 Bun vs Deno，给我简短答案并标注来源"* → `web_search` 加 `includeAnswer: true`
- `/web-access:research Is Bun production-ready in 2026?` → 完整的研究工作流，带引用

检查配置，运行 `/web-access:setup` 或让 Claude *"run web_access_status"*：

```
## web-access status

**Config file:** `~/.openclaude/web-access.json`

**Exa:** 2 key(s) from env / plugin settings · REST API · keyless fallback on
  - `3f2a91c0…7d1e` — ready
  - `b81e44aa…02cf` — cooling (HTTP 402, 1380 min left)
  - spend this session: $0.0350 over 7 request(s)
  - today (UTC): $0.0350 over 7 request(s) · budget $1

**Tavily:** 1 key(s) from env / plugin settings
  - `tvly-aaaa…zzzz` — ready · credits 150 / 1000 used
  - account plan: Researcher · plan 150 / 1000 used
  - today (UTC): 12 credits over 9 request(s) · budget 100 credits

**State file (cooldowns, daily spend):** `~/.openclaude/web-access-state.json`
**Cache:** 5 entries, TTL 600s, 3 hit(s) / 5 miss(es), 1 duplicate in-flight call(s) shared
```

`includeAnswer: true` 的 `web_search` 结果示例（以下为工具实际输出，保留原文）：

```markdown
**Answer (Tavily):** The Model Context Protocol (MCP) is an open standard …

**Answer (Exa):** MCP is an open-source protocol … Sources: [1](https://…) [2](https://…)

---

## Exa

### [What is the Model Context Protocol (MCP)?](https://modelcontextprotocol.io/docs/getting-started/intro)
_2025-11-25_

MCP (Model Context Protocol) is an open-source standard for connecting AI applications to external …

… 3 more Exa results …

---

## Tavily

### [What is the Model Context Protocol (MCP)?](https://modelcontextprotocol.io/docs/getting-started/intro)

MCP (Model Context Protocol) is an open-source standard for connecting AI applications to external …

… 3 more Tavily results …
```

## 工具参考

每个工具都返回 Markdown 文本。若工具失败，结果会标记 `isError`，错误信息说明要修什么。所有 search、extract、map、crawl 工具都接受 `fresh: true` 以绕过缓存。

### `web_search`

始终并行查询 Exa 和 Tavily，各返回 4 条结果，置于 `## Exa` 与 `## Tavily` 分区。若某家提供商失败，返回另一家的结果并附提示。

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `query` | string | **必填** | 尽量具体：带上产品名、版本号或报错文本。 |
| `site` | string | | 将结果限制在这些域名，如 `docs.python.org` 或 `a.com,b.org`。 |
| `excludeSite` | string[] | | 要排除的域名，如 `["pinterest.com"]`。 |
| `recency` | `day` \| `week` \| `month` \| `year` | | 只要该时间窗口内发布的结果。 |
| `startDate` / `endDate` | `YYYY-MM-DD` | | 明确的日期区间。`startDate` 覆盖 `recency`。 |
| `category` | `news` \| `publication` \| `company` \| `personal site` \| `financial report` \| `people` | | Exa 类目。映射到 Tavily 主题（`news` → news，`financial report` → finance）。用 `company`/`people` 时，Exa 会忽略 site 与日期过滤。 |
| `type` | `auto` \| `lite` \| `deep` | `auto` | Exa 搜索类型：`lite` 最快，`deep` 最详尽（需 Exa 密钥）。 |
| `searchDepth` | `basic` \| `advanced` | `basic` | Tavily 深度：`advanced` 相关性更好，耗 2 credits。 |
| `topic` | `general` \| `news` \| `finance` | `general` | Tavily 主题。 |
| `includeAnswer` | boolean | `false` | 追加 AI 答案：Tavily 答案和/或 Exa `/answer`（各需密钥）。 |
| `maxCharsPerResult` | number | `1200` | 每条结果的摘要长度（100–10000）。 |
| `maxPerDomain` | number | `0` | 每个分区内单一域名最多返回多少条。`0` = 不限。设置 `site` 时不生效。 |
| `livecrawl` | `always` \| `fallback` \| `never` | `fallback` | Exa 新鲜度（`always` = 实时抓取，同时跳过缓存）。 |
| `fresh` | boolean | `false` | 跳过结果缓存。 |

### `web_research`

通过 Exa Agent 做深度多步研究。描述你想要什么；它会从几十个角度搜索、阅读来源并返回有依据的报告。**需 Exa 密钥**（无免密钥模式）。每次运行都要花真钱（见 status 的开销）。

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `query` | string | `query` 或 `run_id` | 研究问题。续跑时省略。 |
| `run_id` | string | | 续跑/收集此前启动的任务。 |
| `effort` | `minimal` … `ultra`，`auto` | `low` | 越高越深也越贵。 |
| `systemPrompt` | string | | 来源偏好、去重规则、输出风格。 |
| `outputSchema` | object | | 校验结构化输出的 JSON Schema。 |
| `budget` | object | | 上限，如 `{ maxCostDollars: 1 }`。Exa 要求 `maxCostDollars >= 1`。 |
| `dataSources` | object[] | | Exa Connect 提供商，如 `[{ provider: "..." }]`。 |
| `previousRunId` | string | | 延续一个已完成的任务（"再找 10 个"）。 |
| `waitSeconds` | number | `55` | 返回 `run_id` 前的内联等待（最大 300）。 |

长任务返回一个 `run_id`：带着它再调一次即可收集结果。结果从不缓存。开销计入 Exa 会话总额与每日预算。

### `web_get_contents`

以 **Markdown** 返回网页内容：标题、链接、表格、列表与带语言标记的围栏代码块。无需任何密钥。见[读取页面](#读取页面)。

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `url` | string | `url` 或 `urls` | `http://` 或 `https://`。拒绝内网地址。 |
| `urls` | string[] | | 最多 10 个 URL 并行读取。失败的 URL 列在 `## Failed:` 下，不影响其余。 |
| `find` | string | | 只返回提及该文本的片段（先精确短语，再其单词）。每条命中显示其 `offset` 与所属标题。适合长页。 |
| `format` | `markdown` \| `text` | `markdown` | `text` 把链接降到纯文本，省 token。 |
| `maxChars` | number | `8000` | 每页返回字符数（500–50000）。多 URL 时默认 ~24000 分摊。 |
| `offset` | number | `0` | 继续读长页。每个被截断的结果以 `call again with offset=N` 结尾。 |
| `fresh` | boolean | `false` | 重新下载页面。否则文档被缓存，翻页与 `find` 不会重复抓取。 |

### `web_extract_tavily`

用 Tavily Extract 一次抽取多个 URL。**需 Tavily 密钥。**

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `urls` | string[] | **必填** | 最多 20 个 `http(s)` URL。单个字符串也可。 |
| `extractDepth` | `basic` \| `advanced` | `basic` | `advanced` 处理表格与内嵌内容，更贵。 |
| `maxCharsPerPage` | number | `8000` | |
| `fresh` | boolean | `false` | |

失败的 URL 会与原因一起列在 `## Failed:` 下。

### `web_map`

用 Tavily Map 列出某站点的 URL（无内容）。在读取文档站前用它找到正确页面。**需 Tavily 密钥。**

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `url` | string | **必填** | 起始根 URL。 |
| `limit` | number | `50` | 1–500 个 URL。 |
| `maxDepth` | number | `1` | 1–5 层链接深度。 |
| `selectPaths` / `excludePaths` | string[] | | 正则路径过滤，如 `["/docs/.*"]`。 |
| `instructions` | string | | 自然语言聚焦点。耗 2× credits。 |
| `allowExternal` | boolean | `false` | 跟随到其它域名的链接。 |
| `fresh` | boolean | `false` | |

### `web_crawl`

用 Tavily Crawl 爬取站点并一次返回多页内容。**需 Tavily 密钥。** 参数与 `web_map` 相同，另加：

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `limit` | number | `10` | 1–50 页。 |
| `extractDepth` | `basic` \| `advanced` | `basic` | |
| `maxCharsPerPage` | number | `3000` | 输出中每页的文本量。用 `web_get_contents` 可完整读某页。 |

在多数被爬页面中重复出现的行（站点横幅、文档目录、页脚等）会被去除，让 `maxCharsPerPage` 花在真实内容上。

### `github_search`

通过 REST API 搜索 GitHub。

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `query` | string | **必填** | 同 github.com/search 语法，如 `mcp server language:typescript stars:>100`。 |
| `type` | `repositories` \| `issues` \| `code` \| `commits` \| `topics` | `repositories` | **代码搜索需要鉴权。** |
| `sort` | string | | 仓库：`stars`、`forks`、`updated`、`help-wanted-issues`。issue：`comments`、`reactions`、`updated`。 |
| `order` | `desc` \| `asc` | `desc` | |
| `perPage` | number | `5` | 1–30 |

鉴权可选，能提升限流额度。token 取自 `GITHUB_TOKEN`，再 `GH_TOKEN`，再 `gh auth token`。

### `github_read`

从 GitHub 仓库读取：README、某文件或目录列表。

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `repo` | string | **必填** | `owner/repo` 或任意 github.com URL，含 `blob`/`tree` 链接如 `https://github.com/o/r/blob/main/src/x.ts`。 |
| `path` | string | | 仓库中的文件或目录。省略则读 README。 |
| `ref` | string | 默认分支 | 分支、标签或提交。 |
| `find` | string | | 只返回文件中提及该文本的部分。 |
| `maxChars` / `offset` | number | `12000` / `0` | 长文件翻页。 |

私有仓库需 `GITHUB_TOKEN` 或 `gh auth login`。二进制文件不显示。超过 1 MB 的文件以原始方式下载。

### `web_access_status`

无参数。显示：
- 正在使用的配置文件
- 各密钥数量及来源（掩码密钥及其冷却状态）
- 每个密钥及账户的**剩余 Tavily credits**（来自 Tavily `/usage` 端点，缓存 10 分钟）
- 本会话的 **Exa 开销**（由 Exa `costDollars` 累加）
- 各提供商**当日开销**及[每日预算](#每日预算)（若已设）
- 状态文件与缓存统计

从不会显示完整密钥。

## 工作原理

### 固定 4 + 4 搜索

每次 `web_search` 都并行查询 Exa 和 Tavily，返回各自的前 4 条，渲染为 `## Exa` 与 `## Tavily` 分区。没有 provider 模式：结果不跨提供商合并或去重，因此被两家同时命中的 URL 会出现在两个分区里。若某家失败（或 Tavily 无密钥），返回另一侧并附提示；只有两家都失败时才报错。

### Exa：REST 与免密钥

- **配了 Exa 密钥**：请求走 `api.exa.ai` 的 REST API。可获得原生 `includeDomains`、`startPublishedDate`、`category` 过滤，`type` 选择，基于高亮的小摘要，`/answer`，以及精确的按请求计费。
- **无密钥**：请求走 Exa 的托管 MCP 端点，可匿名使用但有限流。REST API 没有免费的免密钥模式。
- **当所有密钥都被拒或冷却中**：会做一次免密钥尝试，除非 `exa.keylessFallback` 为 `false`。

### 读取页面

`web_get_contents` 会尝试最便宜且可行的方式：

1. **直接抓取**（免费）。
   - 拒绝内网与私有地址。该检查在每个重定向跳上运行，并在 socket 实际连接的 IP 上再校验一次。
   - 下载满 25 MB 即停。
   - 解码 gzip/deflate/brotli 与页面声明的字符集。
   - 用内置解析器把 HTML 转成 **Markdown**：
     - 主内容：当 `<article>` / `<main>` 含足够文本时采用。
     - 丢弃：导航、cookie 与同意横幅、广告、分享按钮、隐藏元素、编辑链接、引用标记与永久链接锚点。
     - 保留：标题、绝对链接、粗斜体、行内代码、带语言的围栏代码块、嵌套列表、引用块与表格。
2. **Tavily Extract**：仅在配了 Tavily 密钥时，用于直接抓取失败（被拦、超时、HTTP 错误）、URL 是 **PDF** 或别的文档、或页面产出不足 ~300 字符（通常 JS 渲染）的情况。
3. **Exa 内容**：在同样的情形下、且 Tavily 未配置或读不到该页时，用 Exa 密钥。

内网 URL 从不会发给任何提供商。整份文档被缓存，所以用 `offset` 翻页或用 `find` 搜索只算一次下载。

### 缓存

- **保留什么**：成功结果，存内存 `cacheTtlSeconds` 久（默认 600）。以"工具 + 参数"为键，忽略参数顺序与首尾空白。错误从不缓存。
- **绕过**：`fresh: true` 或 `livecrawl: "always"`。
- **容量**：最多 200 条；最旧优先淘汰。
- **并行去重**：仍在运行的相同请求共享一次上游调用，即使缓存关闭也只计费一次。
- **跨重启**：设 `"cachePersist": true` 可把结果也存到配置文件旁的 `web-access-cache.json`（或 `WEB_ACCESS_CACHE_FILE`），并在后续会话中复用直到过期。整份文档及超过 256 KB 的结果只留在内存。

## 配置

### 密钥来源

密钥按"哪个来源有就用哪个"加载，两家提供商分别处理：

1. **环境变量 / 插件设置**：`TAVILY_API_KEYS`（或 `TAVILY_API_KEY`）与 `EXA_API_KEYS`（或 `EXA_API_KEY`）。多个密钥用逗号分隔。Claude Code 插件用其选项填充这些变量。
2. **配置文件**：`~/.openclaude/web-access.json`，见下文。
3. **旧版文件**：`~/.openclaude/exa_keys.json` 与 `~/.openclaude/tavily_keys.json`（可用 `EXA_KEYS_FILE` / `TAVILY_KEYS_FILE` 改路径）。

`web_access_status` 显示当前用的是哪个来源。

### 配置文件

默认路径 `~/.openclaude/web-access.json`。用 `WEB_ACCESS_CONFIG=/path/to/file.json` 覆盖。复制 [`web-access.example.json`](web-access.example.json) 起步：

```json
{
  "cacheTtlSeconds": 600,
  "cachePersist": false,
  "exa": {
    "keylessFallback": true,
    "timeoutMs": 45000,
    "dailyBudgetUsd": 1,
    "keys": ["your-exa-key-1", "your-exa-key-2"]
  },
  "tavily": {
    "timeoutMs": 45000,
    "dailyCreditBudget": 100,
    "keyless": false,
    "keys": ["tvly-your-key-1", "tvly-your-key-2"]
  },
  "fetch": {
    "allowPrivateNetwork": false,
    "maxBytes": 26214400
  }
}
```

| 设置 | 默认 | 含义 |
|---|---|---|
| `cacheTtlSeconds` | `600` | 缓存寿命。`0` 关闭缓存。 |
| `cachePersist` | `false` | 把结果存到配置文件旁的 `web-access-cache.json`，跨会话复用。 |
| `exa.keys` | `[]` | Exa API 密钥。没有则以免密钥方式运行 Exa。 |
| `exa.keylessFallback` | `true` | 当所有密钥被拒或冷却中时做一次免密钥尝试。设 `false` 则直接失败。 |
| `exa.timeoutMs` | `45000` | 单个 Exa 请求跨所有尝试的总时间预算。 |
| `exa.dailyBudgetUsd` | 无 | keyed Exa 调用的[每日预算](#每日预算)，单位美元。 |
| `tavily.keys` | `[]` | Tavily API 密钥（`tvly-...`）。除非开启 `tavily.keyless`，否则至少一个密钥才启用 Tavily。 |
| `tavily.timeoutMs` | `45000` | 单次 Tavily 搜索的时间预算（extract: 90 秒，map/crawl: 160 秒）。 |
| `tavily.dailyCreditBudget` | 无 | 以 Tavily credits 计的[每日预算](#每日预算)。 |
| `tavily.keyless` | `false` | 可选：未配密钥时，对 search 与 extract 用 Tavily 免密钥模式。它按 IP 限流且每日额度小；map 与 crawl 仍需密钥。 |
| `fetch.allowPrivateNetwork` | `false` | 允许 `web_get_contents` 读取 localhost 与内网 URL，如本地开发文档。 |
| `fetch.maxBytes` | `26214400` | 直接抓取的下载上限（25 MB）。 |

`"exa"` 与 `"tavily"` 也可以只是密钥数组。文件**改动后会自动重新读取**，无需重启。

### 状态文件

密钥冷却与当日开销存到**配置文件旁的 `web-access-state.json`**（默认 `~/.openclaude/web-access-state.json`），因此可跨重启保留并在并发会话间共享。文件只含密钥的短 SHA-256 指纹，**从不存密钥本身**。它是普通文件，不绑定任何 MCP 客户端。用 `WEB_ACCESS_STATE_FILE=/path/to/file.json` 迁移，或 `WEB_ACCESS_STATE_FILE=off` 仅保留在内存。

### 每日预算

这些设置限制代理每个 UTC 日的开销：

```json
{ "tavily": { "dailyCreditBudget": 100 }, "exa": { "dailyBudgetUsd": 1 } }
```

- **如何计数**：以 API 回报为准，因此精确。Tavily 每次返回 `usage.credits`，Exa 返回 `costDollars`。存于状态文件，所有会话共享。
- **到预算时**：对相应提供商的调用被拒，直到 UTC 00:00。`web_search` 仍返回另一家的 4 条结果并附提示。
- **查看**：`web_access_status` 在预算旁显示当日开销。
- **默认**：无预算，即无限制。

### 环境变量

| 变量 | 用途 |
|---|---|
| `TAVILY_API_KEYS` / `TAVILY_API_KEY` | Tavily 密钥（逗号分隔）。 |
| `EXA_API_KEYS` / `EXA_API_KEY` | Exa 密钥（逗号分隔）。 |
| `WEB_SEARCH_PROVIDER` | 本 fork 中忽略。 |
| `WEB_ACCESS_CONFIG` | 配置文件路径。 |
| `WEB_ACCESS_STATE_FILE` | 状态文件（冷却、当日开销）路径，或 `off`。 |
| `WEB_ACCESS_CACHE_FILE` | 持久缓存文件路径（`cachePersist` 开启时）。 |
| `EXA_KEYS_FILE` / `TAVILY_KEYS_FILE` | 旧版密钥文件路径。 |
| `GITHUB_TOKEN` / `GH_TOKEN` | `github_search` 与 `github_read` 的 GitHub token。 |

空值与未填充的占位符（如 `${user_config.tavily_api_keys}`）会被忽略。

### 旧版密钥文件格式

为兼容现有配置仍支持这些：

```jsonc
["key-1", "key-2"]                      // 纯数组
{ "keys": ["key-1", "key-2"] }          // 含 keys 的对象
{ "account1": "key-1", "acc2": "key-2" } // 具名值（Exa：仅 UUID 密钥）
```

## 密钥轮换与冷却

- **轮询（round-robin）**：每个请求从下一个密钥开始，使用量在各密钥间均匀分布。
- **密钥出错时重试**：某密钥被拒时，同一请求转到下一个密钥，被拒密钥进入冷却：

  | 状态 | 含义 | 冷却 |
  |---|---|---|
  | 429 | 限流 | 1 分钟，或按响应 `Retry-After` 更长（最多 1 小时） |
  | 402 / 432 / 433 | credits 耗尽，或超出预算/计划/按量上限 | 24 小时 |
  | 401 | 无效密钥 | 6 小时 |

- **403 不会冷却密钥。** Tavily 用 403 表示"URL 不支持"，Exa 用于违禁内容或已禁用的功能。都不是密钥的错，因此请求直接失败而非耗尽密钥。
- **其它失败**：网络错误与 5xx 也会转到下一次尝试，但不冷却。其它错误（如 400 坏请求）快速失败。
- **时限**：所有尝试共享一个时间预算（`timeoutMs`），请求不会挂几分钟。
- **持久化**：冷却写入[状态文件](#状态文件)。

## 额度与费用

| 操作 | Exa | Tavily |
|---|---|---|
| `web_search`（恒 4 + 4） | 1 次搜索（免密钥时免费） | 1 次搜索（`basic` 1 credit，`advanced` 2 credits） |
| `web_research` | 按次，随 effort 变化（minimal 约 $0.01） | 无 |
| `includeAnswer` | +1 次 `/answer`（需密钥） | 答案已含在搜索里 |
| `web_get_contents` | 仅在无 Tavily 时作为回退：Exa `/contents` | 仅作为回退使用：每 5 页 1 credit |
| `web_extract_tavily` | 无 | 每 5 个 URL 1 credit（basic），advanced 每 5 个 2 credit；失败 URL 免费 |
| `web_map` | 无 | 每 10 页 1 credit（带 `instructions` 则 2） |
| `web_crawl` | 无 | map + extract，如 10 页 basic ≈ 3 credits |
| 缓存命中 | 无 | 无 |

Credits 数字取自撰写时 Tavily 的 credits 文档；Exa 按请求以美元计费。两者都可能变化，请查看 [Tavily credits 页](https://docs.tavily.com/documentation/api-credits) 与 [Exa 计费页](https://exa.ai/docs/admin/billing)。`web_access_status` 显示你真实的 Tavily 用量与 Exa 开销。要给两者设硬上限，用[每日预算](#每日预算)。

## 隐私与安全

- **会离开你机器的**：
  - 搜索查询发往 Exa（`api.exa.ai` 或 `mcp.exa.ai`）与/或 Tavily（`api.tavily.com`）
  - 你读取的 URL **直接从你的机器**抓取，或在用回退时发往 Tavily Extract / Exa 内容
  - GitHub 查询发往 `api.github.com`
- **无遥测**：不发送任何到别处。写出的文件是[状态文件](#状态文件)（存密钥指纹而非密钥，及当日开销），以及仅当开启 `cachePersist` 时的结果缓存。
- **密钥**：插件密钥由 Claude Code 存入你的 OS 凭据库。密钥从不记录日志，`web_access_status` 只显示掩码密钥。
- **SSRF 防护**：抓取到的页面不可信，可能试图诱导模型去请求内网服务。默认下 `web_get_contents` 拒绝：
  - `localhost`
  - 私有与链路本地地址段，含云元数据地址 `169.254.169.254`
  - `.local` / `.internal` 主机
  - 解析到以上任一的域名，每次重定向都再检查

  地址在 socket 连接时也会校验（钉住的 DNS 查找），因此 DNS 重绑定的应答无法在"检查"与"连接"之间夹带进来。内网 URL 从不转发给 Tavily 或 Exa。只解析到保留地址（`0.0.0.0`、基准测试、组播）的域名会拒绝直接抓取，但仍会尝试 Tavily/Exa（它们在自己的网络里解析）。
- **资源限制**：直接抓取在 25 MB（`fetch.maxBytes`）处停止。
- **配置文件**：`~/.openclaude/web-access.json` 是纯文本。请保密，切勿提交。本仓库 `.gitignore` 已排除它、状态文件与旧版密钥文件。
- **密钥泄露**：若密钥进了聊天、日志或提交，请到提供商后台轮换它。

## 故障排查

| 现象 | 原因与修复 |
|---|---|
| `web-access` 没出现在 `/mcp`，或显示失败 | Node.js 不在 `PATH` 或低于 18.17。运行 `node -v`，装更新 Node，重启 Claude Code。 |
| `No Tavily API keys configured` | Tavily 可选。用 `web_search`（Exa 免密钥可用），或用 `/plugin configure web-access@ling9ling7` 加密钥。 |
| 配了密钥但 `web_access_status` 仍显示无 | 运行 `/plugin configure` 后重启 Claude Code，因为插件选项在服务器启动时传入。也检查 Tavily 密钥是否以 `tvly-` 开头。 |
| `All Tavily keys are cooling down` | 所有密钥都碰到限流或额度上限。用 `web_access_status` 看剩余时间与 credits，或加密钥。期间仍会返回 Exa 结果。想提前清冷却，删掉状态文件。 |
| `Exa error 429`（免密钥 Exa） | 触发匿名限流。加 Exa 密钥（期间仍返回 Tavily 结果）。 |
| `Exa error 403`（免密钥 Exa） | 免密钥 Exa 需直接 IPv4 连接。IPv6 或代理会被拒。加 Exa 密钥。 |
| `refusing to fetch internal address …` | 这是 SSRF 防护。要读本地/内网文档，设 `"fetch": {"allowPrivateNetwork": true}`。 |
| `request timed out` | 网络或提供商慢。重试，或调大 `timeoutMs`。 |
| `PDF documents are not supported by the direct fetcher` | 加 Tavily 或 Exa 密钥。PDF 会被自动抽取。 |
| 某页几乎没文本 | 页面多半是 JS 渲染。配了 Tavily 或 Exa 密钥会自动重试；否则换来源。 |
| `Daily Tavily budget reached` / `Daily Exa budget reached` | 你的[每日预算](#每日预算)用尽。UTC 00:00 重置。期间仍返回另一家结果。 |
| `daily_cap_reached`（`tavily.keyless`） | Tavily 免密钥模式按 IP 有小的每日上限。加 Tavily 密钥。 |
| 某站部分结果缺失 | 你传了 `maxPerDomain`，它会隐藏同域名的多余结果（结果里会说明数量）。去掉它或改用 `site`。 |
| map/crawl 时 `Tavily error 403` | Tavily 不支持该 URL。对单个页面用 `web_get_contents`。 |
| `GitHub API requires authentication` | 代码搜索总是需鉴权。运行 `gh auth login` 或设 `GITHUB_TOKEN`。 |
| 结果看起来过期 | 传 `fresh: true`，或把 `cacheTtlSeconds` 设 `0`。 |

服务器日志写到 stderr，会出现在你的 MCP 客户端的服务器日志里。包含启动摘要、密钥轮换与回退。

## 更新与卸载

```
/plugin marketplace update ling9ling7
/plugin update web-access@ling9ling7
```

更新后重启 Claude Code。要移除插件：

```
/plugin uninstall web-access@ling9ling7
/plugin marketplace remove ling9ling7
```

你的配置、状态与缓存文件（`~/.openclaude/web-access*.json`）保持不动。不再需要就自行删除。

## 项目结构

```
.claude-plugin/
  plugin.json         插件清单 + userConfig（密钥）
  marketplace.json    列出本插件的 "ling9ling7" 市场
  icon.png
.github/workflows/    CI：Node 18/20/22 × Linux/Windows 测试、清单校验
.mcp.json             MCP 服务器定义（把插件选项作为 env 传入）
skills/
  web-research/       何时用哪个工具
  research/           /web-access:research（带引用的多步研究）
  setup/              /web-access:setup
server.js             stdio JSON-RPC / MCP 入口
tools.js              工具 schema + 注解，固定 4+4 搜索、答案、status
config.js             配置文件 + 环境变量助手（热加载）
exa-client.js         Exa REST（有密钥）+ MCP（免密钥）客户端，/answer、/contents、开销
exa-rotator.js        Exa 密钥加载 + 轮询
tavily-client.js      Tavily search/extract/map/crawl/usage、免密钥模式、credits
tavily-rotator.js     Tavily 密钥加载 + 轮询
key-health.js         每密钥冷却、状态文件、掩码
budget.js             当日开销跟踪 + 预算
cache.js              TTL 缓存、在途共享、可选磁盘持久化
formatter.js          结果模型、过滤、排序融合、域名上限、crawl 去重
web-fetcher.js        直接抓取：钉住 transport、重定向、大小上限、find、翻页
html-markdown.js      HTML 解析器 + Markdown 渲染（主内容、去样板）
url-guard.js          SSRF 防护（URL 检查 + 连接时钉住查找）
github-client.js      GitHub 搜索 + 读取（README、文件、目录）
test/                 node:test 测试套件（mock API + 本地 HTTP 服务器）
```

## 开发与发布

```bash
git clone https://github.com/ling9ling7/web-access.git
cd web-access
npm test                          # 完全 mock：无网络、无密钥
claude plugin validate .          # 校验插件清单
claude plugin validate .claude-plugin/marketplace.json
```

要在 Claude Code 里试本地改动，把该文件夹加为市场：`/plugin marketplace add ./path/to/web-access`。

**发布新版本：**

1. 在 `.claude-plugin/plugin.json` 与 `package.json` **两处**都更新 `version`。Claude Code 用插件版本检测更新，CI 会校验两者一致。
2. 往 [`CHANGELOG.md`](CHANGELOG.md) 加一条。
3. 运行 `npm test` 与 `claude plugin validate .`。
4. 提交、推送，可选用 `claude plugin tag .` 打 tag。

Issue 与 PR 欢迎到 [github.com/ling9ling7/web-access](https://github.com/ling9ling7/web-access/issues)。

## 许可证

[MIT](LICENSE) © mahdyarief & ling9ling7

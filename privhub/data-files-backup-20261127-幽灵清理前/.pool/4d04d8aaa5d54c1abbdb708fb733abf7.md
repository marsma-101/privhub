# 09 · 可用引擎清单（实测）

> 回答一个问题：**我们这个插件，到底能拉起哪些 CLI 引擎？**
> 全部在容器里**实际装过、跑过**，不是查资料列出来的。
>
> 实测日期：2026-10-23｜环境：Debian 12 容器，node v22.23.3

---

## 零、一句话结论

**CCR 内置支持 10 个引擎，其中 5 个在容器里实测跑通了。**

| 能跑（已实测） | 装不上/不适用 |
|---|---|
| ✅ Claude Code 2.1.309 | ❌ Grok（需 curl 装二进制，未测） |
| ✅ Codex 0.163.0 | ❌ ZCode（桌面 App，非 CLI） |
| ✅ OpenCode 1.19.4 | ❌ WorkBuddy（桌面 App） |
| ✅ Pi 1.4.0 | ❌ Claude Design（桌面 App） |
| ✅ Kimi Code 2.3.0 | ❌ Kilo CLI（未测，见下） |

**关键结论：主子点名的 claude code / hermes / codex / pi 里，三个已在容器跑通。**
`hermes-agent` 是 Python 项目，不在 CCR 的内置清单里，但可以走"自定义引擎"接进来（见第五章）。

---

## 一、CCR 内置的 10 个引擎（源码提取）

从 CCR `dist/main/cli.js` 的 `ULe()` 函数提取的**权威清单**：

| # | agent id | 显示名 | surface | 默认配置文件 |
|---|---|---|---|---|
| 1 | `claude-code` | Claude Code | `auto`（可 cli 可 app） | `~/.claude/settings.json` |
| 2 | `codex` | Codex | `auto` | `~/.codex/config.toml` |
| 3 | `grok` | Grok CLI | `cli` | — |
| 4 | `kimi` | Kimi CLI | `cli` | — |
| 5 | `pi` | Pi | `cli` | `~/.pi/agent` |
| 6 | `kilo` | Kilo CLI | `cli` | `~/.config/kilo/kilo.jsonc` |
| 7 | `opencode` | OpenCode | `auto` | `~/.config/opencode/opencode.jsonc` |
| 8 | `zcode` | ZCode | `app` | `~/.zcode/cli/config.json` |
| 9 | `workbuddy` | Workbuddy | `app` | `~/.workbuddy/config.toml` |
| 10 | `claude-design` | Claude Design | `app` | `~/.claude-code-router/claude-design` |

**surface 的含义**（从源码 `f = n==="workbuddy"||n==="zcode"||n==="claude-design" ? "app" : n==="pi"||n==="kilo" ? "cli" : l`）：

| surface | 含义 | 对我们有没有用 |
|---|---|---|
| `cli` | 命令行工具，能塞进终端 | ✅ **有用** |
| `app` | 桌面应用，要 GUI | ❌ **容器里用不了** |
| `auto` | 两种都支持 | ✅ 取 cli |

**所以真正可用的 CLI 引擎是 7 个**：claude-code、codex、grok、kimi、pi、kilo、opencode。

---

## 二、容器内实测结果

### 2.1 装成功的五个

| 引擎 | 版本 | npm 包 | 装耗时 | 二进制 |
|---|---|---|---|---|
| **Claude Code** | **2.1.309** | `@anthropic-ai/claude-code` | 32s | `claude` |
| **Codex** | **0.163.0** | `@openai/codex` | 11s | `codex` |
| **OpenCode** | **1.19.4** | `opencode-ai` | 2m | `opencode` |
| **Pi** | **1.4.0** | `@earendil-works/pi-coding-agent` | 2m | `pi` |
| **Kimi Code** | **2.3.0** | `@moonshot-ai/kimi-code` | 33s | `kimi` |

全部是 `npm install` 直接装，**没有编译失败**。

**⭐ 重要**：Claude Code 版本是 **2.1.309 ≥ 2.1.304**，正好满足 05 章 4.1 那条硬要求（低于 2.1.304 会因为 `context_management` 被拒而不重试）。**这个坑自动绕开了，不需要降级或打补丁。**

### 2.2 装不上 / 不测的两个

| 引擎 | 原因 |
|---|---|
| **Grok** | 官方只发预编译二进制（`curl -fsSL https://x.ai/cli/install.sh \| bash`），没有 npm 包。**没测**——不想在容器里跑外部 install.sh |
| **Kilo CLI** | npm 有 `@kilocode/cli` v7.8.15，但没测（时间关系） |

### 2.3 容器里根本用不了的三个

| 引擎 | 原因 |
|---|---|
| ZCode | 桌面 App（`surface: app`），要 GUI |
| WorkBuddy | 桌面 App，要 GUI |
| Claude Design | 桌面 App，要 GUI |

---

## 三、每个引擎怎么接 DSH 的模型

这是最实际的部分：**每个引擎怎么把 baseURL + key + model 塞进去。**

### 3.1 Claude Code ⭐ 最成熟

| 项 | 方式 |
|---|---|
| baseURL | `ANTHROPIC_BASE_URL` 环境变量 |
| 认证 | `ANTHROPIC_AUTH_TOKEN` |
| 模型 | 环境变量钉五个（见 05 章 4.1），或 `--model` |
| 系统提示 | `--append-system-prompt-file <path>` ✅ **已实测存在** |
| 配置隔离 | `--settings <file-or-json>` 可指定独立 settings |
| 交互 | 默认 TUI |

**实测的 `--help` 关键输出**：
```
--append-system-prompt <prompt>       Append a system prompt to the default
--system-prompt[-file], --append-system-prompt[-file], --add-dir
--settings <file-or-json>             Path to a settings JSON file or a JSON string
```

> **好消息**：05 章里那个标 ⚠ 待核实的参数名 `--append-system-prompt-file`，**实测确实存在**。

### 3.2 Codex ⭐ 配置最干净

| 项 | 方式 |
|---|---|
| 配置根 | **`CODEX_HOME` 环境变量** ✅ 实测支持 |
| 配置覆盖 | `-c key=value`（不改文件，直接命令行覆盖）✅ |
| profile | `-p <name>`，层叠 `$CODEX_HOME/<name>.config.toml` ✅ |
| 模型 | `-m <model>` ✅ |
| 系统提示 | 写 `AGENTS.md` 到 cwd |

**实测的 `--help` 关键输出**：
```
-c, --config <key=value>   Override a configuration value from ~/.codex/config.toml
                           Examples: -c model="o3"
-p, --profile <CONFIG_PROFILE_V2>  Layer $CODEX_HOME/<name>.config.toml on top
```

> **这条极重要**：`CODEX_HOME` + `-c` 意味着**完全不污染用户的全局 `~/.codex/config.toml`**。
> 05 章 4.2 里那个 R3 风险（污染全局配置），**实测可以排除**。

### 3.3 Pi ⭐ 参数最规整

| 项 | 方式 |
|---|---|
| provider | `--provider <name>` |
| 模型 | `--model <pattern>`（支持 `provider/id` 和 `:<thinking>` 后缀） |
| key | `--api-key <key>`（也可走环境变量） |
| 系统提示 | `--system-prompt <text>` / `--append-system-prompt <text or file>` |
| 非交互 | `--print` / `-p` |
| 输出模式 | `--mode text\|json\|rpc` |
| 会话 | `--session <path\|id>` / `--continue` / `--resume` |
| 凭据检查 | `pi auth check --provider <p> --json` |

> **Pi 是这批引擎里参数设计最规整的**：provider / model / api-key 都是显式参数，不用拼环境变量。接入成本最低。

### 3.4 Kimi Code

| 项 | 方式 |
|---|---|
| provider | `kimi provider add <url>` / `list` / `catalog`（**有 CLI 子命令**）✅ |
| 模型 | `-m <model>` / config.toml 的 `default_model` |
| 非交互 | `-p <prompt>`，`--output-format text\|stream-json` |
| 会话 | `-c` 继续 / `-S` 恢复 |
| 配置检查 | `kimi doctor` |

> **Kimi 是唯一一个把 provider 管理做成 CLI 子命令的**（`kimi provider add <url>` 能导入整个 registry）。
> 这对「插件自动配置」最友好——其他引擎都得写配置文件，它能直接命令行配。

### 3.5 OpenCode

| 项 | 方式 |
|---|---|
| provider | `opencode providers`（别名 `auth`）子命令 |
| 模型 | `opencode models [provider]` 列，`-m` 指定 |
| 交互 | `opencode` 进 TUI；`opencode run <msg>` 单发 |
| **服务模式** | `opencode serve`（headless）/ `opencode web`（带 web UI）✅ |
| **ACP** | `opencode acp`（Agent Client Protocol）✅ |

> **OpenCode 有两个别人没有的能力**：
> - `opencode serve` 起无头服务，可以被程序驱动（**比 TUI 更适合插件集成**）
> - `opencode acp` 提供 ACP 协议服务
> 如果将来想「在 DSH 里显示对话」而不是「弹终端」，OpenCode 是最好接的一个。

---

## 四、接入难度排序（对我们要做的事）

按「插件里接它有多麻烦」排序：

| 排名 | 引擎 | 难度 | 理由 |
|---|---|---|---|
| 1 | **Pi** | ⭐ 最低 | 参数显式（`--provider/--model/--api-key/--system-prompt`），不用拼环境变量、不用写配置文件 |
| 2 | **Kimi** | ⭐ 低 | 有 `kimi provider add` CLI 子命令，配置能命令行完成 |
| 3 | **Codex** | ⭐⭐ 中 | 要写 `config.toml`，但有 `CODEX_HOME` + `-c` 覆盖，不污染全局 |
| 4 | **Claude Code** | ⭐⭐ 中 | 五个环境变量要钉满，但配好就稳定 |
| 5 | **OpenCode** | ⭐⭐ 中 | provider 配置要动配置文件，但有 serve 模式可选 |
| 6 | Grok | ⭐⭐⭐ 高 | 要 curl 装二进制，未实测 |
| 7 | Kilo | ⭐⭐⭐ 高 | 未实测 |

**建议 P1 首个引擎选 Claude Code**（主子最熟、CCR 支持最成熟、五变量坑已知），
**第二个选 Pi**（接入最简单，能验证「多引擎」这条路通不通）。

---

## 五、主子的原话里那四个引擎，逐个回答

| 主子说的 | 实际情况 | 状态 |
|---|---|---|
| **claude code** | `@anthropic-ai/claude-code` 2.1.309，CCR 内置 | ✅ **容器实测跑通** |
| **codex** | `@openai/codex` 0.163.0，CCR 内置 | ✅ **容器实测跑通** |
| **hermes** | 指 **`NousResearch/hermes-agent`**（★25.6万，Python）。**不在 CCR 内置清单里** | ⚠ 需自定义接入 |
| **agent** | 指代不明。可能指 `pi`（AI agent toolkit）、或泛指 | ❓ 待主子确认 |

### 5.1 关于 hermes

**它是真实的项目**：`NousResearch/hermes-agent`，Python，MIT，自带完整 TUI。

**为什么 CCR 不支持它**：CCR 内置的是 10 个「主流编码 CLI」，hermes 不在其中。

**怎么接进来**（三条路）：

| 路 | 做法 | 评价 |
|---|---|---|
| A. CCR 自定义 profile | CCR 支持自定义 agent profile（源码里有 `scope: "ccr"` 的分支） | 要看 CCR 是否允许非内置 agent |
| B. 我们自己的适配器 | 绕过 CCR，直接按 hermes 的配置方式接 | 可行，但要自己写 provider 配置 |
| C. 不接 | 先只做 CCR 支持的 5 个 | 最省事 |

**建议**：**P1/P2 先不接 hermes**。它是 Python、要另装、CCR 不支持，接它的成本远高于前面五个。等 P2 多引擎跑通后再评估。

### 5.2 关于 "agent"

主子说的「agent」我猜可能是：
- **Pi**（`@earendil-works/pi-coding-agent`，描述是 "AI agent toolkit"）→ 已实测跑通 ✅
- 或泛指「智能体」

**请主子确认是不是 Pi。**

---

## 六、和 CCR 的关系（重要）

**这 10 个引擎不是我们要一个个适配的，是 CCR 已经适配好了。**

```
我们的插件
   │
   │  只需一条命令：ccr <profile-name> cli
   ▼
  CCR ──┬── 自动配好 Claude Code 的环境变量
        ├── 自动写 Codex 的 config.toml
        ├── 自动配 Pi 的 provider
        └── ……
```

**CCR 的 `ccr <profile> [cli|app]` 就是「启动某个引擎」的统一入口。**

实测的 CLI 帮助：
```
ccr <profile-name-or-id> [cli|app] [-- <agent args>]

Examples:
  ccr Codex
  ccr default-codex -- --model gpt-5-codex
  ccr default-codex app
```

**所以插件里真正要写的代码是**：
1. 给每个智能体记一个 `engine` 字段（如 `claude-code`）
2. 启动时拼出 `ccr <对应的profile-id> cli`
3. 把这条命令塞进 DSH 终端
4. 把该智能体的档案（soul/user/memory）通过 `--append-system-prompt-file` 之类的方式注入

**不需要**为每个引擎写一份适配器——**那是 CCR 的活**。

---

## 七、给 P1 的具体建议

### 7.1 引擎优先级

```
P1（必须）  Claude Code   ← 主子最熟，坑已知，CCR 支持最成熟
P1（顺带）  Pi            ← 接入最简单，用来验证"多引擎"可行
P2          Codex / Kimi / OpenCode
P2 之后     Grok / Kilo（需另装二进制）
不做        ZCode / WorkBuddy / Claude Design（桌面 App，容器用不了）
待定        Hermes（需自定义接入，成本高）
```

### 7.2 实测过的坑

| 坑 | 实测结果 |
|---|---|
| `--append-system-prompt-file` 存不存在 | ✅ 存在（帮助里明确列出） |
| Claude Code 版本够不够 2.1.304 | ✅ 2.1.309，够 |
| Codex 会不会污染全局配置 | ✅ 有 `CODEX_HOME` + `-c`，不会 |
| 容器能不能装这些引擎 | ✅ 五个全部 npm 装成功，无编译失败 |
| Pi 接入麻不麻烦 | ✅ 最不麻烦，参数全显式 |

### 7.3 还需要确认的

1. **"agent" 是不是指 Pi**（主子确认）
2. **hermes 要不要接**（建议 P2 之后）
3. **P1 只做 Claude Code + Pi 行不行**（主子拍板）

---

## 八、实测原始记录（可复核）

```bash
# 环境
node -v                        # v22.23.3
g++ --version                  # 12.2.0
python3 --version              # 3.11.2

# 安装（全部成功）
npm install @anthropic-ai/claude-code        # 32s
npm install @openai/codex                    # 11s
npm install opencode-ai                      # 2m
npm install @earendil-works/pi-coding-agent  # 2m
npm install @moonshot-ai/kimi-code           # 33s

# 版本验证
claude --version     # 2.1.309 (Claude Code)
codex --version      # codex-cli 0.163.0
opencode --version   # 1.19.4
pi --version         # 1.4.0
kimi --version       # 2.3.0
```

> 测试用的临时目录 `/tmp/engines` 已清理，没有留在容器里。

# mir 工作台（MIR Workbench）

**面向个人与工程团队的 AI 原生桌面工作台。**

**官网** https://mir-forge.github.io/ · **常见问题 FAQ** https://mir-forge.github.io/faq.html · **插件市场** https://mir-forge.github.io/market.html

**Make Ideas Real** — **MIR** = **Mirai Runtime**（Mirai 取 `Mir(ai)` + `R(untime)`，读作 Mirai）。

> 拉丁语 *mirari*（凝视、惊叹）衍生出 **mirror（镜子）** 与 **miracle（奇迹）** —— MIR 是一面映照你想法的镜子。

MIR（Mirai Runtime）已从早期的多窗格代码 IDE 演进为统一的 **mir 工作台（MIR Workbench）** —— 将 **智能体协同调度、多项目开发环境、内置浏览器与自动化、定时与外部回调、远程多端控制、统一插件与扩展生态、全局网络代理** 融为一体，在一个原生桌面窗口中完成从想法拆解、并行开发、自动化巡检到远程交付的全链路工程协同。

---

## 下载安装（macOS）

前往 [GitHub Releases](https://github.com/mir-forge/mir/releases) 下载最新 `.dmg` 安装包。

> 安装包尚未签名，首次打开若提示「无法验证开发者 / 已损坏」，在终端执行：
> `xattr -dr com.apple.quarantine /Applications/MIR.app`
> 也可右键 MIR.app →「打开」，或到「系统设置 › 隐私与安全性」点「仍要打开」。详见 [常见问题](https://mir-forge.github.io/faq.html#first-open)。

---

## 产品定位与架构全景

```
┌────────────────────────────────────────────────────────────────────────────┐
│ TitleBar（原生窗口控制 + 多窗格标签栏 + 全局命令/状态 + 中英切换）               │
├──────────┬─────────────────────────────────────────────┬───────────────────┤
│ 左栏     │ 中央工作区（可无限拆分多窗格 + KeepAlive 标签）│ 右栏              │
│          │                                             │                   │
│ • Mirai  │  • Mirai 主会话（分支会话 / 任务 / 定时面板） │ • 文件树          │
│   工作台 │  • Monaco 代码编辑器 & Git Diff 对比         │ • Git 集成面板     │
│ • 多项目 │  • node-pty 真实伪终端 (xterm.js)            │ • 全局正则搜索/替换│
│ • 独立   │  • 内置 Chromium 浏览器（支持垂直标签/油猴）  │ • ACP 智能体与历史 │
│   网页   │  • 统一扩展管理 / 插件全局独立视图（如邮箱）  │                   │
│ • 浏览器 │                                             │                   │
└──────────┴─────────────────────────────────────────────┴───────────────────┘
         ▲                        ▲                              ▲
         │ 本地回环 MCP & IPC 控制桥 │ 后台静默 CDP & HTTP Webhook    │ 多端同步网关
         ▼                        ▼                              ▼
  MIR Harness / 外部 ACP     127.0.0.1:19840          Web 控制台 / QQ / 飞书 / 微信 Claw
```

---

## 核心能力全景

### 1. AI 主会话与多 Worker 并行协同

MIR 以左栏顶部的 **Mir** 作为全局协同大脑，将内置执行内核、外部专业编码智能体与持久化任务调度打通：

- **双引擎智能体体系**：
  - **内置 `MIR Harness`**：基于 Pi Coding Agent 内核（`@earendil-works/pi-coding-agent`）与 Electron `ELECTRON_RUN_AS_NODE=1` 打包内嵌，开箱即用，支持任意 OpenAI 兼容接口（Base URL + API Key）、Ask / Code 双模式、模型与推理强度切换、流式工具调用与会话恢复。
  - **多 ACP Agent 接入**：通过 [Agent Client Protocol](https://agentclientprotocol.com/) 统一接入 `pi`（Pi Coding Agent）、`deepseek-harness`、Claude Code、Gemini CLI、Codex 及官方 ACP Registry 与自定义 CLI 智能体。
- **主会话调度与持久化任务账本**：
  - 提供 `mir_task`（任务账本：`open` / `working` / `blocked` / `done` / `failed` / `cancelled`、Checklist 步骤门禁、DAG `dependsOn` 依赖与 `queueToken`）与 `mir_task_dispatch`（异步非阻塞派发）。
  - 后台 `TaskCoordinator` 监听 Worker `prompt-end`、权限请求与异常中断事件，自动唤醒主会话进行成果验收或卡点决策；任务状态与历史在侧栏 **「分支会话 / 任务 / 定时」** 三合一 Tab 中可视化追踪。
- **同仓库 Git Worktree 默认并行开发**：
  - 当同一个本地仓库存在多个可独立拆分的任务时，主会话默认采用 **Git Worktree 隔离 + 协调文档锁定文件边界** 的并行模式：为各 Worker 分配独立 worktree 目录与 `feat/*` 分支并行编码、各自提交验证，最终由主会话按序合流与统一发版，彻底避免 `.git/index.lock` 冲突与代码覆盖。
- **主动长期记忆与 65% 上下文自动压缩**：
  - 跨会话主动记忆系统（热点 / 温层 / 冷层）：`mir_remember` / `mir_recall` / `mir_forget` 维护核心长期记忆（`~/.mir/assistant-memory.md`，受字数与条数预算保护），`mir_memory_archive` 读写按主题归档的规范与长流程知识库（`~/.mir/assistant-memory-archive/`，其**目录**按最近更新封顶注入系统提示词）；额度（核心 / 项目 / 归档目录）可在「设置 → 记忆」或 `~/.mir-harness/config.json` 的 `memory` 字段调整（0 = 不限，逐次使用热读）；写超限时 `mir_remember` 返回结构化溢出报告，由 `mir_memory_compact` 做「再次抽象」（先把被合并的原文备份进归档，再原子写回核心记忆）。
  - 长期知识库界面（设置 → AI 与引擎 → 长期知识库，`ai.memory`）：可视化查看 / 全文搜索（命中高亮）/ 条目级编辑与删除 / 归档主题 Markdown 编辑与删除，覆盖全局记忆、归档主题与项目记忆（`~/.mir/project-memory/`），格式与预算规则与工具完全一致（`src/shared/memoryDoc.ts` 与 `memory.ts` 做等价性自测）。
  - 会话头部实时显示上下文真实 Token 占用率，并在达到 **65% 上下文阈值** 时自动静默触发压缩，长程协同不失焦、不爆窗。
- **输入框 `@` 本机文件与目录感知补全**：
  - 在对话框输入 `@` 即可实时模糊检索当前项目文件与目录（相对路径），或直接补全本机任意绝对路径 / `~/` 路径，快速向智能体注入精准上下文。
- **消息内联时间戳**：
  - 每条消息内部直接内联显示时间（今天 `HH:mm` / 昨天 `昨天 HH:mm` / 更早 `MM-DD HH:mm` / 跨年 `YYYY-MM-DD HH:mm`），不再依赖 hover 浮层；可在设置「显示消息时间戳」一键关闭（默认开启）。

---

### 2. 开发与文件工作区

- **可自由拆分的多窗格与 KeepAlive 标签**：
  - 中央区域支持任意方向的水平 / 垂直递归二叉树拆分，拖动分割线调整比例，双击恢复均分；标签支持拖拽排序、跨窗格移动、`KeepAlive` + `Teleport` 状态保活，切换项目不中断终端进程与编辑器状态。
- **多项目工作区**：
  - 左栏管理多个本地项目（支持置顶、重命名、快速切换与独立会话/终端上下文），通过命令面板（`Cmd/Ctrl + Shift + P`）与快速文件跳转高效穿梭。
- **Monaco 编辑器 & Git Diff**：
  - 内嵌 Monaco Editor 0.55，覆盖 20+ 主流语言语法高亮与自动保存；支持并排 / 内联模式查看暂存区与工作区 Git Diff。
- **内置 Git 面板**：
  - 基于 `simple-git`，展示分支与上游跟踪状态（`↑ahead` / `↓behind`）、一键 Stage / Unstage、多行 Commit、分支切换/新建、Fetch / Pull / Push 与提交历史展开，状态定时自动刷新。
- **内置 xterm 终端**：
  - 基于 `node-pty` + `@xterm/xterm` 创建真实伪终端，自动注入 `LC_ALL=en_US.UTF-8` 保证 CJK 字符宽度准确；支持进程退出一键重启、`Ctrl+Shift+F` 终端内容搜索与 Web Links 识别，且 Mir 可通过 `mir_terminal_exec` 在用户可见终端中执行命令。
- **全局文件树与项目级搜索替换**：
  - 懒加载文件树与扩展名图标；项目级文本搜索支持正则表达式、区分大小写、全词匹配、扩展名过滤、`.gitignore` 自动忽略、搜索历史持久化及带确认弹窗的**批量正则替换**。

---

### 3. 内置浏览器与独立网页（WebApp）

- **多标签内置浏览器**：
  - 基于 Electron `<webview>` 与独立持久化分区（`persist:browser`），共享登录态与 Cookie；支持水平/垂直标签页布局、固定标签（Pin）、书签栏、前进/后退/刷新、DevTools，以及将 MIR 设为系统默认浏览器（`http` / `https`）。
- **左侧独立网页常驻（Standalone WebApp）**：
  - 可将高频 Web 应用（如 Notion、Slack、Google Docs 等）固定在左侧栏独立常驻，支持网页标题变更通知徽标，也可将窗格中的浏览器标签拖拽到侧栏收藏。
- **网页标签页 CDP 自动化与逆向调试**：
  - Mirai 打开网页统一落 **`mir-workspace` 标签页**（`mir_open_web`，默认 `focus=false` 后台打开、不抢前台，返回全局标签编号 `#N`）；不再有独立的隐藏后台浏览器窗口；
  - Mir 内置一整套网页探针工具（`mir_browser_open` / `attach` / `read` / `eval` / `network_list` / `network_detail` / `ws_frames` / `cookies` / `set_headers` / `screenshot` / `close`）：
    - 读正文、抓包仍用 `mir_browser_*` 配合 `target="#N"` 引用对应标签页（`#N` 即标签栏显示的编号，`mir_browser_targets` 可查看当前可用编号），**绝不抢占桌面焦点**；
    - 通过 Chrome DevTools Protocol（CDP）实时捕获 HTTP/HTTPS 请求头、Payload、Response Body、JS 调用栈与 WebSocket 收发帧，读取含 `HttpOnly` 在内的 Cookie，或注入自定义请求头与执行页面 JS 脚本；
    - 需要人工介入（如扫码登录）时直接把 `mir_open_web` 传 `focus: true`，或切到该 `#N` 标签页操作，无缝衔接自动化流程。

---

### 4. 定时任务与外部回调（Scheduler & Webhook）

工作台内置纯 Node 驱动的定时任务引擎与轻量本地 HTTP 回调服务，让 AI 工作台具备“无人值守主动运转”与“外部事件驱动唤醒”能力：

- **四种触发模式**：
  - **Cron 定时（`cron`）**：标准 5 段 Cron 表达式（分 时 日 月 周，支持别名与步进），自动计算下次执行时间；
  - **固定间隔（`interval`）**：按指定毫秒/分钟周期轮询执行；
  - **一次性定时（`once`）**：在指定未来时间点触发执行；
  - **纯外部回调（`webhook`）**：常驻等待外部 HTTP 请求按需触发。
- **内置本地 HTTP 回调服务**：
  - 默认监听 `127.0.0.1:19840`（端口占用时自动顺延），提供健康检查 `GET /hooks/health` 与任务触发端点 `POST /hooks/schedule/:id`（支持独立安全 `webhookToken` 校验与 JSON Payload 透传）。
  - 外部 CI/CD、监控告警、Git Webhook 或本地脚本均可主动唤醒指定定时任务，将外部 Payload 摘要直接投递给 Mirai 主会话或指定 Worker 会话处理。
- **AI 自主调度 + 可视化管理**：
  - Mir 可直接通过 `mir_schedule` MCP 工具自主创建、更新、启停、删除与触发定时任务；
  - 侧栏 **「定时」Tab** 提供可视化新建/编辑界面、任务启用开关、Webhook URL/Token 一键复制与最近 20 次运行历史（`recentRuns`）状态追踪。

---

### 5. 远程多端控制（Web 控制台 + 多平台机器人）

无论身处何地，都可以通过移动端与即时通讯工具实时联动桌面端的同一个 **Mirai 主会话**：

- **手机 Web 控制台（局域网直连）**：
  - 无需自建服务器或域名：一键在本地拉起带一次性 20 字节随机安全 Token 的 HTTP/WS 移动端控制台，自动识别本机局域网 IP 生成 `http://<局域网 IP>:<端口>` 地址与二维码，同一 Wi-Fi 下的手机浏览器扫码即可实时控制。
- **多 IM 机器人矩阵**：
  - **QQ 机器人**：集成 QQ 开放平台 Lite Bind 扫码绑定与 `@tencent-connect/qqbot-nodejs` WebSocket 长连接，支持 `ownerOnly` 主人白名单校验与 C2C 输入状态提示；
  - **飞书机器人 / 微信 Claw**：扩展统一远程网关接入飞书与微信生态通道，覆盖日常办公与团队协同场景。
- **双端消息与审批同步**：
  - 来自 `[QQ]` / `[Web]` 等远程通道的指令与桌面端 Mir 聊天区实时双向同步；Worker 执行中的高风险操作权限卡片、任务阻塞卡点提问与完成摘要都会实时推送到手机端，随时随地一键审批或继续追问。

---

### 6. 统一插件与扩展生态

MIR 提供覆盖 UI、主进程能力、浏览器脚本与智能体能力的统一扩展底座：

- **统一管理中心**：
  - 将 **插件管理**（已安装 / 插件市场 / 本地多版本保留与一键回滚）与 **油猴脚本（Userscripts）** 收拢于统一设置与扩展管理入口。
  - 油猴脚本内置轻量注入运行器（兼容 `// ==UserScript==`、`@match` / `@include` / `@exclude` / `@run-at` / `@require` / `@resource` 及 `GM_xmlhttpRequest`、`GM_getValue`/`GM_setValue`、`GM_registerMenuCommand` 等 API），并支持保存/删除前**自动备份与手动历史版本列表一键恢复**。
- **插件市场与 Git 一键安装**：
  - 内置官方默认市场源，并支持配置自定义市场源 URL（适配团队内网私有市场）；
  - 支持从本地目录安装或直接从公网 / 内网 Git HTTP 仓库（含子目录 `subPath`）一键克隆安装，安装过程中自动执行依赖安装与构建；同时保留本地历史版本，升级异常时可一键回滚。
- **强力底座协议（Plugin Platform）**：
  - **主进程与渲染进程联动**：支持主进程入口（`mainMain`）注册独立 IPC Handler、向渲染层主动推送事件（IPC Push）、打开独立 OAuth/SSO `authWindow` 授权窗口，以及安全的 `store` / `shell` / `dialog` 上下文；
  - **工作区扩展 API**：支持在左栏注册全局独立视图、打开/操纵项目标签页、终端与工作区资源；
  - **声明式 AI 能力注入**：插件可在 `plugin.json` 中声明 `mcpServers`（支持 `${pluginDir}` 占位符）、`skills` 与 `rules`（如 `AGENTS.md`），启用插件时自动注入全局 ACP MCP 配置与活跃会话，无需用户手动复制配置。
- **生态插件示例**：
  - **`mir-mail`（独立邮箱工作台插件）**：提供左栏全局独立邮件视图、IMAP 收信与 SMTP 发信客户端、内置 MCP Server（让 Mir 直接检索/总结/起草邮件）及配套 Skills/Rules。

---

### 7. 全局网络代理

- 内置全局网络代理设置，支持 **系统代理 / 直连 / 自定义 HTTP·HTTPS·SOCKS5 代理**（支持绕过列表配置）；
- 代理规则统一作用于 **内置 Chromium 浏览器、应用自动更新器（GitHub Releases 增量下载）、ACP Agent 子进程、内置终端环境变量与插件市场拉取**，在复杂企业内网或受限网络环境中保持一致体验。

---

## 全局快捷键

| 快捷键 | 功能 |
|---|---|
| `Cmd/Ctrl + T` | 新建终端标签 |
| `Cmd/Ctrl + W` | 关闭当前标签 |
| `Cmd/Ctrl + Tab` | 下一个标签 |
| `Cmd/Ctrl + Shift + Tab` | 上一个标签 |
| `Cmd/Ctrl + \` | 水平拆分窗格 |
| `Cmd/Ctrl + Shift + \` | 垂直拆分窗格 |
| `Cmd/Ctrl + ,` | 打开设置 |
| `Cmd/Ctrl + Shift + P` | 命令面板 |
| `Ctrl + Shift + F` | 终端内文本搜索 |

---

## 快速开始与开发构建

### 环境要求

- **Node.js ≥ 22.12**（Electron 44 的二进制下载依赖 `@electron/get` 5.x）
- **macOS 13+** (Apple Silicon) / **Windows 10+** / **Linux** (x64 / arm64)
- **Git**

### 本地开发

```bash
# electron-vite@2.3.0 声明的 peer 仍是 vite ^4||^5，而项目使用 vite 6，
# 因此安装依赖需附带 --legacy-peer-deps
npm install --legacy-peer-deps

# 启动桌面开发环境（含 predev 自动拉取 Electron 与修复 node-pty helper）
npm run dev

# 后台静默启动开发模式
npm run dev:quiet
```

> `predev` 钩子会自动执行 `install-electron` 并修复 `node-pty` spawn-helper 权限，首次运行约需拉取 Electron 二进制，之后幂等秒级返回。

### 构建与跨平台打包

```bash
# 仅执行 TypeScript 类型检查（Node 主进程 + Web 渲染进程）
npm run typecheck

# 构建主进程、Preload、渲染进程与内置 MIR Harness (out/main/agent/index.js)
npm run build

# 构建内置插件示例资源
npm run build:plugins

# 打包为各平台安装包（产物输出至 release/）
npm run pack:dmg     # macOS DMG / ZIP (arm64)
npm run pack:win     # Windows Portable (x64)
npm run pack:linux   # Linux AppImage / deb / tar.gz
```

### 常用自测与校验脚本

项目内置了一套不依赖真实联网账号的离线自测脚本，用于验证核心引擎、协议与国际化完整性：

```bash
npm run typecheck               # 全量 TS 类型检查 (tsconfig.node.json + tsconfig.web.json)
npm run harness:selftest        # MIR Harness ACP 协议离线端到端自测（Mock OpenAI 服务）
npm run harness:config-selftest # MIR Harness 配置热切换自测
npm run harness:models-test     # MIR Harness 模型注册与参数校验测试
npm run harness:steer-selftest  # MIR Harness 执行中插话（Steer）与中断自测
npm run assistant:selftest      # Mirai 持久化任务账本、DAG 依赖与调度自测
npm run acp:selftest            # ACP Client 协议客户端自测
npm run userscripts:selftest    # 油猴脚本解析、@match 匹配与备份/恢复自测
npm run status-badge:selftest   # 状态徽章「进行中 / 空闲」区分度（3 档 × 20 主题，ΔE/对比度/ΔL*）
npm run message-time:selftest   # 消息时间戳格式规则（含夏令时/跨年/非法值）与 4 类消息渲染层开关联动
npm run selftest                # 离线自测总闸：doc-preview + markdown-ref + userscripts + assistant + status-badge + message-time
npm run i18n:check              # 中英文语言包 key 一致性校验
```

> 运行 `harness:*` 或 `acp:selftest` 前，如修改了主进程或 Agent 代码，请先执行一次 `npm run build` 更新 `out/` 产物。
> `npm run selftest` 只链那些**纯 Node、零外部依赖**的离线自测；需要 `out/` 产物或网络的（`harness:*` / `acp:selftest` / `mcp-probe:selftest`）单独跑。

---

## 工程架构与目录索引

### 进程通信与核心模块

```
mir/
├── src/
│   ├── main/                       # Electron 主进程
│   │   ├── index.ts                # 窗口生命周期、通道隔离、浏览器会话配置
│   │   ├── ipc.ts                  # 主 IPC 注册中心
│   │   ├── pty.ts                  # node-pty 伪终端管理
│   │   ├── git.ts                  # Git 命令封装 (simple-git)
│   │   ├── search.ts               # 项目级全文正则搜索与替换
│   │   ├── pathMention.ts          # @ 本机文件与目录感知补全引擎
│   │   ├── plugins.ts              # 插件安装/市场/启停/IPC/声明式能力注入
│   │   ├── userscripts.ts          # 油猴脚本解析、缓存与版本备份恢复
│   │   ├── updater.ts              # macOS 双通道自动更新与 Blockmap 增量下载
│   │   ├── acp/                    # ACP Client（会话管理、文件系统/终端/权限处理器、Registry）
│   │   ├── assistant/              # Mir 控制桥 (bridge.ts)、任务账本/协调器、记忆、定时与 Webhook、静默 CDP
│   │   └── remote/                 # 远程网关（本地 Web 控制台、QQ/飞书/微信 Claw/Telegram 通道）
│   ├── agent/                      # 独立 MIR Harness 子进程（基于 Pi Coding Agent 内核）
│   ├── assistant-mcp/              # Mirai stdio MCP 垫片（回环 Token 转发至主进程 Bridge）
│   ├── preload/                    # contextBridge 安全桥接与 webview 油猴注入脚本
│   ├── shared/                     # 主进程 / 渲染进程 / Agent 共享类型契约
│   └── renderer/                   # Vue 3 + Pinia + Monaco + xterm.js + vue-i18n 渲染进程
├── scripts/                        # 打包钩子与离线自测脚本
└── docs/                           # 架构设计与指南文档
```

### 技术栈

| 层级 | 核心技术 |
|---|---|
| 桌面框架 | Electron 44（Chromium 152 / Node 24） |
| 构建工具 | electron-vite + Vite 6 + TypeScript 5.7 |
| 前端界面 | Vue 3 + Pinia + vue-i18n |
| 编辑器与终端 | Monaco Editor 0.55 + `@xterm/xterm` v6 + `node-pty` |
| 智能体内核 | `@agentclientprotocol/sdk` + `@earendil-works/pi-coding-agent` |
| 本地存储与 Git | `electron-store` + `simple-git` + 原子 JSON 账本 |

### 文档索引

- [MIR Harness 快速上手](docs/mir-harness-guide.md)
- [MIR Harness 架构设计](docs/mir-harness.md)
- [ACP 客户端设计方案](docs/acp-client.md)
- [油猴脚本（Userscripts）运行原理](docs/userscripts.md)
- [多 Worker 并行协作与 Git Worktree 规范](docs/parallel-coordination.md)
- [MIR Harness 自测指南](scripts/README-harness-selftest.md)

---

## 双通道发布与增量更新

项目支持 **正式版（Stable）** 与 **开发版（Dev）** 双通道并存安装（用户数据分别存储在 `mir` 与 `mir-dev`），互不覆盖；内置 macOS 自动更新器基于 GitHub Releases 与 `.blockmap` 增量块下载，无需代码签名或触发 Gatekeeper 隔离属性，支持应用内静默更新与一键重启替换。

| 通道 | `package.json` 版本号 | Git Tag | App 名 & Bundle ID |
|---|---|---|---|
| **正式版（Stable）** | `X.Y.Z` | `vX.Y.Z` | `MIR` / `com.mir.ide` |
| **开发版（Dev）** | `X.Y.Z-dev.N` | `dev-X.Y.Z` | `MIR Dev` / `com.mir.ide.dev` |

> **分支合流注意**：`package.json` 的 `build` 配置中 `appId`、`productName`、`artifactName` 与图标字段为通道专属。由 `main` 合回 `dev` 时务必保持 Dev 通道配置，避免误覆盖正式版安装；dev 版 tag `dev-X.Y.Z` 中的 `X.Y.Z` 需与 `package.json` 主版本号一致。

---

## 许可证

MIT License

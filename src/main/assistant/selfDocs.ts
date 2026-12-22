/**
 * MIR 自身架构、实现方案与文档知识库（内置于主进程，打包后同样可用）。
 */
import { app } from 'electron'
import { getMirChannel, getMirVersion } from '../hotRuntime'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export type ArchitectureTopic =
  | 'overview'
  | 'pi-harness'
  | 'acp'
  | 'assistant'
  | 'remote'
  | 'updater'
  | 'plugins-userscripts'
  | 'workspace-ui'
  | 'all'

const SECTIONS: Record<Exclude<ArchitectureTopic, 'all'>, { title: string; summary: string; details: string }> = {
  overview: {
    title: 'MIR 整体架构总览',
    summary: 'Electron 多进程架构：主进程 + Preload + Vue 3 渲染进程 + 独立 Agent 子进程 + MCP 垫片',
    details: [
      '- 主进程 (src/main/): 负责窗口管理、electron-store 状态持久化 (mir-state)、node-pty 终端、simple-git、文件搜索、插件/油猴脚本、自动更新、ACP 会话管理、Remote 网关与 MirControlBridge。',
      '- Preload (src/preload/index.ts): 通过 contextBridge 向渲染器暴露安全的 window.electronAPI，webview.ts 负责内嵌网页的油猴脚本注入与状态同步。',
      '- 渲染进程 (src/renderer/src/): Vue 3 + Pinia + Monaco Editor + xterm.js + vue-i18n，围绕 LeftPane（项目/Mirai/独立网页/浏览器）、CenterPane（多窗格 Split Tree + KeepAlive Tab）、RightPane（文件树/Git/搜索/ACP）组织。',
      '- 独立子进程: src/agent/index.ts (out/main/agent/index.js) 是基于 Pi Coding Agent (@earendil-works/pi-coding-agent) 内核的 MIR Harness，与 src/assistant-mcp/index.ts 均通过 ELECTRON_RUN_AS_NODE=1 启动，不引入 electron 依赖。'
    ].join('\n')
  },
  'pi-harness': {
    title: 'MIR Harness（Pi Coding Agent 内核）',
    summary: '以 @earendil-works/pi-coding-agent 为底层执行引擎，保留 ACP 外壳与 MCP 注入',
    details: [
      '- 核心模块: src/agent/piEngine.ts（封装 createAgentSession、SessionManager、AuthStorage、ModelRegistry、DefaultResourceLoader）与 src/agent/agent.ts（ACP 协议适配）。',
      '- 配置桥接: 读取 ~/.mir-harness/config.json（apiBase/apiKey/model/models/approvalMode），动态注册为 Pi 的 mir-harness OpenAI-compatible Provider，同时兼容 ~/.pi/agent/auth.json 与 models.json。',
      '- 工具链: 使用 Pi 原生 read / grep / find / ls / edit / write / bash 工具；其中 edit / write / bash 经 wrapWithPermission 拦截，在 ask 模式下通过 ACP requestPermission 弹出桌面/手机审批。',
      '- MCP 兼容: 保留 src/agent/mcp.ts（SessionMcpRegistry），将外部与内置 mcpServers 转为 Pi customTools 注入，确保 Mirai 的 mir-ide 工具在 Pi 内核下完整可用。'
    ].join('\n')
  },
  acp: {
    title: 'ACP Client（Agent Client Protocol）',
    summary: '统一接入内置 MIR Harness 与外部 pi / Claude / Codex / DeepSeek 等 ACP Agent',
    details: [
      '- 协议契约: src/shared/acp.ts 定义 Agent 配置、会话摘要/详情、权限请求、事件 DTO。',
      '- 主进程管理: src/main/acp/sessionManager.ts 管理子进程生命周期与多会话，src/main/acp/client.ts 处理 Agent 反向调用（handlers/fs.ts、handlers/terminal.ts、handlers/permission.ts）。',
      '- 事件多播: src/main/acp/events.ts 支持渲染进程与 RemoteGateway 同时订阅 session-update、permission-request、prompt-start/end。',
      '- 官方 Registry: src/main/acp/registry.ts 拉取官方 ACP Agent 注册表并检测本机安装状态。'
    ].join('\n')
  },
  assistant: {
    title: 'Mirai（全量 IDE 控制桥 + 异步任务编排）',
    summary: '左栏顶部 Mir 入口背后的全局控制桥（HTTP + stdio MCP + 任务协调器 TaskCoordinator + 渲染进程 ActionExecutor）',
    details: [
      '- 通信链路: Mirai 会话启动时自动注入 out/main/assistant-mcp/index.js（src/assistant-mcp/index.ts），将 tools/list 与 tools/call 通过本地回环 HTTP + 随机 Token 转发给主进程 src/main/assistant/bridge.ts。',
      '- 异步任务编排 (dsh-ria 启发): src/main/assistant/taskStore.ts 维护持久化任务状态机（open/working/blocked/done/failed/cancelled）、Checklist 门禁与 DAG 依赖；src/main/assistant/outbox.ts 提供幂等退避投递；src/main/assistant/taskCoordinator.ts 监听 ACP 事件（prompt-end/permission-request/session-removed），在 Worker 完成、中断或依赖就绪时自动唤醒 Mirai，并在重启后执行恢复协调。',
      '- 自动恢复 (auto-recovery): src/main/assistant/recovery.ts 纯函数分类器（retryable / needs_human / fatal）只读任务账本字段，重启后仍可判；taskCoordinator.sweepRecoverableBlocked 随 30s tick 巡检 blocked(waitingOn=environment) 的连接类失败，按 30s→2min→8min 退避自动重派，达 3 次上限升为 waitingOn=user 并唤醒主会话；src/main/assistant/shutdownState.ts 标记计划内退出（应用更新/用户退出），退出过程中保持 working 而非写 blocked，交给下次启动的 startupReconcile 走 working → open + startup_recovery 恢复路径。详见 docs/assistant-task-auto-recovery.md。',
      '- 主进程直控: 处理版本/通道查询 (mir_app_info)、更新器 (mir_updater)、Worktree 隔离 (mir_worktree)、ACP 调度 (mir_task/mir_task_dispatch/mir_read_agent/mir_acp_permissions)、插件/油猴脚本管理、剪贴板、系统打开、窗口截图与分层记忆（见下条）；主会话 (assistant-main) 物理剥离读写改与命令工具，按 调研(research) -> 设计(design) -> 实现(implement) -> 独立验收(verify) -> 合流(release) 全流程编排分支 Worker。',
      '- 分层记忆（热点 / 温层 / 冷层）: src/main/assistant/memory.ts + projectMemory.ts + memoryConfig.ts。热点 = 核心记忆 (~/.mir/assistant-memory.md，注入系统提示词)；温层 = 归档目录 (~/.mir/assistant-memory-archive/ 只注入 slug·标题·mm-dd 目录，已封顶，正文按需 mir_memory_archive read)；冷层 = 归档正文。项目级记忆落在 ~/.mir/project-memory/<slug>-<hash8>.md，绝不写进项目仓库。额度（核心 / 项目 / 归档目录注入）可从「设置 → 记忆」或 ~/.mir-harness/config.json 的 memory 字段配置、逐次使用热读，填 0 表示该项不限。mir_remember 写超限时返回结构化溢出报告（各章节占用 + 建议下沉的候选条目），由 mir_memory_compact 做「再次抽象」（严格顺序：先把被合并的原文追加备份进归档 memory-superseded → 再原子写回核心记忆，失败回滚且不丢原文）；mir_forget 仅用于显式遗忘。',
      '- 渲染进程联动: src/renderer/src/utils/assistantBridge.ts 接收主进程 assistant:command IPC，直接操纵 Pinia Stores、Monaco Editor、可见 xterm 终端与 <webview>；RemotePanel.vue 提供实时任务看板抽屉。'
    ].join('\n')
  },
  remote: {
    title: '手机远程控制（QQ / 飞书 / 微信 Claw + 本地 Web 控制台）',
    summary: '同一 Mirai 大脑的多端同步通道，支持 QQ 官方扫码、飞书长连接、微信 Claw iLink 与局域网 Web 控制台',
    details: [
      '- 统一网关: src/main/remote/gateway.ts 将 QQ / 飞书 / 微信 Claw / Web 消息统一路由至全局唯一 primarySessionId 主会话（默认 mir-harness），共用斜杠命令（/status /new /clear /stop /cd /agent）、权限审批转发及任务唤醒推送。',
      '- QQ 通道: src/main/remote/qqBot.ts 复用 QQ 开放平台 Lite Bind API（q.qq.com/lite/create_bind_task + poll_bind_result + AES-256-GCM 解密 appSecret），使用 @tencent-connect/qqbot-nodejs 建立 WebSocket 长连接，支持 ownerOnly 主人白名单与 C2C 输入状态。',
      '- 飞书通道: src/main/remote/feishuBot.ts 基于飞书开放平台 callback/ws/endpoint 与内置 ws 手工编解码 pbbp2 Protobuf 长连接帧（ping/pong 心跳 + im.message.receive_v1 事件监听），支持国内飞书 / 海外 Lark 切换、tenant_access_token 自动刷新、群聊 @ 过滤与 allowFrom 白名单。',
      '- 微信 Claw 通道: src/main/remote/wechatClaw.ts 对接微信 OpenClaw / iLink Bot 协议（get_bot_qrcode / get_qrcode_status / getupdates 长轮询 / sendmessage），持久化 bot_token、baseUrl、syncBuf 游标与 context_token，支持扫码绑定与手动 Token 配置。',
      '- Web 控制台通道: src/main/remote/webConsole.ts + mobilePage.ts 启动带 20 字节随机 Token 的本地 HTTP/WS 服务托管移动端 H5 页面，生成局域网地址与二维码供同网段手机扫码直连。'
    ].join('\n')
  },
  updater: {
    title: '版本通道（正式版 vs dev 版）与自动更新',
    summary: '支持 release 正式版与 dev 预发布版识别、Blockmap 差分下载与无感重启替换',
    details: [
      '- 通道判定: 版本号包含 -dev（或开发环境变量 ELECTRON_RENDERER_URL 存在）识别为 dev 通道，否则为 release 正式版；dev 版用户数据自动隔离至 mir-dev 目录（src/main/index.ts）。',
      '- 更新引擎: src/main/updater.ts 对接 GitHub Releases（mir-forge/mir），支持 macOS Blockmap 增量块校验下载、解压缓存至 userData/update-cache、并在退出/applyUpdate 时调度 detached 替换脚本完成 .app 替换与重启。',
      '- 对话操控: Mirai 主会话可通过 mir_app_info 查询当前通道，通过 mir_updater 执行 status、list_releases（区分 release/dev 标签）、check、apply（set_auto_update / open_releases 仅限 Worker 或设置面板操作）。'
    ].join('\n')
  },
  'plugins-userscripts': {
    title: '插件系统与油猴脚本',
    summary: '支持本地/Git 安装渲染插件，以及在内置浏览器中运行 GM_* 油猴脚本',
    details: [
      '- 插件系统: src/main/plugins.ts 扫描并管理插件生命周期，支持 installPluginFromDir / installPluginFromGit / enable / disable / uninstall；src/renderer/src/plugins/ 负责注册中心与动态加载。',
      '- 油猴脚本: src/main/userscripts.ts 解析 @match / @grant 等元数据，支持安装、启停、刷新远程 @require/@resource 缓存，并经 src/preload/webview.ts 注入内置网页提供 GM_xmlhttpRequest 等能力。'
    ].join('\n')
  },
  'workspace-ui': {
    title: '工作区、多窗格与内置浏览器',
    summary: '左栏项目树 + 中间递归二叉树分屏 + 右栏多功能面板',
    details: [
      '- 独立视图层级: LeftPane 中包含顶部固定「Mir」助理入口（RemotePanel）、常规本地项目（PaneGroup + Monaco + xterm）、独立网页（standalone browser slots）与内置浏览器面板（BrowserPanel）。',
      '- 网页打开统一通道: Mirai 打开网页一律走 mir_open_web 落在 mir-workspace 标签页（默认 focus=false 后台打开、不抢前台，返回全局标签编号 #N），不再有隐藏的后台浏览器窗口；读正文/抓包用 mir_browser_* 配合 target="#N"（mir_browser_targets 可列出当前可用编号）。',
      '- 分屏引擎: src/renderer/src/stores/tabs.ts 维护每个项目的递归 Split Tree（horizontal/vertical），CenterPane.vue 通过 KeepAlive + Teleport 保活所有标签页，切换项目不丢终端或编辑器状态。'
    ].join('\n')
  }
}

export function getMirArchitecture(topic: string, toolNames: string[]): Record<string, unknown> {
  const normalized = (topic || 'overview').trim().toLowerCase() as ArchitectureTopic
  if (normalized === 'all') {
    return {
      appVersion: getMirVersion(),
      channel: getMirChannel(),
      sections: SECTIONS,
      availableMirIdeTools: toolNames
    }
  }
  const section = SECTIONS[normalized as Exclude<ArchitectureTopic, 'all'>]
  if (!section) {
    return {
      error: `未知主题 "${topic}"，可用主题：${Object.keys(SECTIONS).join(', ')}, all`,
      availableTopics: [...Object.keys(SECTIONS), 'all']
    }
  }
  return {
    appVersion: getMirVersion(),
    channel: getMirChannel(),
    topic: normalized,
    ...section,
    availableMirIdeTools: toolNames
  }
}

function docRoots(): string[] {
  const roots = [app.getAppPath(), process.cwd()]
  return [...new Set(roots)]
}

export function listMirDocs(): Array<{ name: string; path: string }> {
  const found: Array<{ name: string; path: string }> = []
  const seen = new Set<string>()
  for (const root of docRoots()) {
    const readme = join(root, 'README.md')
    if (existsSync(readme) && !seen.has('README.md')) {
      seen.add('README.md')
      found.push({ name: 'README.md', path: readme })
    }
    const docsDir = join(root, 'docs')
    if (existsSync(docsDir)) {
      for (const entry of readdirSync(docsDir)) {
        if (!entry.endsWith('.md')) continue
        const key = `docs/${entry}`
        if (seen.has(key)) continue
        seen.add(key)
        found.push({ name: key, path: join(docsDir, entry) })
      }
    }
  }
  return found.sort((a, b) => a.name.localeCompare(b.name))
}

export function readMirDoc(name: string, maxChars = 12000): { name: string; content: string; truncated: boolean } {
  const docs = listMirDocs()
  const q = name.trim().toLowerCase()
  const match =
    docs.find((d) => d.name.toLowerCase() === q) ??
    docs.find((d) => d.name.toLowerCase().includes(q))
  if (!match) {
    throw new Error(`未找到文档 "${name}"，可用文档：${docs.map((d) => d.name).join(', ') || '(无)'}`)
  }
  const full = readFileSync(match.path, 'utf8')
  if (full.length <= maxChars) {
    return { name: match.name, content: full, truncated: false }
  }
  return {
    name: match.name,
    content: `${full.slice(0, maxChars)}\n\n... [文档已截断，共 ${full.length} 字符]`,
    truncated: true
  }
}

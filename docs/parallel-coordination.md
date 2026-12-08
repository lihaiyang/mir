# Mir 多 Worker 并行协作协调规范

当多个 Worker 需要在同一个本地项目（如 `mir`）中并行开发时，统一采用 **Git Worktree + 分支隔离 + 共享协调文档 + 主会话统一合并发布** 机制，避免 `.git/index.lock` 冲突、版本号冲突与代码互相覆盖。

## 1. 目录与分支隔离原则
- **主仓库目录**（`~/Documents/GitHub/mir`）：保留给当前独占发布的任务或主会话合并发版使用。
- **并行开发工作树**（`/tmp/mir-wt-<task-slug>`）：主会话通过 `git worktree add -b feat/<task-slug> /tmp/mir-wt-<task-slug> <base-commit>` 创建独立工作树，并软链主仓库的 `node_modules`。
- **Worker 禁止跨区修改**：每个并行 Worker 只能修改自己 `cwd`（worktree）内的文件；**并行开发阶段不要修改 `package.json` 版本号、不要打 tag、不要直接 push `main`**，由主会话在全部验收合并后统一升级版本与发版。

## 2. 当前并行任务分工与文件锁定表

| Task ID | Worktree / CWD | 分支 | 负责范围（互不重叠） | 当前状态 |
| :--- | :--- | :--- | :--- | :--- |
| `task_mxem2fxt_0993b6` | `~/a/code/my-plugin` | (独立仓库) | 云开发插件 `my-plugin` 剩余开发与构建 | 进行中 |
| `scheduler-core` | `/tmp/mir-wt-scheduler-core` | `feat/scheduler-core` | 定时任务引擎、外部 Webhook 回调服务、`mir_schedule` MCP 工具、主进程 IPC & Preload（`src/shared/schedules.ts`、`src/main/assistant/scheduler.ts`、`src/main/assistant/bridge.ts`、`src/main/ipc.ts`、`src/main/index.ts`、`src/preload/index.ts`） | 并行中 |
| `scheduler-ui` | `/tmp/mir-wt-scheduler-ui` | `feat/scheduler-ui` | 定时任务与外部回调前端管理界面（`src/renderer/src/stores/schedules.ts`、`src/renderer/src/components/center/RemotePanel.vue`、`src/renderer/src/components/center/AssistantSchedulesPanel.vue`、`src/renderer/src/i18n/locales/*.json`、`src/renderer/env.d.ts`） | 并行中 |
| `mir-mail` | `~/a/code/mir-mail` | (独立仓库) | 独立 MIR 邮件插件（IMAP 收信 + SMTP 发信 + 全局工作台 UI + MCP Server + Skills/Rules） | 并行中 |

## 3. `scheduler-core` 与 `scheduler-ui` 共享接口契约（严格对齐）
- IPC 通道与 `window.electronAPI` 方法签名：
  - `schedules:list` -> `window.electronAPI.scheduleList(): Promise<ScheduleJob[]>`
  - `schedules:create` -> `window.electronAPI.scheduleCreate(input: ScheduleCreateInput): Promise<ScheduleJob>`
  - `schedules:update` -> `window.electronAPI.scheduleUpdate(id: string, patch: ScheduleUpdateInput): Promise<ScheduleJob>`
  - `schedules:delete` -> `window.electronAPI.scheduleDelete(id: string): Promise<{ ok: boolean }>`
  - `schedules:trigger` -> `window.electronAPI.scheduleTrigger(id: string, payload?: unknown): Promise<{ ok: boolean; run?: ScheduleRunRecord }>`
  - `schedules:webhookInfo` -> `window.electronAPI.scheduleWebhookInfo(): Promise<{ enabled: boolean; port: number; baseUrl: string }>`
  - 事件推送 `schedules:updated` -> `window.electronAPI.onSchedulesUpdated(cb: () => void): () => void`
- `ScheduleJob` 核心字段：`id`, `name`, `enabled`, `kind` (`'cron' | 'interval' | 'once' | 'webhook'`), `cronExpr?`, `intervalMs?`, `runAt?`, `prompt`, `targetAgentId?`, `targetCwd?`, `webhookToken?`, `webhookEnabled?`, `createdBy` (`'user' | 'assistant'`), `createdAt`, `updatedAt`, `lastRunAt?`, `nextRunAt?`, `lastStatus?` (`'ok' | 'error' | 'running'`), `lastError?`, `runCount`, `recentRuns?: ScheduleRunRecord[]`。

## 4. 合并与清理流程
1. 并行 Worker 完成后，在各自 worktree 提交 commit，向主会话汇报改动文件与 `typecheck`/`build` 验证结果。
2. 主会话按顺序将各 `feat/*` 分支合并回 `main`、跑全量验证、统一升级版本并打 tag 发布正式版，清理临时 worktree 与分支。

# Mir 多 Worker 并行协作协调规范

当多个 Worker 需要在同一个本地项目（如 `mir`）中并行开发时，统一采用 **Git Worktree + 分支隔离 + 共享协调文档 + 主会话统一合并发布** 机制，避免 `.git/index.lock` 冲突、版本号冲突与代码互相覆盖。

## 1. 目录与分支隔离原则
- **主仓库目录**（`~/Documents/GitHub/mir`）：保留给当前独占发布的任务或主会话合并发版使用。
- **并行开发工作树**（`/tmp/mir-wt-<task-slug>`）：主会话通过 `git worktree add -b feat/<task-slug> /tmp/mir-wt-<task-slug> <base-commit>` 创建独立工作树，并软链主仓库的 `node_modules`。
- **Worker 禁止跨区修改**：每个并行 Worker 只能修改自己 `cwd`（worktree）内的文件；**并行开发阶段不要修改 `package.json` 版本号、不要打 tag、不要直接 push `main`**，由主会话在全部验收合并后统一升级版本与发版（或按约定顺序合并后发版）。

## 2. 当前并行任务分工与文件锁定表

| Task ID | Worktree / CWD | 分支 | 负责范围（互不重叠） | 当前状态 |
| :--- | :--- | :--- | :--- | :--- |
| `task_mxel4b3f_99b1e8` | `~/Documents/GitHub/mir` | `main` | 后台唤醒轮次独立分隔修复（`sessionManager.ts` / `taskCoordinator.ts` / `stores/acp.ts` / `AcpChatTab.vue`）+ 发布 `v0.3.31` | 进行中 |
| `task_mxele9ag_fe37ee` | `/tmp/mir-wt-at-mention` | `feat/at-file-mention` | 输入框 `@` 符号本地文件/目录感知与候选列表（`ChatComposer.vue` + 主进程文件列举/检索 IPC） | 并行中 |
| `task_mxela0ym_80e8ad` | `~/a/code` | (只读调研) | `my-plugin` & `my-remote-ide` 调研与 MIR 插件底座缺口评估 | 并行中 |

## 3. 合并与清理流程
1. 并行 Worker 完成后，在各自 worktree 提交 commit，向主会话汇报改动文件与 `typecheck`/`build` 验证结果。
2. 主会话按顺序将各 `feat/*` 分支合并回 `main`（解决可能的极少冲突）、跑全量验证、统一升级版本并打 tag 发布正式版。
3. 发布完成后清理临时 worktree 与分支：`git worktree remove /tmp/mir-wt-...` & `git branch -d feat/...`。

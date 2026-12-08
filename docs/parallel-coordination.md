# Mir 多 Worker 并行协作协调规范

当多个 Worker 需要在同一个本地项目（如 `mir`）中并行开发时，统一采用 **Git Worktree + 分支隔离 + 共享协调文档 + 主会话统一合并发布** 机制，避免 `.git/index.lock` 冲突、版本号冲突与代码互相覆盖。

## 1. 目录与分支隔离原则
- **主仓库目录**（`~/Documents/GitHub/mir`）：保留给当前独占发布的任务或主会话合并发版使用。
- **并行开发工作树**（`/tmp/mir-wt-<task-slug>`）：主会话通过 `git worktree add -b feat/<task-slug> /tmp/mir-wt-<task-slug> <base-commit>` 创建独立工作树，并软链主仓库的 `node_modules`。
- **Worker 禁止跨区修改**：每个并行 Worker 只能修改自己 `cwd`（worktree）内的文件；**并行开发阶段不要修改 `package.json` 版本号、不要打 tag、不要直接 push `main`**，由主会话在全部验收合并后统一升级版本与发版（或按约定顺序合并后发版）。

## 2. 当前并行任务分工与文件锁定表

| Task ID | Worktree / CWD | 分支 | 负责范围（互不重叠） | 当前状态 |
| :--- | :--- | :--- | :--- | :--- |
| `task_mxele9ag_fe37ee` | `/tmp/mir-wt-at-mention` | `feat/at-file-mention` | 输入框 `@` 符号本地文件/目录感知与候选列表（`ChatComposer.vue`、`pathMention.ts`、`ipc.ts`） | 并行中 |
| `task_plugin_platform` | `/tmp/mir-wt-plugin-platform` | `feat/plugin-platform` | MIR 插件底座增强（`src/main/plugins.ts`、`src/renderer/src/plugins/`、左栏/全局插件视图、MCP/Skills/Rules 注入等） | 并行中 |
| `task_mir_cloud_dev` | `~/a/code/my-plugin` | (独立仓库) | 参考 `my-plugin` 与 `my-remote-ide` 开发独立插件 `my-plugin` | 等待底座合流后启动 |

## 3. 合并与清理流程
1. 并行 Worker 完成后，在各自 worktree 提交 commit，向主会话汇报改动文件与 `typecheck`/`build` 验证结果。
2. 主会话按顺序将各 `feat/*` 分支合并回 `main`（解决可能的极少冲突）、跑全量验证、统一升级版本并打 tag 发布正式版。
3. 发布完成后清理临时 worktree 与分支：`git worktree remove /tmp/mir-wt-...` & `git branch -d feat/...`。

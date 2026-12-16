# 任务编排 DAG 可视化

> 版本基线：MIR v0.3.139（commit `86ec42e`）
> 分支：`feat/task-dag-view`

## 1. 需求

Mirai 的任务账本（`src/main/assistant/taskStore.ts` 的 `TaskStore`）已经支持
`requirement` 顶层需求单 → `step` 子步骤的 `parentTaskId` 树，以及跨任务的
`dependsOn` 依赖边（写入时用三色 DFS 检环）。但桌面端只有**扁平列表**与**阶段分组卡片**：

- `RemotePanel.vue` 的「任务」Tab 是按状态优先级排序的一维列表，看不到任务之间的拓扑关系；
- `AssistantTaskDetail.vue:421-529` 的「阶段流水线与分支会话」只按 `stage` 分桶，只有
  父 → 子一层，`dependsOn` 只是 `531-572` 里的一串扁平 chip。

因此需要一个**依赖图视图**：一眼看清「哪些任务并行跑、哪些卡在依赖上、卡在谁身上（blocked /
attention / waitingOn）」，并可点击节点跳到任务详情。

## 2. 方案

### 2.1 数据来源：渲染进程就地聚合，主进程零改动

任务数据已经全量送到渲染进程：`getTasksSnapshot()`（`taskCoordinator.ts:116`）给出热存任务，
`assistant:tasks-history` 给出归档任务，`useRemoteStore().allMergedTasks`（`remote.ts:250`）
是两者的合并结果。再开一条 IPC 只会引入第二份数据源与同步问题。

**因此新增一个共享纯函数模块 `src/shared/taskGraph.ts`**：

- 零依赖、不 import electron，可被 esbuild 直接打包做断言（主进程/渲染进程都能用）；
- 输入是最小投影 `TaskGraphInput`（`AssistantTaskView` 结构上直接满足）；
- 输出 `TaskGraph`：`{ nodes, edges, layers, layerCount, maxWidth, cycleNodeIds,
  danglingEdges, stats, width, height, truncated, omittedCount }`。

### 2.2 建图规则

| 图元素 | 来源 | 语义 |
| --- | --- | --- |
| 依赖边 `dep → task` | `task.dependsOn[]` | `kind: 'dep'`，实线箭头；上游未 `done` 时 `pending=true`（虚线弱化） |
| 父子边 `parent → child` | `task.parentTaskId`（或 `refs.parentTaskId`） | `kind: 'parent'`，淡虚线；`pending` 恒为 false |
| 悬空边 | 端点不在节点集 | 进 `danglingEdges`（不丢弃、不抛错），组件顶部渲染提示行 |
| 自依赖 | `dependsOn` 含自身 | 进 `danglingEdges` + `cycleNodeIds`（不渲染零长边） |

### 2.3 布局：纯手写分层 DAG（零新依赖）

沿用仓库既有范式 `GitGraphTab.vue:251-352`（纯 computed 手写 lane 布局，无三方图库）：

1. **拓扑分层**：Kahn 队列 + longest-path，`layer(v) = max(layer(u)) + 1`；
   依赖边与父子边**都参与分层**（否则整棵需求树会挤在第 0 层）。
2. **层内排序**：先按 (状态优先级, stage 序, createdAt, taskId) 稳定排序，再做一次
   **重心（barycenter）排序**：第 i 层节点按「上一层前驱的平均行号」重排，减少边的交叉。
3. **坐标**：`x = PAD + layer * (NODE_W + GAP_X)`、`y = PAD + row * (NODE_H + GAP_Y)`，
   常量 `NODE_W=184 / NODE_H=44 / GAP_X=22 / GAP_Y=40 / PAD=16`（与 GitGraphTab 的
   30/14/10 同量级）。
4. **边路径**：`dagEdgePath(from, to, kind)`——依赖边同列（同 row）直连、跨列用水平三次贝塞尔；
   **父子边一律向下绕行**（控制点落在行间距的一半，`min(GAP_Y/2, 20)`），这样「需求单 →
   子步骤」的长距离连线不会和依赖边抢同一条中线（写法参照 `GitGraphTab.vue:365-375` 的
   `edgePath`，方向转为纵向分层）。
5. **环防御**：Kahn 队列空但仍有未分层节点 → 全部标进 `cycleNodeIds`、统一放到最后一层，
   **绝不抛错、绝不死循环**。正常写入路径已由 `TaskStore.validateDependencies()`
   （`taskStore.ts:570-586` 三色 DFS）拒绝 `dependency_cycle`，此处只防归档裁剪 /
   手工改 `tasks.json` / `normalizeTask()` 宽松加载带来的脏数据。
6. **规模护栏**：`MAX_GRAPH_NODES = 200`，超限按输入顺序裁剪并置 `truncated` +
   `omittedCount`，组件顶部显示「仅展示前 N / M 个」。

### 2.4 卡点派生（文案键 + 语义色调，不新造颜色 token）

`dagSublineKey(input)` 按优先级给出节点副行的 i18n key：

```
blocked + attention      → remote.taskAttentionKinds.{question|approval|decision}
blocked + dependencyAlert → remote.taskDagDependencyAlert
blocked 其它              → remote.taskWaitingOn.{waitingOn}
failed + failure.code    → remote.taskDagFailedCode（带 {code} 参数）
failed                   → remote.taskDagFailed
working                  → remote.taskWaitingOn.worker
paused/done/cancelled    → remote.taskDag{Paused|Done|Cancelled}
open + dependencyAlert   → remote.taskDagDependencyAlert
open + waiting_dependency → remote.taskWaitingOn.dependency
open + ready             → remote.taskDagReady
open 其它                 → remote.taskWaitingOn.{waitingOn}
```

节点色调一律取 `taskStatusTone(status)`（`src/shared/statusColors.ts:231`），组件里用
`taskStatusColorVars()` 写入 `--status-color` / `--status-bar`，**不写任何色值字面量**，
因此深浅主题与 24 套主题自动跟随。

### 2.5 并行度三值

任务账本**没有**并行上限字段（全仓无 `maxConcurrent` / `concurrency`），因此并行度只能派生，
`stats` 同时给出三个口径：

- `maxWidth`：**静态并行度** = 拓扑分层后同层节点数最大值（理论上最多能同时跑几个）；
- `stats.working`：**运行中** = `status === 'working'` 的节点数；
- `stats.ready`：**可立即派发** = `open` 且依赖就绪（无 `dependencyAlerts`；
  给了 `queueState` 时以 store 的 `queueState === 'ready'` 为准）。

顶栏统计行一次性展示：`节点 N · 层 L · 并行度 P · 运行中 W · 可派发 R · 卡点 B`。

### 2.6 UI 挂载与交互

沿用 `schedules` 分区的既有模式（侧栏 `sectionTab` + 主区面板 + store 状态）：

- 侧栏第 4 个 `.subtab-btn`「依赖图 / DAG」，插在 `任务` 与 `定时任务` 之间，
  沿用 `v-if="historyTab === 'active'"` 约定（归档 Tab 下不显示图表类分区）；
- `sectionTab` 类型抽成 `AssistantSidebarSectionTab = 'branches' | 'tasks' | 'dag' | 'schedules'`，
  `SECTION_TAB_STORAGE_KEY` 白名单同步扩展；
- 原先散落的 4 处 `'schedules'` 特判（搜索框 placeholder / 搜索按钮显隐 / `headShowsTabs` /
  `openSearch` / `setHistoryTab`）收敛为显式函数 `isGraphSectionTab(tab)`（`dag` 与 `schedules`
  都不吃关键词搜索），避免「新增 Tab 必漏改」；
- 主区在 `AssistantTaskDetail` **之前**插入 `TaskDagView` 分支
  （模板顺序：定时编辑 > 任务详情 > **DAG** > 聊天），点节点调 `openTaskDetail(id)` 进详情，
  详情关闭后 `taskDagOpen` 仍为真 → 自然回落到 DAG；
- `stores/remote.ts` 新增 `taskDagOpen` / `setTaskDagOpen`，与侧栏 `setSectionTab('dag')` 双向同步。

### 2.7 视觉（用户偏好硬约束）

纯文字轻量风格，**无胶囊、无圆角徽章堆叠、无重边框、无阴影**：

- 节点 = 1px `--border-subtle` 描边（`rx=3`）+ 左侧 2px 状态竖条 + 两行文字
  （标题截断 13 字 + 副行状态/卡点文案截断 16 字）；
- 统计行、图例、提示行全部纯文字（等宽数字 `tabular-nums`）；
- hover / focus 只改 `opacity` 与描边色，不做位移/缩放；
- 节点 `tabindex="0" role="button"`，`@click` / `@keydown.enter` / `@keydown.space` 均可跳详情。

## 3. 文件清单

### 新增

| 路径 | 说明 |
| --- | --- |
| `src/shared/taskGraph.ts` | 纯函数图构建 + 分层布局 + 卡点/并行度派生 + 边路径（零依赖） |
| `src/renderer/src/components/center/TaskDagView.vue` | DAG 主视图（SVG 分层渲染 + 点击跳详情） |
| `scripts/task-dag-selftest.mjs` | 自测（esbuild 断言 + Vite SSR + 源码守卫 + 变异自证） |
| `docs/plans/task-dag-view.md` | 本文档 |

### 修改

| 路径 | 改动 |
| --- | --- |
| `src/renderer/src/components/center/RemotePanel.vue` | dag subtab / 主区 `TaskDagView` 分支（`:tasks="dagTasks"`，与侧栏计数同源）/ `AssistantSidebarSectionTab` 具名类型 / `isGraphSectionTab()` 收口 5 处特判 / `dagTasks` computed / `closeTaskDag()` |
| `src/renderer/src/stores/remote.ts` | `taskDagOpen` ref + `setTaskDagOpen()` + return 对象导出 |
| `src/renderer/src/i18n/locales/zh-CN.json` | 新增 19 个 `remote.taskDag*` key |
| `src/renderer/src/i18n/locales/en.json` | 同上（逐 key 齐平） |
| `package.json` | 新增 `task-dag:selftest` 脚本行 + `selftest` 链中插一处（**未改 version**） |

### 明确未改

`src/main/assistant/taskStore.ts`、`taskCoordinator.ts`、`bridge.ts`、
`src/preload/index.ts`、`src/renderer/env.d.ts`、`src/shared/assistantTasks.ts`
（源码守卫断言 `taskStore.ts` 无 `taskDag` 痕迹）。

## 4. 已知限制

1. **归档任务默认不进图**：`dagTasks` 只保留未终态或仍在 2 小时宽限期内的任务
   （`isTaskInActiveView`），避免历史归档把图撑爆。指向已归档任务的依赖边会进
   `danglingEdges` 并在图上方以纯文字提示，**不静默丢边**。
2. **节点上限 200**：超过后按输入顺序裁剪，提示「仅展示前 N / M 个」。没有做「按需求折叠」的
   二级降级，任务量极大时建议先在侧栏用搜索/父子过滤缩小范围。
3. **布局不做交叉最小化**：只做一层重心排序（barycenter），不做多层迭代/坐标优化。
   分层图在宽图上仍可能有交叉，这是零依赖手写布局的取舍（引 d3/dagre/elkjs 约 90–280KB
   min，与收益不成比例）。
4. **父子边与依赖边同时参与分层**：需求单下的子步骤既受 `parentTaskId` 又受 `dependsOn`
   约束，层级取两者最长路径，可能出现「子步骤被排到需求单右侧多层」的情况（符合语义，
   但与纯树形视图的观感不同）。
5. **环只在渲染层兜底**：写入路径已检环，`normalizeTask()` 加载时不检环。真出现环时全部
   环节点会堆到最后一层并加 `isCycle` 虚线描边，不会崩溃，但布局不保证可读。
6. **SVG 无 text-overflow**：标题/副行只能按字符数手工截断（13 / 16 字），超长中英混排可能
   略早截断。

## 5. 验证

```bash
npm run typecheck
npm run i18n:check
npm run task-dag:selftest     # 178 条断言 + 4 组变异自证
npm run build
npm run selftest              # 聚合全链
```

自测覆盖：线性链分层与并行度、菱形分层、父子树边、环防御（含自依赖）、悬空依赖、
卡点派生（attention / waitingOn / dependencyAlert / failure.code）、并行度三值、
**反事实对照**（dependsOn 清空 vs 保留 → 边数 0 变 3、并行度 3 变 1）、规模护栏、
Vite SSR 渲染（`<rect>` 数量、卡点文案、统计行、`data-task-id` 锚点、空态、环/悬空提示）、
源码守卫（subtab / 挂载 / store 导出 / 零图库依赖 / 无胶囊无阴影 / i18n 齐平 / 主进程未污染）、
变异自证（maxWidth 写死 1、删环防御、清空 dependsOn 边、stats 用未去重 input → 4/4 killed）。

### 5.1 验收返工收口（独立只读验收 3 条非阻塞项）

1. **`stats` 与 `nodes` 去重口径统一**：`nodes` 由 `byId` 对 `taskId` 去重产出，但
   `working/ready/blocked/attention` 原先直接对原始入参 `input` 计数，入参含重复 `taskId`
   时会出现 `total=2 但 working=2`。现统一遍历 `byId.values()`（`taskGraph.ts` 的
   `const uniqueTasks = [...byId.values()]`），并加断言 7b + 变异 M4 锁死该口径。
2. **侧栏计数与图节点同源**：`<TaskDagView>` 的 `:tasks` 由 `remoteStore.allMergedTasks`
   改为 `dagTasks`（`isTaskInActiveView` 过滤后），与 subtab 计数 `dagTasks.length` 完全一致，
   杜绝「Tab 显示 3、图里画 10」；源码守卫 10b2 断言绑定关系，防止回退。
3. **`aria-label` 不再拼裸 i18n key**：改用新增的 `ariaLabelOf(node)`，复用
   `sublineOf(node)` 的已翻译文案（SSR 断言 aria-label 不含 `remote.` 前缀，
   实测输出 `调研登录链路（无）` / `实现登录修复（Worker 执行中）`）。同时清理
   `refreshTasks()` 里 `sectionTab === 'dag'` 的不可达归档分支（`dag` subtab 仅在
   `historyTab === 'active'` 时可见，且 `setHistoryTab('archived')` 会把 `dag` 切回 `branches`）。

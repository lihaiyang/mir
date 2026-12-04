# mir dev 发版报告：goodui UI 修复提交 + 0.2.20-dev.0 发布

- 生成时间：2026-11-27 15:42（Asia/Shanghai）
- 仓库：`/Users/lihaiyang12/Documents/GitHub/mir`，分支 `dev`，remote `origin = https://github.com/lihaiyang/mir.git`
- 本单范围：把上一张工单（ticket_mwykr36l_0424a44d89，goodui 评审修复）的代码与报告提交，并按项目既有 CI 流程发布 dev 版本
- 本次唯一新增文件：本报告。`ria-runs/` 为执行产物目录，未提交

---

## 0. 结论速览

| 项 | 结果 |
|---|---|
| 提交 | 4 个 commit：`e7007ee`（UI 修复 + 报告）、`4c9c788`（0.2.19 版本号）、`faafbe7`（依赖闭包补全）、`30b4357`（0.2.20 版本号） |
| 改动规模 | `5dd59cf..30b4357`：46 个文件，+6235 / −856 |
| 版本 | `0.2.20-dev.0`，tag `dev-0.2.20`（annotated `c6374c7` → 提交 `30b4357`），符合 README 的 “`X.Y.Z-dev.N` ↔ `dev-X.Y.Z`” 规则 |
| 发布类型 | **推送到远端 + GitHub Actions 自动构建并发布到 GitHub Releases**（非本地包、非内部分发） |
| CI | run [45958593994](https://github.com/lihaiyang/mir/actions/runs/45958593994) 成功（07:27:36Z → 07:30:38Z） |
| Release | [dev-0.2.20](https://github.com/lihaiyang/mir/releases/tag/dev-0.2.20)：dmg 156,009,952 B、zip 155,478,519 B、blockmap 161,984 B，均 `state=uploaded` |
| 签名 | **未签名 / 未公证**（ad-hoc，见 §8） |
| 边界 | 基线 73 条未提交项 → 提交后 29 条；已提交的 44 条基线项与提交清单逐条对应；**除本报告外新增条目 0**（现 30 条 = 29 + 本报告） |
| 用户下一步 | 已装 MIR Dev 的用户可等应用内更新；或从 Release 页下载 dmg 安装。无需手动上传任何东西 |

---

## 1. 只读基线（开工前状态）

开工前仓库已有大量与本次任务无关的未提交改动（别的会话在途的 bookmarks / ACP / 编辑器改动）。基线快照：

- 文件：`ria-runs/session-32d28b75-cac1-4cf8-a3a8-20768741138a/baseline-ticket4-git-status.txt`
- 数量：`73` 条 = `62` 个 `M`（已跟踪被修改）+ `11` 个 `??`（未跟踪）
- 处置：**未执行任何 `git stash` / `checkout` / `clean` / `reset --hard`**；未使用 `git add -A` 或 `git add .`，全部按显式路径 `git add -- <path>`

---

## 2. 授权与提交策略

- 原工单假设“只有 8 个代码文件”。核对 `git diff` 后确认：上一张工单实际触及 **31 个已跟踪文件 + 2 个新组件**，其中 23 个文件在开工前就已被别的会话改过，且两批改动在同一文件、甚至同一 hunk 内交错（例如 `src/renderer/src/App.vue` 同时含别的会话的 `useBookmarkStore` 导入与本单的 `<ToastHost>`；`src/renderer/src/components/center/BrowserPanel.vue` 的 +1313/−39 里既有 tab 拖拽/书签工作，也有本单 21 个 `aria-label`）。
- 因此向用户说明三种选择后，用户选择 **方案 B：整文件提交，把在途的 bookmarks/ACP/浏览器改动一并提交，并在 commit message 中如实写明**（不是把别人的半成品“据为己有”，而是记录该边界）。
- 随后 CI 因“提交子集 import 了未提交的模块”而 typecheck 失败（见 §4）。用户追加授权（m00841）：**补齐依赖闭包、在打 tag 前先跑 CI 等价检查、并另发 `dev-0.2.20`，不删除/不改动 `dev-0.2.19`**。
- 全程未使用 `--force`，未删除任何远端 tag。

---

## 3. 提交清单

```
$ git log --oneline -5
30b4357 release: v0.2.20-dev.0（补齐依赖闭包后可独立构建）
faafbe7 fix(build): 补全在途功能依赖闭包，使已提交子集可独立编译
4c9c788 release: v0.2.19-dev.0（goodui UI 修复 + 无障碍/对比度）
e7007ee fix(ui): 应用 goodui 评审修复；按用户授权连同在途 bookmarks/ACP 改动整文件提交
5dd59cf release: v0.2.18-dev.0（修复项目切换时侧栏宽度动画）
```

### 3.1 `e7007ee` — goodui UI 修复 + 两份报告（35 files, +5587/−838）

一句话：把 goodui 评审提出的 10 项 a) 类修复落地——无障碍 aria、TabBar/文件树键盘可达、switch 语义、对比度 token、字号体系、反馈层统一、i18n 补全、按钮去重、对齐；并按用户授权连同在途 bookmarks/ACP 改动整文件提交。

文件（35）：

```
docs/goodui-ui-fixes-20261127-1414.md
docs/goodui-ui-review-20261127-1227.md
src/renderer/src/App.vue
src/renderer/src/assets/main.css
src/renderer/src/components/AcpSettingsSection.vue
src/renderer/src/components/HarnessSettingsSection.vue
src/renderer/src/components/NotificationToast.vue
src/renderer/src/components/PluginManager.vue
src/renderer/src/components/SettingsTab.vue
src/renderer/src/components/UpdateToast.vue
src/renderer/src/components/UserscriptsSettingsSection.vue
src/renderer/src/components/WorkspaceModal.vue
src/renderer/src/components/center/AcpChatTab.vue
src/renderer/src/components/center/BrowserPanel.vue
src/renderer/src/components/center/BrowserTab.vue
src/renderer/src/components/center/CenterPane.vue
src/renderer/src/components/center/MarkdownPreview.vue
src/renderer/src/components/center/TabBar.vue
src/renderer/src/components/center/TerminalTab.vue
src/renderer/src/components/center/WorkflowTab.vue
src/renderer/src/components/center/acp/ChatMessage.vue
src/renderer/src/components/center/acp/PermissionCard.vue
src/renderer/src/components/center/acp/ToolCallCard.vue
src/renderer/src/components/left/AgentCommandsModal.vue
src/renderer/src/components/left/LeftPane.vue
src/renderer/src/components/right/AcpAgentsPanel.vue
src/renderer/src/components/right/FileTreeRight.vue
src/renderer/src/components/right/RightTreeNode.vue
src/renderer/src/components/ui/PromptDialog.vue      (新增)
src/renderer/src/components/ui/ToastHost.vue         (新增)
src/renderer/src/i18n/locales/en.json
src/renderer/src/i18n/locales/zh-CN.json
src/renderer/src/stores/acp.ts
src/renderer/src/stores/browser.ts
src/renderer/src/stores/settings.ts
```

### 3.2 `4c9c788` — release: v0.2.19-dev.0（2 files, +3/−3）

一句话：把 `package.json` / `package-lock.json` 版本设为 `0.2.19-dev.0`（对应 tag `dev-0.2.19`）。

### 3.3 `faafbe7` — 依赖闭包补全（9 files, +645/−15）

一句话：把 `e7007ee` 已提交代码所 import、但当时仍留在工作区未提交的模块补齐，使“已提交子集”能从干净 checkout 独立编译（0.2.19 CI 失败的直接修复）。

| 文件 | 角色 |
|---|---|
| `src/renderer/src/stores/bookmarks.ts`（新增） | `App.vue:58`、`BrowserPanel.vue:335`、`BrowserTab.vue:65` 引用 |
| `src/renderer/src/utils/webviewScrollbar.ts`（新增） | `BrowserPanel.vue:350`、`BrowserTab.vue:69` 引用 |
| `src/main/acp/chatStore.ts`（新增） | `sessionManager.ts:37` 引用 |
| `src/shared/acp.ts` | 新增 `AcpMcpServerConfig`、`AcpConfig.mcpServers/autoOpenModifiedFiles/restrictFsToWorkspace`、`AcpRegistryAgent.installed`、ContentBlock image 变体、`AcpChatSearchResult`/`AcpPersistedChatItem` |
| `src/preload/index.ts` | `ElectronAPI.onBrowserAction`、`acpSaveChatItems/acpLoadChatItems/acpSearchChats` |
| `src/renderer/env.d.ts` | 上述 API 的类型声明 |
| `src/renderer/src/components/center/acp/ChatComposer.vue` | emit `{ text, images }` 以匹配 `AcpChatTab.vue:72` |
| `src/main/acp/sessionManager.ts` | 会话 cwd 注册与持久化调用 |
| `src/main/acp/handlers/fs.ts` | `registerSessionCwd/unregisterSessionCwd`（`sessionManager.ts:58` 使用） |

### 3.4 `30b4357` — release: v0.2.20-dev.0（2 files, +3/−3）

一句话：版本号推进到 `0.2.20-dev.0`，与 tag `dev-0.2.20` 的 `X.Y.Z` 严格一致（README 的硬性要求，否则 updater 拼资产名会 404）。

---

## 4. 为什么需要 0.2.19 → 0.2.20 两个 tag（失败复盘）

- 0.2.19 的 CI：run **45958167418**，在 `build-mac / Typecheck` 步骤失败。
- 首个报错：`src/renderer/src/components/AcpSettingsSection.vue(225,41): error TS2339: Property 'enabled' does not exist on type '{ argsText: string; envText: string; }'`。
- 根因：`e7007ee` 提交的子集里，`BrowserPanel.vue`/`BrowserTab.vue` 引用了 `stores/bookmarks`、`utils/webviewScrollbar`，类型又来自未提交的 `src/shared/acp.ts` 与 `src/preload/index.ts`；干净 checkout 上这些模块不存在，于是类型全线漂移。
- 为什么本地没发现：本地方案是“在工作区跑 `electron-vite build`”，工作区里未提交文件仍在，编译通过；但 CI 的 `npm ci` + 干净 checkout 才暴露缺失。**教训：本地验证必须在 `git archive` 出来的干净树里跑，且必须包含 `npm run typecheck`，不能只跑 `build`。**
- 闭包定位方法（可复用）：`git archive HEAD | tar -x` 到临时目录 → 软链 `node_modules` → 循环 `npm run typecheck`，每次把报错点名的一个文件加入提交，直到 exit 0；最终 9 个文件收敛。
- 0.2.19 的处置：远端 tag `dev-0.2.19`（annotated `caf0b63` → `4c9c788`）保留不动；**该 tag 没有生成 Release、没有任何产物**。updater 读取的是 releases.atom 且按 `dev-*` tag 过滤，没有 Release 就没有条目，不会造成 404；因此 0.2.19 只是一条“构建失败”的历史记录，可忽略。

---

## 5. 边界回归校验（无关改动一条不少）

命令与结果：

```
$ wc -l baseline-ticket4-git-status.txt       # 73
$ git status --porcelain | wc -l              # 29
$ comm -23 <(sort baseline) <(sort now) | wc -l   # 44  ← 被提交的基线项
$ comm -13 <(sort baseline) <(sort now) | wc -l   # 0   ← 新增条目
```

- 基线 `73`（62 M + 11 ??）→ 当前 `29`（26 M + 3 ??）。
- 消失的 44 条全部是被提交的基线项，与 `e7007ee`(35) + `faafbe7`(9) 的文件名逐条对应；另外 2 个提交文件 `package.json`/`package-lock.json` 开工前是干净的（不在基线里），属版本号推进，符合预期。
- **除本报告外新增条目 0**：上述对比在写报告前测得；写入本报告后 `git status` 为 30 条（原剩余 29 + 本报告 1），没有其他基线之外的新 dirty 条目。
- 当前仍保留在工作区、未提交的 29 条（属于别的会话/后续工作，本单不处理）：

```
 M src/agent/agent.ts
 M src/main/acp/config.ts
 M src/main/acp/handlers/permission.ts
 M src/main/acp/index.ts
 M src/main/acp/registry.ts
 M src/main/git.ts
 M src/main/index.ts
 M src/main/ipc.ts
 M src/main/plugins.ts
 M src/main/search.ts
 M src/renderer/src/components/QuickOpenModal.vue
 M src/renderer/src/components/SettingsOverlay.vue
 M src/renderer/src/components/StatusBar.vue
 M src/renderer/src/components/StatusBarPicker.vue
 M src/renderer/src/components/TitleBar.vue
 M src/renderer/src/components/center/DiffTab.vue
 M src/renderer/src/components/center/EditorTab.vue
 M src/renderer/src/components/center/FileTab.vue
 M src/renderer/src/components/center/acp/SessionHeader.vue
 M src/renderer/src/components/right/GitPanel.vue
 M src/renderer/src/components/right/RightPane.vue
 M src/renderer/src/components/right/SearchPanel.vue
 M src/renderer/src/components/ui/icons.ts
 M src/renderer/src/plugins/builtin.ts
 M src/renderer/src/stores/tabs.ts
 M src/renderer/src/utils/monacoModels.ts
?? ria-runs/
?? src/agent/mcp.ts
?? src/agent/projectContext.ts
```

- 提交内容里不含 `dist/`、`release/`、`node_modules/`、构建产物或日志：`git show --name-only` 的四个 commit 合计 46 个路径，全部是源码/文档/两处版本文件（见 §3），无构建目录。

---

## 6. 验证

### 6.1 本地 CI 等价检查（在 `30b4357` 的干净树上）

方法：`git archive 30b4357 | tar -x -C /tmp/mir-rel`，软链仓库 `node_modules`。

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | EXIT=0 |
| `npm run i18n:check` | EXIT=0，`2 个语言文件，594 个 key，@ 转义与 key 齐平均正常` |
| `npm run build`（`electron-vite build`） | EXIT=0（22.13s） |

### 6.2 CI 实际运行

`gh run view 45958593994`：`conclusion=success`，`headSha=30b4357`，job `build-mac` 全部步骤成功（Install → Typecheck → Check i18n → Build & package → **Verify package** → Upload artifacts）。

`scripts/verify-package.sh release` 在**即将上传的那份 zip 上**打印的关键行：

```
version : 0.2.20-dev.0
channel : dev
expect  : MIR Dev.app (com.mir.ide.dev)
artifact: release/MIR-Dev-0.2.20-dev.0-arm64-mac.zip
bundle  : MIR Dev.app (com.mir.ide.dev)
icon    : build/icon-dev.icns (matches bundle)
-rwxr-xr-x ... node-pty/prebuilds/darwin-arm64/spawn-helper
✓ package verified
```

即：版本号、通道、包名 `MIR Dev.app`、bundle id `com.mir.ide.dev`、dev 图标、以及 node-pty `spawn-helper` 的可执行位，都在产物层面被逐项校验通过（这些正是此前“dev 包盖掉稳定版”和“终端完全不可用”两类事故的守卫）。

### 6.3 启动冒烟

- 对象：`/tmp/mir-rel`（`git archive 30b4357` + `npm run build` 产物，Electron 44.3.0）
- 命令：`env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron .`，运行 12 秒后主动 kill
- 结果：`STATUS=alive pid=50349`；日志仅有开发态 CSP 警告和 undici 实验特性警告；`LEFTOVER=no`（无残留进程）

### 6.4 本地重新打包的尝试（未成功，原因=网络）

在 `/tmp/mir-rel` 执行 `npx electron-builder --mac --arm64 --publish=never`：

- `npm run build` 部分：`BUILD_EXIT=0`
- electron-builder 阶段：`⨯ The server aborted pending request … ReadError: The server aborted pending request`，卡在下载 Electron 分发包；重试一次仍在同一位置停滞（本机到 GitHub release CDN 的吞吐约 60 KB/s，下载 148 MB 资产需 40 分钟以上）。
- 结论：**这是本机网络问题，不是代码/配置问题**；CI 已在同一 commit 上完成打包并通过产物校验，因此以 CI 产物为准。本地不产出第二份包。

---

## 7. 产物（Release 资产）

Release 页：https://github.com/lihaiyang/mir/releases/tag/dev-0.2.20

| 资产 | 大小（字节） | 状态 |
|---|---|---|
| `MIR-Dev-0.2.20-dev.0-arm64-mac.dmg` | 156,009,952 | uploaded |
| `MIR-Dev-0.2.20-dev.0-arm64-mac.zip` | 155,478,519 | uploaded |
| `MIR-Dev-0.2.20-dev.0-arm64-mac.zip.blockmap` | 161,984 | uploaded |

下载地址（GitHub Releases）：

- dmg：https://github.com/lihaiyang/mir/releases/download/dev-0.2.20/MIR-Dev-0.2.20-dev.0-arm64-mac.dmg
- zip：https://github.com/lihaiyang/mir/releases/download/dev-0.2.20/MIR-Dev-0.2.20-dev.0-arm64-mac.zip
- blockmap：https://github.com/lihaiyang/mir/releases/download/dev-0.2.20/MIR-Dev-0.2.20-dev.0-arm64-mac.zip.blockmap

> 大小处于历史正常区间（zip 与 dmg 相差 ~0.5 MB，与既有 dev 包形态一致）。

---

## 8. 发布类型、签名与用户下一步

- **发布类型：推送到远端 + CI 自动发布到 GitHub Releases。** 具体是 `git push origin dev`（`4c9c788..30b4357`，快进、无 force）与 `git push origin dev-0.2.20`（新建 tag）。剩下的事 CI 已全部做完，**没有内部分发页需要手动上传**。
- 远端现状：`refs/heads/dev = 30b4357d577b4ef3d0559e5ba1152e0afec71bb7`；`refs/tags/dev-0.2.20 = c6374c72419ad5e7646f7bea56526fb06cf1f04d`（annotated → `30b4357`）。
- **未签名 / 未公证**：构建未使用任何签名证书或 notarytool 凭据（`.github/workflows/release.yml` 只注入 `GITHUB_TOKEN`；`package.json:104` 为 `hardenedRuntime: false`）。这是项目既有状态，不是本单的降级——历史 dev 包同样如此。首次打开若被 Gatekeeper 拦截，需右键“打开”或在“系统设置 › 隐私与安全性”里放行。
- 通道隔离：dev 包为 `MIR Dev.app` / `com.mir.ide.dev` / `MIR-Dev-*`，与稳定版 `MIR.app` / `com.mir.ide` 完全分离，可并存；updater 按 tag 前缀过滤 feed（`v*` 稳定、`dev-*` dev），dev 包不会进稳定通道。
- **用户下一步（二选一，均无需我这边再操作）**：
  1. 已装 MIR Dev 的用户：等应用内 `UpdateToast` 检测到 `dev-0.2.20` 后点更新（README:407 描述的既有行为）；
  2. 首次安装/手动验证：从上面 Release 页下载 `MIR-Dev-0.2.20-dev.0-arm64-mac.dmg` 安装，或下载 zip 解压运行。

---

## 9. 遗留与风险

1. **工作区仍有 29 条未提交改动**（§5 列表），属于别的会话在途工作；本单按授权未处理。后续由该会话提交时，注意其中 `src/agent/*`、`src/main/acp/*`、编辑器组件与已发布的闭包实现是同一套特性的延续。
2. **`dev-0.2.19` tag 保留**（指向 `4c9c788`），无 Release、无产物；如需清理只能由用户决定，本单未删除远端 tag。
3. **本地打包不可用**仅因网络（§6.4）；如需本地产物，建议在网络正常时执行 `npm run pack:dmg`。
4. 提交 `e7007ee` 按用户授权包含了在途的 bookmarks/ACP/浏览器改动，commit message 已明示该边界；若这些特性后续还要改，历史里会看到它们与 UI 修复同处一个提交。

---

## 10. 命令与退出码附录

```
# 边界
git status --porcelain                                  # 基线 73 → 提交后 29
comm -23 baseline now | wc -l                           # 44（被提交的基线项）
comm -13 baseline now | wc -l                           # 0（无新增 dirty）

# 提交（全部显式路径，无 -A / .）
git add -- <35 paths>  && git commit -m "fix(ui): ..."   # e7007ee
git add -- package.json package-lock.json && git commit -m "release: v0.2.19-dev.0"   # 4c9c788
git add -- <9 paths>   && git commit -m "fix(build): ..." # faafbe7
git add -- package.json package-lock.json && git commit -m "release: v0.2.20-dev.0"  # 30b4357

# 干净树验证（/tmp/mir-head、/tmp/mir-rel）
git archive 30b4357 | tar -x -C /tmp/mir-rel
npm run typecheck        # EXIT=0
npm run i18n:check       # EXIT=0（2 文件 / 594 key）
npm run build            # EXIT=0（22.13s）

# 推送（无 force）
git push origin dev                    # 4c9c788..30b4357
git push origin dev-0.2.20             # [new tag]

# 产物校验（CI 日志摘要）
gh run view 45958593994 --log | grep -E 'version :|channel :|bundle  :|package verified'
# version : 0.2.20-dev.0 / channel : dev / bundle : MIR Dev.app (com.mir.ide.dev) / ✓ package verified

# Release 资产
gh release view dev-0.2.20 --json assets
```

---

_本报告是本单唯一新增文件；`ria-runs/session-32d28b75-cac1-4cf8-a3a8-20768741138a/` 下的脚本、基线快照与下载缓存均为执行过程产物，未纳入提交。_

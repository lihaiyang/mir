# acp-chats 会话正文存储 JSONL 化 + 尾部倒读 — 技术设计

- 状态：**设计稿（待评审 / 待派发实现）**
- 目标版本：v0.3.136（v0.3.135 正在发布，不在本次改动内）
- 基线：`main` @ `1097154`（`chore(release): v0.3.134`）
- 范围：`src/main/acp/chatStore.ts` 及其自测/文档/资源清单；**不动 `src/renderer/` 业务逻辑、不改 IPC 契约、不新增任何生产依赖**

---

## 0. 结论速览

| 指标（68MB / 10,023 items 主会话） | 改造前 | 改造后（实测基准） | 依据 |
| --- | --- | --- | --- |
| 单次落盘（`preserveHeadCount=500`） | **≈440ms** 主进程同步阻塞（read 113 + parse 90 + stringify 127 + write 111） | **≈35ms**（尾部校验 27ms + 追加 1ms + 窗口 stringify ~10ms） | §4、§11 |
| 落盘（窗口与磁盘一致） | 同上 440ms | **≈30ms**（不重写任何 item 字节） | §4.3 |
| `loadChatItemsWindow(tail=500)` | **≈198ms**（整文件 `JSON.parse`） | **≈21ms**（倒读 3.0MB + 解析 500 行） | §5.2 |
| 跨会话搜索（命中大文件） | 命中后整文件 `readFile` + `JSON.parse` + 建 25.7M 字符 segments | 命中后只解析候选行；不再分配 51MB segments | §6.3 |
| 全量 `loadChatItems`（bridge / gateway / taskCoordinator） | ≈190–200ms | ≈180–200ms（**持平**） | §5.1 |
| 存储格式 | `acp-chats/<id>.json` 单行 JSON | `acp-chats/<id>.jsonl`（1 行 meta + N 行 item） | §3 |

> 基准说明：本机用 **/tmp 合成数据**（10,023 条 / 58.9–65.4MB，与主会话同量级）测得，与调研给出的现网 440ms / 68.4MB 吻合；测量脚本与门限见 §11。**全程不读不写用户真实 `acp-chats`。**

核心设计要点（三个「必须如此」）：

1. **固定宽度（空格填充）meta 首行** —— 元信息（`updatedAt` / `usage` / `metrics` / `itemCount` / `completeness`）每次落盘都变，只有把它钉在固定字节宽度里，才能用一次 `pwrite` 原地更新，而**不必重写 68MB item 区**。这是「能追加」的前提。（§3.1）
2. **`completeness` 随 meta 增量维护** —— `loadChatItemsWindow` 必须回传**整份**快照的完整性度量（渲染进程 `shouldPreferLocalSnapshot` 依赖它，算错会导致历史被回放覆盖）。整份度量在 JSONL 上要 180–250ms 才折得出，所以必须增量维护 + 全量读路径自愈。（§4.5）
3. **迁移永不先删旧文件** —— 新文件 `rename` 发布且逐项校验通过后，才 `rmSync` 旧 `.json`；任何一步失败都保留旧文件。（§7）

且**全部新增代码写在 `chatStore.ts` 单文件内，不新增任何相对 import** —— 因为 `scripts/perf-quickwin-renderer-selftest.mjs:561-577` 与 `scripts/acp-selftest.mjs:780-792` 是用字符串 `.replace()` 重写 `chatStore.ts` 的 3 个 import 后 esbuild 的；一旦新增相对 import（如 `./chatJsonl`），esbuild 会 `Could not resolve` 让整条 step 直接 FAIL（本项目已有 `history.ts` 踩过 `./unread` 的同款坑）。这两处 patch 方式建议顺带改为 `--alias:electron=<stub>`（§8.4）。

---

## 1. 现状核对（行号已复核）

`src/main/acp/chatStore.ts`（597 行）：

| 符号 | 行号 | 说明 |
| --- | --- | --- |
| `PersistedChatFile` | 29-40 | 落盘/回传记录形状 |
| `getChatsDir` | 56-60 | `<userData>/acp-chats` |
| `chatFilePath` | 62-65 | **单点路径构造**，只在这里拼 `.json` |
| `saveChatItems` | 67-112 | 93-96 行 `preserveHeadCount>0` 时**整读旧文件**；107-108 行 `writeFileSync(tmp)` + `renameSync` |
| `readChatFile` | 114-123 | 整文件 `JSON.parse` |
| `loadChatItems` | 125-129 | 全量读 |
| `ChatItemsWindowResult` | 132-140 | `total/from/completeness` |
| `loadChatItemsWindow` | 153-180 | 尾部窗口仍是整文件 `JSON.parse` 后再 `slice` |
| `SNAPSHOT_HEAD_BYTES` / `hasNonEmptyChatSnapshot` | 183 / 196-235 | 8KB 头部探测 + 整文件兜底 |
| `deleteChatItems` | 237-246 | 只删一个路径 |
| `indexCache` LRU | 257-326、412-460 | `INDEX_CACHE_BUDGET_CHARS = 12_000_000` |
| `buildPrefilter` / `streamPrefilter` | 352-410 | latin1 预筛 + 2MB 分块 + overlap |
| `loadChatIndex` / `indexFromRaw` | 412-480 | 命中即整文件读 + `JSON.parse` |
| `snippetOfSegments` | 482-498 | 「首个 user/agent 正文命中，前 30 后 50 + 省略号」 |
| `searchChatContentsMap` / `searchChatItems` | 529 / 565 | `readdir().filter(f => f.endsWith('.json'))`（566-576 两处） |

渲染器侧 `src/renderer/src/stores/acp.ts`：`HISTORY_TAIL_ITEMS = 500`（52）、`SAVE_DEBOUNCE_MS = 2000`（927）、`STREAM_SAVE_SAFETY_INTERVAL_MS = 15_000`（933）、`performSaveChat`（951，`preserveHeadCount` 在 971）、`markStreamingSaveDirty`（981）、`scheduleSaveChat`（1007）、`flushPendingSavesFor`（1027）、`flushPendingSaves`（1046）、尾部窗口读取 1262 / 1411 / 2375 / 2427、`historyHeadCount` 写入 1253 / 1354 / 2409 / 2435 / 2448。

其他节点（已确认无 `.json` 硬编码依赖，无需改动）：
- `src/main/acp/index.ts:553-581`：IPC 六个 handler（契约不变）。
- `src/main/acp/sessionManager.ts:956-961` 走 `hasNonEmptyChatSnapshot`（快路径），2684 走 `searchChatContentsMap`，2734 走 `deleteChatItems`。
- `src/main/assistant/bridge.ts:1674`、`taskCoordinator.ts:306/1291`、`remote/gateway.ts:243` 走 `loadChatItems`（全量）。
- `src/main/acp/history.ts`：只在注释里提到 `acp-chats/<id>.json`，代码不碰 chat 文件。
- `src/shared/resources.ts:751` 的 `acpChats` 是**目录** spec（与扩展名无关）；`:1089` 在 `CLEAN_PROTECTED_SUFFIXES`（永不清理）。`system-resources-selftest.mjs:369` 断言静态 spec **精确 33 条**（不是 34），本次保持 33。
- 渲染器只有 `RemotePanel.vue:1570` 与 store 调 `acpLoadChatItemsWindow`；**`AcpChatTab.vue` 完全不碰文件/格式**（只在 1625 行的注释里提及）。
- 无 `app.requestSingleInstanceLock()`（`src/main/index.ts:443` 只处理 `second-instance` 的 URL 转发）→ **多实例并发是真实可能的**，需要 §4.6 的写者归属机制。

---

## 2. 目标与不变量（实现必须逐条满足）

| 编号 | 不变量 | 验证方式 |
| --- | --- | --- |
| I1 | 落盘后磁盘内容 == `saveChatItems` 语义（`disk[0..min(H,T)) ++ W`，`streaming` 置 `false`） | §8.2 往返/等价断言 |
| I2 | 任何读路径遇到「尾部半行 / 损坏末行」都不抛错，行为 == 该行不存在 | §8.2 半行恢复 |
| I3 | 稳态下 `meta.sizeAtMeta === stat.size`；不成立即触发修复（重算 `itemCount` / `completeness`，截掉半行） | §8.2 自愈 |
| I4 | 迁移：新文件 `rename` 发布 + 逐项校验通过后，才允许删旧 `.json` | §8.2 + 变异 M5 |
| I5 | **读路径永远兼容旧 `.json`**，且旧文件存在时新格式优先 | 现有 26 条 chatstore 断言全绿 |
| I6 | `loadChatItemsWindow().completeness === measureChatCompleteness(整份 items)` | perf-quickwin 现有断言 + 新增断言 |
| I7 | 不新增任何 npm 生产依赖（`runtimeHash` 不含变化的 `depsLockHash`） | `git diff package.json` 为空 |
| I8 | 新代码不引入 `chatStore.ts` 之外的新相对 import | 3 个自测脚本现行 patch 方式仍可构建 |

---

## 3. 问题 1 — 文件格式

### 3.1 结论：`.jsonl`，首行定宽 meta 行 + 每行一条 item

- 路径：`<userData>/acp-chats/<sessionId>.jsonl`（`chatFilePath` 拆成 `chatPaths(sessionId) → { jsonl, legacyJson }`，行号 62-65）。
- 选 `.jsonl` 而不是沿用 `.json` 的四个理由：
  1. **双读兼容无歧义**：迁移期 `.json` 与 `.jsonl` 可共存，扩展名直接区分格式，不需要「探测首字符」猜格式；
  2. 现有 `readdir().filter(f => f.endsWith('.json'))` 天然不会误捡 `.jsonl`（`.jsonl`.endsWith(`'.json'`) === false），减少一处静默错解析；
  3. 旧文件备份/降级时是 `x.json` / `x.jsonl` 两个名字，不会互相覆盖；
  4. `jq` / `wc -l` / `tail -n` 直接可用，排障成本低。
- 迁移后旧文件**删除**（校验通过后），不保留 `.bak`（避免 398MB→约 700MB 的双份占用）；降级风险见 §10.2 R6。

### 3.2 首行 meta（定宽、空格填充、`$mir` 魔数）

```json
{"$mir":"acp-chat","v":1,"sessionId":"a75401ad-…","agentId":"mir-harness","agentName":"MIR Harness","title":"…","cwd":"/Users/x/proj","createdAt":1750000000000,"updatedAt":1750000000123,"itemCount":10023,"sizeAtMeta":68421337,"completeness":{"messageCount":6682,"toolCount":3341,"totalChars":25786880},"instanceId":"5b1f…","instancePid":4242,"usage":{…},"metrics":{…}}
```

字节布局（`META_PAD_MAX = 4096`，默认宽度 2048）：

```
offset 0                       offset (W-1)  offset W
[ meta JSON ][ 若干 0x20 空格 ][ 0x0A ] [ item line 0 ] [ 0x0A ] [ item line 1 ] [ 0x0A ] …
```

- **`W` 不是常量而是「首行长度」，由首个 `0x0A` 位置决定**（读取方永远动态测），文件内自洽；写入方在需要变宽时（meta JSON 超过当前 `W-1`）走 Mode B 原子重写并取 `W' = clamp(nextPow2(jsonLen+1), 2048, 4096)`。
- 尾部空格是合法 JSON 空白：`JSON.parse(trimmedLine)` 可解析（实现里对首行 `JSON.parse(line.trim())`，天然容忍）。
- 判别规则（双保险）：**第 0 行恒为 meta**；同时带 `"$mir":"acp-chat"` 魔数。读任何行时「有 `$mir` 字段 → meta，否则 item」。`AcpPersistedChatItem` 没有 `$mir` 字段，无冲突。
- 版本：`"v":1`。读取方遇到 `v > 1` 仍按 v1 尽力读（字段只增不减），未知字段忽略（前向兼容）。
- `sizeAtMeta`：写这份 meta 时文件的字节总长（I3 的锚点，§4.4）。
- `completeness`：整份快照的 `measureChatCompleteness` 折叠结果（§4.5）。
- `instanceId` / `instancePid`：写者归属（§4.6）。
- `itemCount`：item 行数（**读取方以实际行数为准，meta.itemCount 只是快路径提示**，见 §5.4）。

### 3.3 item 行

一行一个 `JSON.stringify(item)`，**不额外包 wrapper**（省 ~10 字节/行 ≈ 100KB/主会话）：

```
{"kind":"user","id":"3f2a…","at":1750000000001,"text":"看一下\n第二行"}
{"kind":"agent","id":"9c1b…","at":1750000000002,"messageId":"m1","text":"…"}
{"kind":"tool","id":"77aa…","at":1750000000003,"toolCall":{"name":"read","content":[…]}}
```

**「一行一 item」由 `JSON.stringify` 天然保证**，需明确验证的点（都写进自测，见 §8.2-C1）：

| 输入字符 | `JSON.stringify` 输出 | 是否含裸 `0x0A` |
| --- | --- | --- |
| `\n` (U+000A) | `\n` 两字符转义 | 否 |
| `\r` (U+000D) | `\r` 转义 | 否 |
| `\t` | `\t` 转义 | 否 |
| `"` / `\` | `\"` / `\\` | 否 |
| U+2028 / U+2029 | **不转义，原样输出 UTF-8 字节 `E2 80 A8`** | 否（不含 `0x0A` 字节） |
| emoji（代理对） | 原样 UTF-8 | 否 |
| 控制字符 U+0000–U+001F | `\u00XX` 转义 | 否 |

→ 结论：**按 `0x0A` 字节切行永远安全**；但**禁止**用 `split(/\r?\n|\u2028/)` 这类「行分隔符正则」切行（会把 U+2028 内容切断）。全链路统一 `Buffer.indexOf(0x0A)` / `buf[i] === 0x0A`。

`streaming: true` 的 item 落盘时仍按现有语义改成 `streaming: false`（`saveChatItems` 第一个 map，chatStore.ts:79-81）。

---

## 4. 问题 2 — 写入策略

### 4.1 结论：三种写入模式 + 一次 meta 原地更新

```ts
type SavePlan =
  | { kind: 'append';       from: number }                       // Mode A：O(1) 追加到文件尾（热路径）
  | { kind: 'tail-rewrite'; cutOffset: number; from: number }     // Mode B1：copyFile + ftruncate + append + meta → rename（原子）
  | { kind: 'full-rewrite'; from: number; width: number }         // Mode B2：全新文件（缺失/损坏/H===0/变宽）→ rename（原子）
```

`saveChatItems(payload)` 算法（同步，保持现有签名不变）：

```ts
1. paths = chatPaths(sessionId); if (!paths) return
2. W = normalize(payload.items)                    // streaming → false（现有 79-81 行）
   H = max(0, floor(payload.preserveHeadCount ?? 0))
3. // 只有旧 .json、没有 .jsonl → 把这次保存当作「写路径惰性迁移」（§7.2）
   if (exists(legacyJson) && !exists(jsonl)) return saveWithLazyMigration(payload)
4. if (!exists(jsonl)) → Mode B2（新建；meta.width = 2048）
5. fd = open(jsonl, 'r+'); st = fstat(fd); meta = readMeta(fd)
6. if (!meta || st.size !== meta.sizeAtMeta) → repair(fd, st, meta)   // §4.4，可能修正 itemCount/completeness
7. T = meta.itemCount; keepEnd = H === 0 ? 0 : min(H, T)
   if (H === 0) → Mode B2（全量覆盖语义，§6.1 Case E）
8. seg = readLinesRange(fd, keepEnd, T)             // 只读 [keepEnd, T)，通常 ≤500 行 / ~3MB
9. j = 0; while (j < min(seg.length, W.length) && sameItem(seg[j].raw, W[j])) j++
   // sameItem：先比原始字符串（命中即等），不等再 JSON.parse 后 deepEqual（容忍 key 序差异）
10. removeBytes = st.size - (seg[j] ? seg[j].offset : metaLineEnd)
    newCompleteness = meta.completeness - fold(seg[j..])  + fold(W[j..])   // 用解析出的 seg 行做减法
11. 分派：
    - 若 removeBytes === 0            → Mode A: append(W[j..]);  pwrite meta(itemCount = keepEnd + |W|, completeness, sizeAtMeta = newSize)
    - 若 H > 0 且 removeBytes ≤ 任何值 → Mode B1: tmp = jsonl + '.tmp'
          copyFileSync(jsonl, tmp) → open(tmp,'r+') → ftruncate(tmp, cutOffset)
          → append(W[j..]) → pwrite meta(…, sizeAtMeta = tmpSize) → close → renameSync(tmp, jsonl)
    - 否则                            → Mode B2
12. 校验：fstat(jsonl).size === expectedSize，否则 throw（不删任何东西）
13. invalidateChatIndex(sessionId)
```

### 4.2 什么情况仍需重写

| 触发 | 模式 | 代价（68MB 基准） |
| --- | --- | --- |
| 正常追加 / 流式收尾只改最后几条（`H>=T`，或窗口 == 磁盘尾部） | **Mode A** | 1ms 写 + 27ms 校验 |
| `H<T` 且重叠区有分歧（例如流式中最后一条被拉长、`delivery: pending→delivered`、tool 条 finalize） | **Mode B1** | copyFile(clonefile) + truncate + append ≈ 2–25ms + 27ms 校验 |
| `preserveHeadCount` 缺省（0）= 整份覆盖语义（渲染进程拿到完整历史时） | **Mode B2** | 构建 tmp（234ms 首次量级的 stringify + write）+ rename |
| 文件缺失 / meta 损坏 / meta JSON 变宽（超过当前 `W-1`） | **Mode B2** | 同上 |
| 尾部要删的行数远大于窗口（`|W| << T - keepEnd` 且分歧点在 keepEnd 处） | **Mode B1**（cutOffset = keepEnd 行首） | 同上 |

- Mode B1 用 `copyFileSync` 先克隆整文件再 `ftruncate`，APFS 上是 clonefile（CoW，几乎免费），非 APFS/ext4 退化为顺序拷贝（65MB 实测 21ms）。
- Mode B1/B2 都通过 `renameSync` **原子发布**，任何时刻磁盘上都是「完整旧文件」或「完整新文件」，不存在「截断后崩溃丢数据」（因此**明确放弃**「原地 `ftruncate` 主文件再追加」这一更激进方案，理由见 §10.2 R3）。

### 4.3 「零改动」快路径

`j === seg.length === W.length` 且 `keepEnd === T - |W|`（窗口与磁盘尾部逐字一致）时：**不写任何 item 字节**，只 `pwrite` 一次 meta（`updatedAt` / `usage` / `metrics`）。适用于 15s 安全阀到期但这一轮没有新输出的情况。整次落盘 = 读 3MB + 比较 + 2KB pwrite ≈ 30ms。

### 4.4 崩溃自愈（尾部半行 + meta 水位）

两条规则，够用且都幂等：

- **读时容忍**：所有读路径用 `forEachLine` 逐行 `JSON.parse`，**解析失败的行一律跳过**（尾部半行必然落在末尾；若中间出现无法解析的行同样跳过，所有读者口径一致 → 下标仍然自洽，只是少一条）。绝不 `throw`。
- **写时修复**（`repair(fd, st, meta)`，触发条件 `st.size !== meta.sizeAtMeta` 或 `!meta`）：
  ```ts
  // 1) 顺序流式扫全文件：统计合法 item 行数、折叠 completeness、记录最后一个 0x0A 的偏移
  // 2) 若末尾存在无换行的残余字节（半行）→ ftruncate(fd, lastNewlineOffset + 1)
  // 3) 重写 meta：itemCount=合法行数, completeness=折叠值, sizeAtMeta=新 size
  ```
  - 只在**异常路径**执行（正常路径 `size === sizeAtMeta` 不触发），68MB 全扫 ≈ 180ms，可接受。
  - `repair` 不改动任何「完整且合法」的行 → 不会削弱 Mode A 追加的骨架。
- **写入顺序固定为「先 item 行、后 meta」**：崩溃在中间只会留下 `size > sizeAtMeta` → 下次进 `repair` 把多出来的行（含半行）判为未提交并回卷到 meta 水位；代价是丢掉「渲染进程仍在内存里、下次 flush 会重发」的那几条，语义安全。
  - 反序（先 meta 后行）会留下 `size < sizeAtMeta` → meta 声称有 N 条而实际没有，属于更危险的漂移方向，**禁止**。
- **不 fsync**：与现状一致（`writeFileSync` + `renameSync` 同样没有 fsync）。APFS 上每次 `fsync` 约 10–50ms，热路径不能接受。理由：acp-chats 是**可重建的本地缓存**（Agent 侧有 session/load 回放、`history.ts` 有元数据），断电最多丢最后一次落盘窗口（渲染进程 2s 去抖本身也只承诺这个）。
- **追加后完整性校验**：`writeSync` 返回值必须 === 写入字节数；随后 `fstat` 校验 `size === expected`，不符直接 `throw`（让 IPC 侧记录日志，不动文件）。

### 4.5 meta 的 `completeness` 增量维护

`measureChatCompleteness`（`src/shared/chatCompleteness.ts:36-62`）是**纯折叠**（对每条 item 独立累加 `messageCount/toolCount/totalChars`）→ 可增量：

- Mode A：`new = old + fold(W[j..])`
- Mode B1：`new = old − fold(seg[j..]) + fold(W[j..])`（`seg` 在重叠校验时已读出，最多 500 条，parse ≈ 10ms）
- Mode B2：`new = fold(W)`
- **自愈闭环**：`loadChatItems`（全量读，本就解析全部行）顺手 `fold(all)` 并与 `meta.completeness` 比对，不一致则 `pwrite` 修正 meta —— 把「漂移」限制在一次全量读以内，且这条路径上多花的成本是 0。
- 自测必须断言 I6（多个 append/B1 混合序列后 `completeness === measureChatCompleteness(full)`）。

### 4.6 并发（两个 MIR 实例）

现状：无 single-instance lock，`writeFileSync(tmp)+renameSync` 是「最后写者赢」，不会损坏文件但会丢更新。新格式下**原地追加 + 原地 pwrite** 在双写者下会交错。方案（无需锁文件）：

- 模块级常量 `INSTANCE_ID = randomUUID()`（`node:crypto`，内置，**不是新增依赖**）。
- `meta.instanceId` 记录当前写者：
  - 等于自己 → 正常 Mode A / B1；
  - 是别人 **且** `Date.now() - meta.updatedAt < 60_000` → **本次保存直接跳过**（记一条 `console.warn`，按 sessionId 限流；渲染进程下次 flush 会重发，不丢语义）；
  - 是别人但已静默 > 60s → 抢占：走 **Mode B2 原子重写**并写入自己的 `instanceId`/`instancePid`（等价于今天的「最后写者赢」，安全）。
- 评估过并**否决**「`O_EXCL` 锁文件」：需要处理陈旧锁（进程被杀）、锁过期竞态、跨平台删除语义，复杂度远大于收益；上面「跳过 or 原子重写」两条分支已经把最坏情况压回今天的行为。
- 读路径无锁（文件是 append-only + 原子 rename，读到的中间态要么缺最后几条，要么是旧版本，均可容忍）。

---

## 5. 问题 3 — 读取策略

### 5.1 `loadChatItems`（全量）

```ts
export function loadChatItems(sessionId: string): PersistedChatFile | null
```
- 命中 `.jsonl`：`readFileSync` 拿 Buffer → `buf.indexOf(0x0A, pos)` 原生扫描切行（**不要** `toString('utf8')` 后 `split('\n')`，实测前者 182ms vs 后者 199ms/59MB）→ 逐行 `JSON.parse`（跳过失败行）→ 组装 `{ sessionId, agentId, agentName, title?, cwd?, updatedAt, items, usage?, metrics? }`，形状与行 29-40 的 `PersistedChatFile` 完全一致。
- 顺手做 §4.5 的 completeness 自愈。
- 没有 `.jsonl` 但有 `.json` → 原 `readChatFile`（**代码不动**，I5）。
- 实测：59MB/10,024 行 **182ms**（现状 202ms，**持平**）。

### 5.2 `loadChatItemsWindow` 尾部倒读（核心收益点）

```ts
export function loadChatItemsWindow(
  sessionId: string,
  options?: { tail?: number; from?: number; to?: number }
): ChatItemsWindowResult | null
```

尾部窗口（`options.tail` 存在，渲染进程主路径 `HISTORY_TAIL_ITEMS = 500`）：

```ts
const CHUNK = 256 * 1024
fd = open(jsonl, 'r'); size = fstat(fd).size
// 1) 头：读前 min(4096, size) 拿 meta（含 total = meta.itemCount、completeness）
// 2) 尾：从 size 向前按 CHUNK 读，直到数够 (tail + 1) 个 0x0A 或 pos === 0
//    （cnt 必须 > tail：最后一行以 0x0A 结尾，需要多一个 '\n' 才能切出第 tail 行）
// 3) 拼接后按 0x0A 切行 → 取最后 tail 行 → 逐行 JSON.parse（跳过半行/损坏行）
// 4) from = max(0, total - parsed.length); to = total
```

- 需要读的字节数 ≈ 尾部 500 条的实际大小（68MB 主会话 = **3.0MB**，14 个 chunk），实测 **21ms**（现状 198ms）。单条超大（例如带 base64 图片的 5MB 一条）也能正确读：循环按「数到的换行数」判断终止，与单行长度无关；`Buffer.concat` 的总量被 `tail` 约束（最坏 = `tail` 条总字节）。
- `total` 取 `meta.itemCount`（快路径）。**若 `size !== meta.sizeAtMeta` → 先 `repair`（同步）再读**，保证 `total` 与实际行数一致。
- `completeness` 直接回传 `meta.completeness`（O(1)，I6 由自测 + 全量读自愈兜）。

区间读取（`from` / `to`，即「加载更早消息」`loadEarlierHistory`，`acp.ts:2413-2450`）：
- 单趟 4MB 分块**正向**流式扫描，只累计换行下标，**只缓冲/解析落在 `[from, to)` 的行**；其余行仅计数（`buf.indexOf(0x0A, i)` 原生扫描，65MB ≈ 50ms 量级）。内存有界（≤ 区间字节数）。
- `clampIndex`（141-144）与 `to < from → to = from` 的既有 clamp 语义原样保留（对 `.jsonl` 与 `.json` 共用同一段收尾代码）。
- 这是低频交互路径（用户点「加载更早消息」），50–80ms 完全可接受；**不做**稀疏行索引（收益小、维护面大）。

### 5.3 `hasNonEmptyChatSnapshot`（8KB 头部探测适配）

```ts
export async function hasNonEmptyChatSnapshot(sessionId: string): Promise<boolean>
```
- 只存在 `.jsonl`：
  1. `open` → `stat.size` → 读前 `min(8192, size)` 字节；
  2. `nl = head.indexOf(0x0A)`：找到 → 首行 `JSON.parse(head.toString('utf8', 0, nl).trim())` 得 meta；
     找不到（meta 行宽 > 8KB，异常）→ 回退「读足够字节再判」的整文件兜底（保持与旧实现同样的保守行为）；
  3. 判定：`size > nl + 1 && head.subarray(nl + 1).some(不是空白)` → `true`（**看字节而不只看 `itemCount`**，这样即使 meta 因崩溃偏旧也不会误判）；否则 `meta.itemCount > 0` → `true`；否则 `false`。
- 只有 `.json` → 现有 8KB 探测逻辑（196-235）**原样保留**。
- 等价性：判错的两个方向都安全（多判 `true` → `resumeSession` 快路径失败自动降级 `loadSession`；少判 `false` → 走 `loadSession`，`sessionManager.ts:961` 注释已说明）。自测断言覆盖空/非空/缺失/路径穿越/损坏 meta/超宽 meta 六种。

### 5.4 行索引的真相来源

**实际（可解析的）item 行数 = 权威**；`meta.itemCount` 只是 O(1) 提示。任何入口发现 `size !== meta.sizeAtMeta` 就 `repair` 一次把两者对齐（I3）。这样「meta 偏旧」这类崩溃残留不会让 `total/from` 算错。

---

## 6. 问题 4 — 语义等价

### 6.1 `preserveHeadCount` 等价性证明

现状（chatStore.ts:86-97）：
```ts
const head = (readChatFile(filePath)?.items ?? []).slice(0, headCount)
if (head.length > 0) items = [...head, ...windowItems]
```
即最终 `items = diskItems.slice(0, H) ++ W`（`slice` 自动 clamp）。

新实现取 `keepEnd = H === 0 ? 0 : min(H, T)`：
- `H === 0`：结果 `W` —— 与现状 `items = W` 一致（`headCount` 为 0 时不进 if 分支）。
- `0 < H < T`：保留磁盘行 `[0, H)` 原字节（Mode B1 的 `cutOffset = H 行首`，Mode A 无需截断）→ 结果 `disk[0,H) ++ W` ✅。
- `H === T`：`keepEnd === T` → 落到 **Mode A 纯追加**，结果 `disk[0,T) ++ W` —— 与现状 `slice(0,H)` 取全部 + `W` 一致 ✅。
- `H > T`：`min(H,T) = T` → 同样 Mode A 纯追加 → `disk[0,T) ++ W`，与现状 `slice(0,H) === 全部` 一致（**包括「可能产生重复」这一既有行为也一模一样**）✅。
- 文件不存在 / 无 `.jsonl` 无 `.json`：`head = []` → `W`（Mode B2）✅。

四种边界（H=0 / 0<H<T / H=T / H>T）全部写进自测（§8.2-C3）。

### 6.2 渲染器侧 `historyHeadCount` 语义不变

`historyHeadCount = saved.from`（`acp.ts:1253/2409`）、`preserveHeadCount` 传参（971）、`loadEarlierHistory` 的 `from = headCount - want, to = headCount`（2424-2425）全部基于 `loadChatItemsWindow` 返回的 `total/from`。新实现保持 `total = 实际 item 数`、`from = max(0, total - tail)` → **渲染进程代码一行不改**（§9）。

### 6.3 `searchChatItems` / `searchChatContentsMap` 适配

改动点（chatStore.ts:529-604）：
1. **文件列举**：`.endsWith('.json')` → 新增 `listChatSessionFiles(dir): Map<sessionId, { jsonl?: string; json?: string }>`（两处：`searchChatContentsMap` 538-541、`searchChatItems` 569-576），同一 sessionId 两格式共存时**优先 `.jsonl`**（避免同会话重复命中）。
2. **meta 直接供给结果字段**：`sessionId/agentId/agentName/title/updatedAt` 从 meta 取（一次 2KB 读，可忽略）。
3. **预筛不变**（这是最强的一点）：整文件 latin1 视图 + `buildPrefilter` 仍是超集判定 —— 实测 65MB 全文 `re.test(latin1)` **6ms**；命中是「可能含有」，语义与今天完全一致（`\\n` 转义变体、CJK、emoji 都照旧）。
4. **命中后不再整文件 `JSON.parse`**（新格式专属快路）：
   ```ts
   // 找到预筛命中位置 → 定界它所在的行 → 只解析这一行 → 真值校验（kind + text.toLowerCase().includes(q)）
   // 命中则按 snippetOfSegments 同一规则造 snippet（前 30 后 50 + 省略号）；不命中则继续下一个命中位置
   async function findSnippetByLineScan(fd, q, prefilter): Promise<string | null>
   ```
   行定界用 `fd.read` 从命中位置向前/向后找最近的 `0x0A`（带 8MB 单行上限保护）。
5. **≥4MB 文件不再建 segments**：`buildChatIndex` 对 ≥`STREAM_PREFILTER_MIN_BYTES` 的 `.jsonl` 不再产出 25.7M 字符的 `segments`（今天主会话每次命中要分配约 **51MB 堆**，且因超过 `INDEX_CACHE_BUDGET_CHARS / 4` 永远进不了缓存 → 每次搜索都白分配）。改为：缓存只存轻量 `{ mtimeMs, size, meta }`（`chars ≈ 0`，可常驻）；小文件仍保留 `segments` 索引（维持「重复搜索零 I/O」与现有 LRU 语义/断言）。
6. **预期收益**：主会话命中路径去掉 87ms `JSON.parse` + 51MB 分配；miss 路径与今天持平（6ms/65MB 的 latin1 扫描）；小文件行为逐字不变（仍有 `indexCache`）。

**等价性论证**：`snippetOfSegments`（482-498）返回「文件顺序中第一条 `kind∈{user,agent}` 且 `text.toLowerCase().includes(q)` 的片段」。行扫描按 `0x0A` 正序推进，只对 `kind∈{user,agent}` 的行做真值校验 → 首个命中即同一段文本 → snippet 逐字符一致。`title` 命中回落同理（`snippet || title`）。

---

## 7. 问题 5 — 存量迁移

规模：819 个文件 / 398MB；p50 290KB、p99 1.97MB、max 68.4MB（主会话）。

### 7.1 三种策略对比

| 策略 | 优点 | 缺点 | 结论 |
| --- | --- | --- | --- |
| ① 首次读/写该会话时惰性迁移 | 实现最简；单文件瞬时完成 | **读**触发的迁移会在启动恢复时同步阻塞 0.5–1s（68MB）：parse 330ms + write 200ms，用户可感知 | ❌ 全量惰性 |
| ② 启动后后台批量迁移 | 用户无感（分片、可让路、可中断）；迁移完磁盘体积下降 | 需要迁移器（节流/幂等/跳过活跃会话） | ✅ **主体采用** |
| ③ 双读兼容永不迁移 | 零风险 | 398MB 旧格式永存；写时仍要整文件重写 → **优化目标永远达不成** | ❌ 但**必须保留读兼容**（I5） |

**推荐：②+③ 混合，并把①只用于「写路径」**
- **读路径永不迁移**（I5）：两个格式都能读，`loadChatItems*` / `hasNonEmptyChatSnapshot` / search 同时支持 `.jsonl` 与 `.json`，`.jsonl` 优先。
- **写路径惰性迁移**：`saveChatItems` 发现只有 `.json` 时，先把它读起来生成 `.jsonl`（一次 ≈ 现状落盘成本 440ms，用户无额外观感），随后本次保存直接写新格式。
- **后台批量迁移器**：启动后延迟（如 20s）且仅在空闲时分片迁移剩余文件。

### 7.2 迁移器设计

```ts
// 新增导出（同在 chatStore.ts 内）
export interface ChatMigrationReport { scanned: number; migrated: number; skipped: number; failed: number; bytes: number }
export async function migrateLegacyChatFiles(opts?: {
  /** 单次调用最多迁移多少个文件（默认 8，节流用） */
  limitFiles?: number
  /** 单文件字节上限（默认 96MB，超限跳过并记日志） */
  maxBytes?: number
  /** 距离上次修改小于该毫秒数的文件跳过（默认 120_000，避免撞正在进行中的写入） */
  hotWindowMs?: number
  /** 时间预算（默认 1500ms，超时即结束本轮，留给下一轮） */
  budgetMs?: number
}): Promise<ChatMigrationReport>

/** 同步单文件迁移（写路径兜底）；成功返回 true */
export function migrateLegacyChatFile(sessionId: string): boolean
```

伪代码（单文件，两处调用共用同一核心）：

```ts
function migrateOne(sessionId): boolean {
  const { jsonl, legacyJson } = chatPaths(sessionId)!
  if (!existsSync(legacyJson)) return true

  // 情况 1：新文件已存在（上次迁移崩在「发布后、删除前」）
  if (existsSync(jsonl)) {
    const meta = readMetaOf(jsonl)                       // 只读首行
    if (meta && meta.itemCount > 0) { rmSync(legacyJson); return true }  // 幂等收尾
    // 新文件坏了 → 删掉它，走下面的正式迁移（旧文件仍在，数据不丢）
    rmSync(jsonl, { force: true })
  }

  // 情况 2：正式迁移
  let legacy: PersistedChatFile
  try { legacy = JSON.parse(readFileSync(legacyJson, 'utf8')) } catch { return false }  // 坏旧文件：不动它
  if (!Array.isArray(legacy.items)) return false
  const items = legacy.items.map(i => (i.streaming ? { ...i, streaming: false } : i))
  const meta = { …, itemCount: items.length, completeness: measureChatCompleteness(items),
                 sizeAtMeta: 0, createdAt: legacy.createdAt ?? legacy.updatedAt ?? mtime }
  const tmp = `${jsonl}.tmp`
  // 逐条写（超过 2MB yield 一次，避免主线程长阻塞）+ 首行定宽 meta
  try { writeHeader(tmp, meta, 2048); appendLines(tmp, items) } catch { rmSync(tmp); return false }

  // ★ 校验：行数必须等于 items.length，末行可解析，meta 可解析，size === sizeAtMeta
  if (!verifyJsonlFile(tmp, { expectItems: items.length })) { rmSync(tmp); return false }

  // 原子发布
  renameSync(tmp, jsonl)

  // ★ 发布后再校验一次（防 rename 与写入之间的意外），通过才删旧文件
  if (!verifyJsonlFile(jsonl, { expectItems: items.length })) return false   // 旧文件保留！
  rmSync(legacyJson, { force: true })
  return true
}
```

`verifyJsonlFile`：读首行 meta（`itemCount === expectItems`）+ 流式数 `0x0A` 行数（`=== expectItems + 1`）+ 末行 `JSON.parse` 成功（68MB ≈ 60ms，一次性）。
`writeHeader/appendLines` 在**异步**迁移器里用 `fs/promises` 分块 + `await setImmediate` 让路；`saveChatItems` 的同步路径用同步版（允许一次性 440ms，等同现状）。

**幂等与中断保证**：
| 崩溃位置 | 磁盘状态 | 下次行为 |
| --- | --- | --- |
| 写 `.jsonl.tmp` 中途 | 只有 `legacy.json` + 残缺 `.tmp` | 下次覆盖 `.tmp`；残留 `.tmp` 由清理器在启动时删除（`*.jsonl.tmp` 且 mtime > 1 天） |
| 校验失败 | 同上 | 删 `.tmp`，保留 `.json`，`failed++`，有限重试 |
| `rename` 之后、删旧文件之前 | `.jsonl` + `.json` 共存 | 读路径优先 `.jsonl`；下次 `migrateOne` 命中「情况 1」→ 校验后删 `.json` |
| 删旧文件之后 | 只有 `.jsonl` | 完成 |

**失败回滚**：单一不变量 ——「旧 `.json` 只在新文件校验通过后删除」（I4）。任何异常分支都不删旧文件、不覆盖已存在的合法新文件。

### 7.3 后台调度

- 挂载点：`src/main/acp/index.ts`（现有 IPC 注册处附近）导出 `startChatStoreMigration()`，由 `src/main/index.ts` 在窗口就绪后 `setTimeout(…, 20_000)` 触发；单飞（模块级 promise），按 `limitFiles=8` + `budgetMs=1500` 循环直到 `scanned` 无新文件（或 5 轮后停止，下次启动继续）。
- 迁移顺序：按文件大小**升序**（先把大量 p50 290KB 的小文件迁完，体积收益快；68MB 主会话放最后，避免启动后马上做最重的 IO）。
- **跳过**：`mtime` 在 `hotWindowMs` 内的文件（正在被写）；当前内存中 active 的 session（可选，从 `sessionManager` 拿活跃 sessionId 更稳）。
- 与搜索互斥：迁移器每片之间 `await setImmediate`，且搜索本身是异步有界并发（`SCAN_CONCURRENCY = 4`），冲突可接受。若某轮 `searchChatItems` 正在进行，迁移器不额外抢 IO（队列自然让路）。
- 磁盘峰值：迁移单文件时峰值 = 原文件 + 新文件 = 2×（68MB → 68+68），迁完释放一份。**不会**同时准备两份大文件（串行）。

### 7.4 旧 `.json` 删还是留

- **删**（校验通过后）。理由：398MB 的旧副本会让「磁盘占用降低」这一收益归零，且以后写入不再碰旧文件、留着只会误导排障。
- 可选逃生阀：`MIR_CHATS_KEEP_LEGACY=1` 环境变量 → 跳过 `rmSync`（一个发行版周期后可删该开关）。默认关闭（即默认删除）。

### 7.5 资源清单 / `system-resources` 同步

- `src/shared/resources.ts:751` 的 `acpChats` 是**目录** spec（walk 目录累加 bytes/files，与扩展名无关）→ **不需要改**；静态 spec 仍为 **33 条**（`system-resources-selftest.mjs:369` 的 `eq('静态路径表精确条数 = 33')` 继续成立）。
- `CLEAN_PROTECTED_SUFFIXES` 里的 `'acp-chats'`（:1089）不变（新格式同样受保护，绝不可清理）。
- `scripts/system-resources-selftest.mjs:844-845` 造的是 `s1.json`(2000) / `s2.json`(4000)，984 行断言 `[6000, 2]` → **追加** `s3.jsonl`(1000) 并把断言改成 `[7000, 3]`（证明统计与清理逻辑对 `.jsonl` 一视同仁）。
- 若未来要清理孤儿 `.jsonl.tmp`，可加一条 `prefix` spec（`acpChatsTmp`）—— 但那会把静态 spec 数从 33 变 34，并要同步 `EXPECTED_SPEC_IDS` 白名单 + i18n 文案；**本次不做**（孤儿 tmp 由 §7.2 的迁移器/启动清理器自行删除）。

---

## 8. 问题 6 — harness 侧第二份副本

`~/.mir-harness/sessions/<sessionId>.json`（同一条主会话 24MB）——**不纳入本次范围**。理由：

1. **写者与所有权不同**：由 Agent 进程（MIR Harness）写，代码在 `src/agent/sessions.ts:463-470`（`JSON.stringify(session, null, 2)` + tmp + rename），消费方是 `session/list`/`session/load`/`session/resume`，生命周期与 `acp-chats`（MIR 主进程的本地缓存）完全独立；两者一起改会把「一次存储改造」变成「跨进程格式改造」。
2. **读模式不同**：`session/load` 本来就要整份会话喂给模型（不存在「尾部窗口」需求），JSONL 的倒读+追加收益在那边要重新论证（它的瓶颈是 `null, 2` pretty-print 与反复整写）。
3. 风险隔离：`acp-chats` 出问题可以从 Agent 回放重建；`~/.mir-harness/sessions` 是**Agent 侧真相来源**，一旦迁移出错是真正的数据丢失，必须单独评审。

低成本可跟进项（不改变格式）：`sessions.ts:463` 的 `JSON.stringify(session, null, 2)` 改成紧凑 JSON 即可省 20–30% 体积/IO（24MB → 约 17MB），改动一行、无格式兼容问题；建议作为**独立的小 PR**，不进本次。

---

## 9. 问题 7 — IPC / 渲染器侧影响

**结论：IPC 契约与渲染器代码均不需要改动。**

- IPC 仍传 `items: AcpPersistedChatItem[]` 数组（`src/main/acp/index.ts:553-581` 六个 handler 的入参与返回值形状不变）；`loadChatItemsWindow` 仍返回 `{…meta, total, from, items, completeness}`（`ChatItemsWindowResult` 132-140 不变）。`src/preload` / 渲染进程类型定义零改动。
- 渲染器侧去抖/流式标脏/15s 安全阀/`prompt-end` flush（`acp.ts:927-1050`）**不需要改**：它们解决的是「渲染进程 59MB 序列化 + IPC 克隆」的频率问题，本次没有触碰它的前提。改造后主进程侧 440ms → ~35ms，去抖 2000ms **仍可保留**；等实测落地后再作为**后续优化**评估下调（例如 2000 → 800ms、安全阀 15s → 5s），那属于行为参数调整，需单独跑 `perf-quickwin-renderer:selftest` 与 tab-restore selftest。
- `preserveHeadCount`（971）语义不变（§6.1），`historyHeadCount`（1253/2409）语义不变。
- **`AcpChatTab.vue` 不需要改**：它只读 store（`sessions[id].items` / `historyHeadCount`），不直接访问文件、不感知磁盘格式（1625 行只是注释）。`RemotePanel.vue:1570` 也只调 `acpLoadChatItemsWindow`，无改动。
- 唯一「可选」的渲染器动作：把 `acp.ts:639`、`1366`、`sessionManager.ts:956`、`chatStore.ts` 文件头注释里 `acp-chats/<sessionId>.json` 的措辞改为 `.jsonl`（注释，非逻辑）。

---

## 10. 问题 8 — 自测改造清单

门禁链（`package.json:50`）里与本次相关的 4 个：`acp-chatstore:selftest`、`perf-quickwin-renderer:selftest`、`acp-tab-restore:selftest`、`system-resources:selftest`、`assistant:selftest`；`acp:selftest` **不在门禁链**（`npm run selftest` 没带它），但仍要修好。

### 10.1 `scripts/acp-chatstore-selftest.mjs`（现 26 checks）

总体策略：**现有 26 条断言基本不动**（它们直写 `acp-chats/*.json`，正好变成「旧格式双读兼容」的回归网），只在此之上**追加** JSONL 断言与新 helper。

| 位置 | 改动 |
| --- | --- |
| `writeChat`（84-110） | 保留（写 legacy `.json`）。**新增** `writeChatJsonl(sessionId, items, meta)`：按 §3.2/§3.3 写定宽 meta + item 行（自测里自建序列化，不依赖被测实现，避免「自己验自己」） |
| 109-137 的 `s-*` 全部用例 | 不动（legacy 路径）。**新增** 同名 `.jsonl` 用例组 `j-*`，与 legacy 逐条对照（搜索命中集合、snippet 逐字符相同） |
| `s-big.json`（132-139，4MB 跨 2MB 块边界） | 不动。**新增** `s-big.jsonl`：构造 >4MB JSONL，让关键词**跨 2MB chunk 边界且落在某一行中间** → 断言能搜到 |
| 229-238 `saveChatItems 后索引失效` | 不动（现在会写 `.jsonl`，同时验证 `saveChatItems`→`.jsonl`→搜索可达） |
| 240-244 `deleteChatItems` | 不动；**新增** 断言 `deleteChatItems` 同时删掉 `.jsonl`、`.json`、`.jsonl.tmp`（三条路径都不存在） |
| 256-262 `hasNonEmptyChatSnapshot` | 保留 legacy 5 条；**新增** jsonl 6 条：非空 true / 空 items false / 缺失 false / 路径穿越 false / 损坏 meta false / meta 行宽 > 8KB 的兜底 |

**新增 checks（编号供实现对齐）**：

- **C1 格式往返**：`saveChatItems` 后读原始字节 → 行数 = `1 + N`；每行只在行尾有 `1` 个 `0x0A`；用含 `\n`、`\r\n`、`\t`、`"`、`\`、U+2028、U+2029、emoji、`\u0000` 的文本作为 item.text → 仍然「一行一 item」，且 `loadChatItems` 还原的文本**逐字符相同**。
- **C2 纯追加（不重写头部）**：save N 条 → 记录 `size0` + 头 N 行字节的 sha256；再 save（`preserveHeadCount = N`，窗口 = 原尾部 + 2 条新）→ 断言 `size1 > size0`、原头部字节 sha256 **不变**、`itemCount = N+2`、`meta.sizeAtMeta === size1`。
- **C3 `preserveHeadCount` 四边界等价**：`H=0`（整份覆盖）、`0<H<T`、`H=T`、`H>T` → 与「按旧实现公式 `disk.slice(0,H) ++ W` 计算的期望数组」逐项 deepEqual（期望值由测试脚本自己算，不调被测实现）。
- **C4 半行恢复**：在 `.jsonl` 末尾追加 `{"kind":"agent","id":"half"`（无换行）→ `loadChatItemsWindow(tail)` 正常返回且不含该条、不抛错；再 `saveChatItems` → 文件尾被裁到完整行、`meta.itemCount` 修正、`sizeAtMeta === size`；连续两次 `saveChatItems` 结果一致（幂等）。
- **C5 迁移幂等 / 中断**：
  - 只放 legacy `.json` → `saveChatItems` → `.jsonl` 内容 `deepEqual` legacy items；`.json` 已删；再 save 一次不产生重复行。
  - 模拟「rename 后、删旧前」崩溃：手工同时放 `.json` + 合法 `.jsonl` → 读返回 `.jsonl` 的内容；`migrateLegacyChatFile` 后旧文件被清理；重复调用返回 `true` 且无副作用。
  - 模拟「校验失败」：(a) 写权限/路径注入让 tmp 写入抛错 → 断言旧 `.json` 仍在、无 `.jsonl`（变异 M5 的自证入口）；(b) 放一个损坏的 `.jsonl` + 合法 `.json` → 读回退 legacy。
  - `.jsonl.tmp` 残留不影响读。
- **C6 尾部倒读正确性**：N=300 条（含 1 条 1MB 的巨型条目、多条 CJK/emoji）→ `tail ∈ {1,2,7,500,999}` 与 `items.slice(max(0,N-tail))` deepEqual；`from/to ∈ {(0,10),(5,5),(290,300),(0,300),(10,5),(999,1000)}` 与 `slice/clamp` 期望一致；`completeness` 每条都与 `measureChatCompleteness(all)` 相等（I6）。
- **C7 completeness 自愈**：手工把 meta 的 `completeness.totalChars` 改错（并同步 `sizeAtMeta` 保持不变）→ `loadChatItems` 后 meta 被修正为新值（全量读路径自愈）。
- **C8 水位漂移自愈**：手工把 `sizeAtMeta` 改小 / 追加垃圾字节 → 下一次 `saveChatItems` 触发 repair，之后 `sizeAtMeta === size`、`itemCount` 与真实行数一致。
- **C9 多实例保护**：把 meta.`instanceId` 改成别的 UUID 且 `updatedAt = now` → `saveChatItems` 后文件字节**不变**（跳过）；把 `updatedAt` 改成 `now - 120_000` → 抢占成功（Mode B2 原子重写，`instanceId` 变为本进程）。
- **C10 变宽 meta**：构造超长 `title`（> 2048 字节）→ 首次保存生成更宽的首行（`W ≤ 4096`），后续保存仍能原地 pwrite（第二次 `saveChatItems` 不重写 item 区，C2 的字节校验复用）。
- **C11 大文件真实规模冒烟（不进门禁耗时预算则放 perf 脚本）**：10,023 条 / ~60MB：`saveChatItems(preserveHeadCount=500)`、`loadChatItemsWindow(500)`、`searchChatItems` 命中 + miss 各一次，断言结果正确性（数值目标放 §11 的 perf 脚本）。

### 10.2 `scripts/perf-quickwin-renderer-selftest.mjs`（55 assertions）

- 既有 55 条**全部保留**（`testMainChatStore` 直接调 `saveChatItems/loadChatItemsWindow/loadChatItems`，路径切换对它透明）。新增 3 条：
  - 落盘文件是 `.jsonl` 且 `acp-chats/` 下没有 `main-store.json`；
  - 10 条 item → 11 行（`1 meta + 10`）；
  - `preserveHeadCount` 场景下文件总行数仍为 11（头部未被重复追加）。
- **必须顺带修的构建方式（I8 的保险）**：把 561-577 的字符串 `.replace()` 改为 `--alias:electron=<stub>`，entry 直接用 `src/main/acp/chatStore.ts`（不再拷贝 `chatStore-src.ts`）。理由：现行方式对「新增相对 import」零容忍（`./unread` 同款事故已发生）。

### 10.3 `scripts/acp-tab-restore-selftest.mjs`（3 处）

- **无断言改动**：该脚本完全用 API stub（`installApi` 138-180：`acpLoadChatItemsWindow` 返回内存 `snapshots`、`acpSaveChatItems: async () => {}`，178），不落盘、不感知格式。
- 仅 3 处**注释/说明文字**里的 `acp-chats/*.json` 改为 `acp-chats/*.jsonl`（15、138、372 行附近），保持文档准确。

### 10.4 `scripts/assistant-tasks-selftest.mjs`（1 处）

- 735-766：仍写 legacy `<id>.json` 用来测 `readAgentConversation` 的截断逻辑（保留 = legacy 读兼容回归）。
- **新增**：同一断言块复制一份写 `<id>.jsonl`（用 `writeChatJsonl` 等价 helper）→ 断言 `readAgentConversation` 结果与 legacy 完全一致（`messages.length === 2`、`truncated` 标记一致）。

### 10.5 `scripts/system-resources-selftest.mjs`

- 第 844-845 行旁加 `writeBytes(join(sUd, 'acp-chats', 's3.jsonl'), 1000)`，第 984 行断言 `[6000, 2]` → `[7000, 3]`。
- 381/382/454/470 的 spec 路径与 protected 断言、369 的 `33` 条计数**全部不动**。

### 10.6 `scripts/acp-selftest.mjs`（不在门禁）

- 737-830 的 step：`hasNonEmptyChatSnapshot` 三个断言（missing/empty/nonempty）继续有效（走新格式）。顺带把 780-792 的字符串 patch 改成 `--alias:electron`（同 §10.2 理由）。
- 该脚本 step 8.5 目前因 `history.ts` 的 `./unread` 相对 import 已 FAIL（项目记忆已记录：属脚本自身问题、不在门禁内）；本次**不顺手修** step 8.5（避免混入无关改动），但把 `chatStore` 这部分的 patch 改成 alias，避免本次改造再加一处同样脆弱的依赖。

### 10.7 变异自证（≥4 个改坏点必须 FAIL）

实施时在 `scripts/acp-chatstore-selftest.mjs` 头部加「变异说明」，并用 `MIR_CHATS_MUTATION=<id>` 环境变量（或临时改源码）逐个验证：

| 变异 | 改坏点 | 必须 FAIL 的断言 |
| --- | --- | --- |
| M1 | Mode A 追加后不更新 `meta.sizeAtMeta` | C4 / C8（水位漂移检测失效 → 半行/脏尾修复断言红） |
| M2 | `keepEnd = min(H, T)` 改成 `keepEnd = H` | C3 `H > T` 边界（会算出越界偏移 / 结果条数不符） |
| M3 | `completeness` 只折叠窗口（`fold(W)`）而非整份 | C6 的 I6 断言（`completeness !== measureChatCompleteness(all)`） |
| M4 | 尾部倒读条件 `nl <= n` 改 `nl < n` | C6 `tail=1/2/7` 条数（少读一行） |
| M5 | 迁移里先 `rmSync(legacyJson)` 再写 tmp | C5「tmp 写失败后旧文件仍在」断言（数据丢失被抓） |
| M6 | 搜索文件列举仍只 `.endsWith('.json')` | C1/C2 后的 `searchChatItems` 对 `.jsonl` 的命中断言（红） |
| M7 | 读路径对无法解析的末行 `throw` 而非跳过 | C4 半行恢复（抛错即 FAIL） |
| M8 | 用 `split(/\u2028/)` 之类「行分隔符」切行 | C1 U+2028 往返断言（内容被切断） |

---

## 11. 问题 9 — 性能验证计划

### 11.1 原则

- **不写用户真实 `acp-chats`**：一切基准在 `/tmp` 沙箱（`mkdtempSync(join(tmpdir(),'mir-chats-perf-'))`），脚本开头断言所有路径前缀都在该沙箱内（防止误伤）。
- **不抢焦点 / 不弹窗**：perf 脚本是纯 node 进程（esbuild 打包 `chatStore.ts` + stub `electron.app.getPath`），**不启动 Electron**。若需在真实 Electron 里复核，必须用 `open -g -n -a <app> --args --user-data-dir=/tmp/mir-perf-userdata`（-g 不切前台），绝不 `open`/`activate` 抢用户焦点（项目记忆 `electron-e2e-no-focus-steal`）。
- 合成数据按真实分布造：10,023 条、总 ~68MB、含 CJK/emoji/引号/换行、单条最大 ~2MB（带 base64 图片的场景用另一份小规模数据覆盖，避免每次都造 100MB）。

### 11.2 新脚本 `scripts/acp-chatstore-perf.mjs`（不进门禁链，手动/CI 可选）

```
阶段 0 造数据（同一份 items 同时生成 legacy .json 与 .jsonl）
阶段 1 legacy：save（stringify+write+rename） / loadChatItemsWindow(500) / loadChatItems / search(miss) / search(hit)
阶段 2 jsonl ：save(append, preserveHeadCount=500) / save(无变动) / save(尾部改写 Mode B1)
              / loadChatItemsWindow(500) / loadChatItemsWindow(from,to) / loadChatItems
              / search(miss) / search(hit) / migration(单文件)
输出：表格 + 门限断言（任一超标退出码 1）
```

本机实测（合成 58.9–65.4MB / 10,023 条，Node v22.21，APFS）：

| 项 | 实测 |
| --- | --- |
| legacy stringify + write | 227 + 76ms（= 现网 440ms 的构成） |
| legacy `JSON.parse`（尾部窗口必须走） | 87ms（+ read/decode ≈ 198ms 总计） |
| jsonl 尾部倒读 500 条（3.0MB，14 chunk，含 parse） | **21ms** |
| jsonl Mode A 追加 1 条 + meta pwrite | **1ms** |
| jsonl 重叠校验（读 500 行 + 逐行 raw 比较） | **27ms** |
| jsonl Mode B1（copyFile + truncate + append + rename，65MB） | **21ms**（clonefile 生效） |
| jsonl 全量 load（`indexOf` 切行 + 逐行 parse） | **182ms**（legacy 202ms） |
| latin1 整文件预筛 `re.test`（65MB） | **6ms** |
| 重算整份 completeness（逐行 decode+parse 折叠） | 250ms（→ 因此必须增量维护，§4.5） |

### 11.3 验收门限（perf 脚本内置）

| 断言 | 门限 |
| --- | --- |
| `saveChatItems(preserveHeadCount=500)` on ~60MB | **≤ 80ms**（目标 ~35ms，改造前 440ms） |
| `saveChatItems` 无变动（窗口 == 磁盘尾部） | **≤ 80ms** 且文件 item 区字节不变 |
| `saveChatItems` Mode B1（尾部分歧） | **≤ 150ms** |
| `loadChatItemsWindow(tail=500)` on ~60MB | **≤ 80ms**（目标 ~21ms，改造前 198ms） |
| `loadChatItems` 全量 | ≤ legacy + 15%（不劣化） |
| `searchChatItems` miss（0 命中，全目录） | 不劣于改造前（±10%） |
| `searchChatItems` hit on ~60MB | 不劣化（应显著更快，不分配 51MB segments） |
| `migrateLegacyChatFiles` 单文件 ~60MB | 记账即可（一次性） |

### 11.4 真机复核（可选，dev only）

1. `cp -R` 一个用户 `userData` 的副本到 `/tmp/mir-perf-userdata`（**只读拷贝，不动原目录**）；
2. `open -g -n -a <dev app> --args --user-data-dir=/tmp/mir-perf-userdata`；
3. 用主进程日志打点（`console.time`/`[chatStore]` 计时，debug 开关 `MIR_CHATSTORE_TIMING=1`）确认首屏恢复与一次落盘耗时；
4. 结束后删除 `/tmp` 副本。

---

## 12. 问题 10 — 文档与风险

### 12.1 要改的文档 / 注释

| 位置 | 改动 |
| --- | --- |
| `docs/acp-client.md` §3.4「会话消息不落盘（v1）」 | 加一句指向新章节的说明（该节已过时：现为 `acp-chats/*.jsonl`，见 §15.12） |
| `docs/acp-client.md` §7.1 IPC 契约 | 注明 `acp:save-chat-items` / `acp:load-chat-items-window` 契约不变（入参/返回形状未变），仅磁盘格式变为 JSONL |
| `docs/acp-client.md` §8.1 状态模型 | `historyHeadCount` / `preserveHeadCount` 一栏补「服务端语义：`min(H,T)` 前缀 + 窗口」 |
| `docs/acp-client.md` §15（新增 **15.12**） | 本次实施记录：格式、写入三模式、倒读、迁移策略、实测数字、已知限制 |
| `src/main/acp/chatStore.ts` 文件头（1-24 行） | 改述存储格式、三模式写入、meta 定宽、`completeness` 增量维护、搜索快路 |
| `src/main/acp/chatStore.ts:4`、`:186`、`:526` | `acp-chats/<id>.json` → `.jsonl` |
| `src/main/acp/sessionManager.ts:956`、`src/renderer/src/stores/acp.ts:639/1366` | 注释里的路径措辞 |
| `scripts/acp-tab-restore-selftest.mjs:15/138/372` | 注释措辞（§10.3） |
| `docs/mir-harness.md` | 无需改动（harness 侧格式不变，§8） |

### 12.2 风险清单

| # | 风险 | 严重度 | 缓解 |
| --- | --- | --- | --- |
| R1 | **迁移中途崩溃导致会话数据丢失** | 🔴 最高 | 不变量 I4：`rename` 原子发布 + `verifyJsonlFile` 双重校验（发布前 + 发布后）+ **只有校验通过才 `rmSync` 旧 `.json`**。任何异常分支保留旧文件。自测 C5 + 变异 M5 强制覆盖 |
| R2 | 迁移后**降级**到旧版本（0.3.135 及更早）看不到历史正文 | 🟠 中 | 旧代码只读 `.json`；降级后这些会话显示为「无本地快照」，但 Agent 侧 `session/load` 仍能回放（数据未丢，只是本地缓存不可见），再升级即恢复。文档写明；提供 `MIR_CHATS_KEEP_LEGACY=1` 逃生阀（保留旧 `.json` 一个版本周期） |
| R3 | 追加过程中崩溃留下半行 / meta 水位不一致 | 🟠 中 | 读时跳过无法解析的行（I2）；写时 `repair` 按 `sizeAtMeta` 水位回卷并重算 `itemCount`/`completeness`（I3）。**明确否决**「原地 `ftruncate` 主文件再追加」方案（会把「丢 1 条」放大成「丢任意长尾」） |
| R4 | meta 首行被 torn write（2KB pwrite 被打断） | 🟡 低 | 单次 `writeSync` 一次性写完；即使损坏，`itemCount` 可由行数重算、`sessionId` 来自文件名、`agentId/agentName/title/cwd` 可由 `history.ts` 元数据或渲染进程下次保存补齐；`hasNonEmptyChatSnapshot` 用「meta 行之后是否有非空白字节」做兜底，不因 meta 坏而误判空。修复路径 = `repair` 重建 meta |
| R5 | `meta.completeness` 漂移 → `shouldPreferLocalSnapshot` 误判 → 渲染进程用回放覆盖更完整的本地记录（**历史被截断**） | 🔴 高 | 增量维护 + 三个写入模式严格对账（Mode B1 用读到的 `seg` 做减法）+ **全量读路径自愈**（`loadChatItems` 顺手校对并修正）+ 自测 C6/C7 与变异 M3。另：`loadChatItemsWindow` 的调用方（渲染进程）在 snapshot 缺失时不回退窗口度量（`acp.ts:1221-1223` 已有保护） |
| R6 | 多实例并发写同一会话（无 single-instance lock） | 🟠 中 | §4.6：`meta.instanceId` 归属 + 「用别人的活跃写者就跳过本次保存」「静默 > 60s 才抢占用原子重写」。极端情况下的最坏结果 = 今天的「最后写者赢」 |
| R7 | 迁移期磁盘占用峰值 2×（68MB → 136MB） | 🟡 低 | 串行迁移单文件、发布后立刻删旧文件；一个用户 398MB → 峰值 +68MB，可接受 |
| R8 | `chatStore.ts` 单文件膨胀（现 597 行 → 预计 ~1000 行）与可读性 | 🟡 低 | 用清晰分区注释（格式 / 写入 / 读取 / 修复 / 迁移 / 搜索）；单文件是 I8 的硬约束（3 个自测脚本的脆弱 patch），并已在 §0 说明 |
| R9 | 首行定宽假设被未来的大字段（如 `usage._meta` 膨胀）或超长自由文本（`title`）打破 | 🟡 低 | **写入侧收口**：序列化前检查长度 → 超宽走 Mode B2 变宽（`W ≤ 4096`）；超 4096 退回精确宽度 =「每次整写」（保底可用）；并对 `title` / `agentName` / `cwd` 按 UTF-8 字节截断到 `META_TEXT_MAX_BYTES = 1024B`（末尾 `…`，按 code point 截断、不劈代理对；`acp:rename-session` 对 title 无长度上限，不收口就会撑爆定宽）。**读取侧不再有 4097 / 64KB 硬上限**（返工落地）：定位首个 `0x0A` 统一走 `readFirstLineFromFd` / `readFirstLineFromHandle`，从 4096 起步倍增扩读、硬上限 `META_READ_HARD_MAX_BYTES = 1MB`；`readMetaFromFd`（写/校验/迁移/窗口读）与 `searchJsonlFile` 共用，`META_WIDTH_MAX + 1` 与 `META_READ_MAX_BYTES` 这两个写死窗口已删除。自测 C12（title 四档 2050/2100/5000/70000）+ C13（手工 5KB/70KB/200KB 首行）+ C14（截断）固定 |
| R10 | 迁移器的同步路径（写路径惰性迁移）在 68MB 上阻塞主线程 ~0.5s | 🟢 极低 | 该成本 === 现状一次落盘成本（440ms），且只在「老文件首次被我写入」时发生一次；后台迁移器会提前把大多数文件迁完（升序，先小后大） |
| R11 | `searchChatItems` 的 `readdir` 过滤漏掉 `.jsonl` 导致「搜不到新会话」 | 🟠 中 | §6.3 的 `listChatSessionFiles` 双扩展名 + 自测 C1/C2 + 变异 M6 |
| R12 | `deleteChatItems` 只删一个扩展名 → 删不干净（隐私残留 + 幽灵命中） | 🟠 中 | 同时删 `.jsonl` / `.json` / `.jsonl.tmp` / `.json.tmp` + 现有断言扩展（§10.1） |

### 12.3 实施拆分建议（按文件边界，便于并行 Worker）

| 任务 | 范围（`targetFiles`） | 验收 |
| --- | --- | --- |
| A 格式 / 写入 / 修复 | `src/main/acp/chatStore.ts`（§3、§4） | 自测 C1–C4、C8–C10 |
| B 读取（全量 / 尾部倒读 / 区间 / 头部探测） | 同文件（§5） | 自测 C6、现有 perf-quickwin 55 条 |
| C 迁移器 + 启动挂载 | `chatStore.ts` + `src/main/acp/index.ts` + `src/main/index.ts`（§7） | 自测 C5、幂等表 |
| D 搜索适配 | `chatStore.ts`（§6.3） | 现有 26 条 + `j-*`/`s-big.jsonl` 用例 |
| E 自测 + perf 脚本 + 文档 | `scripts/*`、`docs/acp-client.md` | 全门禁链 + `acp-chatstore-perf.mjs` 门限 |

> 注：A/B/D 都改同一个文件，实际应**串行给同一个 Worker**（避免冲突）；C 的启动挂载点（`index.ts`）与 E 的脚本/文档可并行。若拆分，A+B+D 合并为一个「chatStore 重写」任务。

---

## 附录 A — 对外签名清单（保持不变）

```ts
export interface PersistedChatFile {
  sessionId: string; agentId: string; agentName: string; title?: string; cwd?: string
  updatedAt: number; items: AcpPersistedChatItem[]; usage?: AcpUsageState; metrics?: AcpSessionMetrics
}
export interface ChatItemsWindowResult extends PersistedChatFile {
  total: number; from: number; completeness: ChatCompleteness
}
export function saveChatItems(payload: {
  sessionId: string; agentId: string; agentName: string; title?: string; cwd?: string
  items: AcpPersistedChatItem[]; usage?: AcpUsageState; metrics?: AcpSessionMetrics
  preserveHeadCount?: number
}): void
export function loadChatItems(sessionId: string): PersistedChatFile | null
export function loadChatItemsWindow(
  sessionId: string,
  options?: { tail?: number; from?: number; to?: number }
): ChatItemsWindowResult | null
export async function hasNonEmptyChatSnapshot(sessionId: string): Promise<boolean>
export function deleteChatItems(sessionId: string): void
export async function searchChatContentsMap(query: string, sessionIds?: Iterable<string>): Promise<Map<string, AcpChatContentMatch>>
export async function searchChatItems(query: string): Promise<AcpChatSearchResult[]>

// 新增（迁移）
export interface ChatMigrationReport { scanned: number; migrated: number; skipped: number; failed: number; bytes: number }
export async function migrateLegacyChatFiles(opts?: {
  limitFiles?: number; maxBytes?: number; hotWindowMs?: number; budgetMs?: number
}): Promise<ChatMigrationReport>
export function migrateLegacyChatFile(sessionId: string): boolean
export function startChatStoreMigration(): void   // 幂等，单飞
```

内部（不导出）关键常量与数量：

```ts
const META_MAGIC = 'acp-chat'                 // 首行 "$mir" 值
const META_WIDTH_MIN = 2048                   // 首行定宽下限
const META_WIDTH_MAX = 4096                   // 首行定宽上限（超限退回整写）
const TAIL_CHUNK_BYTES = 256 * 1024           // 尾部倒读块
const SCAN_CHUNK_BYTES = 2 * 1024 * 1024      // 已有：流式预筛/区间扫描块
const FOREIGN_WRITER_ACTIVE_MS = 60_000       // 别人实例的活跃判定
const MAX_SINGLE_LINE_BYTES = 8 * 1024 * 1024 // 行定界保护
const MIGRATION_HOT_WINDOW_MS = 120_000
```

## 附录 B — 迁移伪代码（写路径惰性版，同步）

```ts
function saveWithLazyMigration(payload): boolean {
  const { jsonl, legacyJson } = chatPaths(payload.sessionId)!
  const legacy = readChatFile(legacyJson)                // 现有 114-123，不动
  const W = normalize(payload.items)                     // streaming → false
  const H = Math.max(0, Math.floor(payload.preserveHeadCount ?? 0))
  const head = (legacy?.items ?? []).slice(0, H)         // 与现状逐字一致的语义
  const items = head.length > 0 ? [...head, ...W] : W
  const meta = buildMeta({ sessionId: payload.sessionId, agentId: payload.agentId, …,
    items, updatedAt: Date.now(), sizeAtMeta: 0 })
  const tmp = `${jsonl}.tmp`
  try {
    writeHeader(tmp, meta, META_WIDTH_MIN)               // 定宽首行（先留 sizeAtMeta 占位）
    appendAllLines(tmp, items)                           // 一行一 item
    finalizeMetaInPlace(tmp, meta, items.length)         // 回填 itemCount/completeness/sizeAtMeta
    if (!verifyJsonlFile(tmp, { expectItems: items.length })) { rmSync(tmp); return false }
    renameSync(tmp, jsonl)                               // 原子发布
    if (!verifyJsonlFile(jsonl, { expectItems: items.length })) return false  // 旧文件保留！
    rmSync(legacyJson, { force: true })
    invalidateChatIndex(payload.sessionId)
    return true
  } catch (err) {
    rmSync(tmp, { force: true })
    console.error('[chatStore] lazy migration failed, kept legacy file:', err)
    return false
  }
}
```

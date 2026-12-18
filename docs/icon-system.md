# 图标系统规范（Icon / SiteIcon）

全站图标只有两个入口，不要再新增第三套实现。

## 1. 线性图标：`components/ui/Icon.vue`（Lucide 适配层）

- 具体图形来自 **lucide-vue-next**（`components/ui/lucideIcons.ts` 的 name → 组件映射表，
  具名 import 按需打包，**禁止** `import * as` 或遍历整包桶）。
- `<Icon name="...">` 的 `name` 语义与调用方式保持不变（全仓 400+ 处调用零改动）。
- 三级渲染：
  1. 映射表命中 → lucide 组件（24×24 网格 / `currentColor` / round 端点与拐角）；
  2. 映射表没有、但 `icons.ts` 里有 → 保留的原内联 SVG（品牌类或 lucide 无对应物的图标）；
  3. 都不认识 → 当 emoji 渲染（第三方插件兼容）。
- `size` 走现有 prop；**`stroke-width` 由「设置 → 外观 → 图标风格」传入**（默认 1.75，
  lucide 默认是 2，不压会让全站变粗一档）。
- 新图标一律先在 `lucide-vue-next` 里找，确实没有才往 `icons.ts` 加内联 SVG，
  不要在各组件里手写 `<svg>`。

### 依赖与许可

| 包 | 版本 | 许可 | 位置 |
| --- | --- | --- | --- |
| `lucide-vue-next` | `^0.577.0` | **ISC** | `devDependencies`（渲染进程打包进 `out/`，不进 asar） |

放 `devDependencies` 的原因：和 `vue` / `pinia` / `monaco-editor` / `@xterm/*` 一致，
渲染层依赖全部由 Vite 打进 `out/renderer/assets`，不进 `package.json` 的生产依赖，
因此不会改变 `runtimeHash`（改了会强制客户端走全量安装包更新，而不是热更新）。

## 2. 图标风格（设置 → 外观 → 图标风格）

粗细细由 `<Icon>` 传给 lucide 的 `stroke-width` prop 驱动，底板由根级属性 + CSS 驱动：

| 值 | 含义 | 实现 |
| --- | --- | --- |
| `line`（默认） | 现行线性 | prop `stroke-width: 1.75` |
| `bold` | 更粗更实 | prop `stroke-width: 2.25` |
| `framed` | 每个图标套统一圆角底板 | `html[data-icon-style='framed']` + `box-sizing: border-box` / `padding: 2px` / `--bg-tertiary` |

`main.css` 里**不再**用 CSS 覆写 `stroke-width`（避免「两处真相」）。

## 3. 图标配色（设置 → 外观 → 图标配色）

| 值 | 含义 | 实现 |
| --- | --- | --- |
| `neutral`（默认） | 单色克制 | `stroke: color-mix(in srgb, var(--icon-lift) 20%, currentColor)` |
| `soft` | 柔和彩色（按语义分组上色） | `stroke: color-mix(in srgb, var(--icon-hue) 32%, currentColor)` |

- 都是 `html[data-icon-tint='…']` 根级属性 + 主题变量，**组件里不硬编码任何色值**。
- `currentColor` 是容器给的颜色：**选中态（accent）始终占主导**（soft 下仍有 68% accent），
  不会把选中态盖掉。
- `soft` 的色相来自 `components/ui/iconTint.ts` 的语义分组（nav / dev / action / file / ai / status），
  `<Icon>` 内联挂 `--icon-hue: var(--icon-hue-<group>)`；色值在 `main.css` 里亮/暗各一套。
- 中性色的「提亮」只在变量层：`--icon-lift-mix` 是唯一可调旋钮（调它一个数即可整体加减）。

## 4. 站点图标：`components/ui/SiteIcon.vue`

用于网页类条目（左栏 webpage / browser 行、`browser` 标签）。三级回退链**固定**：

1. `favicon` 有值（页面自报）→ `<img referrerpolicy="no-referrer">`，`@error` 时自动降级；
2. 否则字母底板（主机名首字母 → 标题首字母；配色 = `--site-badge-0..7` 令牌，按域名 hash 定色）；
3. 再否则 → `<Icon name="globe">`。

设置 → 外观 → **网页标签图标**：

- `favicon`（默认）：允许上图 1、2 级，必要时向主进程要一次站点自身 origin 的 `/favicon.ico`；
- `monogram`：只走第 2 级，**不发任何网络请求**。

monogram / 配色哈希 / 主机名提取的唯一实现在 `utils/siteIcon.ts`
（`monogramColor` / `urlMonogram` / `siteMonogram` / `bookmarkMonogram` / `extractHostname`）。

### 字母底板配色（低饱和 · 亮暗两套）

`monogramColor(seed)` 只返回 `var(--site-badge-N)` 令牌，真正色值在 `main.css`
（暗色在 `:root`，亮色在 `html[data-theme='light']`），所以同一主机名映射稳定，
且随主题自动换套。白字对比度：暗色 ≥ 4.2、亮色 ≥ 5.0，HSL 饱和度 ≤ 60%。

| 槽 | 暗色 | 亮色 |
| --- | --- | --- |
| 0 | `#5979c2` 靛蓝 | `#476cc2` |
| 1 | `#3c83a2` 钢青 | `#317693` |
| 2 | `#32887c` 青绿 | `#297a70` |
| 3 | `#338a57` 草绿 | `#2a7e4d` |
| 4 | `#997538` 赭石 | `#8c692f` |
| 5 | `#bb6247` 陶土 | `#ae553a` |
| 6 | `#c1577b` 干玫 | `#bf406a` |
| 7 | `#9366c7` 雾紫 | `#8a55c6` |

JS 侧的 `BADGE_PALETTE_DARK` / `BADGE_PALETTE_LIGHT` 是文档 + 自测对照副本，
改色时必须与 `main.css` 同步（`icon-system:selftest` 会逐色断言，漏改直接红灯）。

## 5. favicon 数据与缓存

- 模型字段：`Tab.favicon`、`WebPage.favicon`（都是可选字符串）。
- **只持久化 `http(s)://` 形态**：写库前统一过 `isPersistableFavicon()`；
  `data:` / `blob:` / 超长内联图标一律丢弃，避免 `config.json` 随浏览历史线性膨胀。
- 页面自报事件：`BrowserTab.vue` 的 `@page-favicon-updated` → 写 `webPageStore` / `tabStore`，
  并同步 `browserHistoryStore.updateMetadata(url, { favicon })`。
- 兜底抓取：IPC `site:fetchFavicon`（`main/siteFavicon.ts`）
  - 只访问 `${origin}/favicon.ico`（`faviconRequestUrl()` 是唯一出口）；
  - 走 `net.fetch`（defaultSession，已套用 `main/proxy.ts` 的全局代理）；
  - 磁盘缓存 `<userData>/favicon-cache/<sha1(host)>.<ext>`，内存 LRU，上限 200 条；
  - 单文件 ≤ 64KB，魔数白名单 ico / png / jpeg / svg（拒绝 200 的 HTML 错误页）；
  - 超时 2.5s；失败记该 host 24h 内不再请求；一切失败静默降级到字母底板，不弹错。

## 6. 硬红线：禁止第三方 favicon 服务

**绝不允许**请求 `google.com/s2/favicons`、`icons.duckduckgo.com`、`favicon.im`、`gstatic`、
`icon.horse`、`favicongrabber`、`favicon.io` 等任何第三方 favicon 服务 —— 内网域名外发是绝对禁止的。
只能从站点自身 origin 取。`npm run icon-system:selftest` 会扫全仓源码兜底拦这一条。

## 7. 插件图标

- `PluginManifest.icon` 与 `PluginMarketEntry.icon` 是**可选**字段（图标名 / emoji / 相对路径）。
- 向后兼容：插件 `registerGlobal({ icon })` 传了就用它的，没传才回落到 `manifest.icon`。
- 左栏插件 / 全局视图行的 icon 若是 emoji（不在 `iconDefs` 里），渲染成 20×20 圆角底板 + 居中 glyph，
  与线性图标保持同一视觉重量。

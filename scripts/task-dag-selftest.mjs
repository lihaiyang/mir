#!/usr/bin/env node
/**
 * task-dag:selftest — 「任务编排 DAG 可视化」自动化自测（含变异自证）。
 *
 * 分四层，全部在纯 Node 里跑，不启动 Electron：
 *   1. **纯函数层**（esbuild 打包真实 `src/shared/taskGraph.ts`）：
 *      线性链 / 菱形分层与并行度、父子树边、环防御、悬空依赖、卡点派生、
 *      并行度三值、反事实对照（dependsOn 清空 vs 保留）。
 *   2. **渲染层**（Vite SSR 真实编译 + 渲染 `TaskDagView.vue`）：
 *      节点 <rect> 数量、卡点文案、统计行文案、data-task-id 锚点、空态。
 *   3. **源码守卫**：RemotePanel.vue 的 dag subtab / TaskDagView 挂载 / 零三方图库依赖 /
 *      i18n 两文件 key 齐平。
 *   4. **变异自证**：把纯函数模块 + 本脚本复制到临时目录，注入已知回归（maxWidth 写死 1、
 *      删掉环防御、清空 dependsOn 边），断言对应自测必须变红（对照组必须绿）。
 *
 * 运行：node scripts/task-dag-selftest.mjs（或 npm run task-dag:selftest）
 * 退出码：全部通过 0，否则 1。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, copyFileSync, symlinkSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const workDir = mkdtempSync(join(tmpdir(), 'mir-task-dag-test-'))

let checks = 0
function assert(cond, msg) {
  if (!cond) throw new Error(msg)
  checks += 1
}

function bundle(srcRel, outName, srcRoot = root) {
  const esbuild = join(root, 'node_modules', '.bin', 'esbuild')
  const out = join(workDir, outName)
  execFileSync(
    esbuild,
    [
      join(srcRoot, srcRel),
      '--bundle',
      '--format=esm',
      '--platform=node',
      '--target=node20',
      `--outfile=${out}`,
      '--log-level=warning'
    ],
    { stdio: 'inherit' }
  )
  return out
}

/** 最小任务夹具：只填 DAG 构建关心的字段 */
function task(id, extra = {}) {
  return {
    taskId: id,
    goal: `目标 ${id}`,
    status: 'open',
    dependsOn: [],
    dependencyAlerts: [],
    createdAt: 1,
    ...extra
  }
}

/* -------------------------------------------------------------------------- */
/* 1. 纯函数层                                                                 */
/* -------------------------------------------------------------------------- */

async function testGraphLayer(g) {
  const { buildTaskGraph, dagSublineKey, truncateLabel, dagEdgePath, NODE_W, NODE_H, PAD, MAX_GRAPH_NODES } = g

  // 1) 线性链 A→B→C：layerCount=3、maxWidth=1
  {
    const graph = buildTaskGraph([
      task('A'),
      task('B', { dependsOn: ['A'] }),
      task('C', { dependsOn: ['B'] })
    ])
    assert(graph.layerCount === 3, `1 线性链应有 3 层，实际 ${graph.layerCount}`)
    assert(graph.maxWidth === 1, `1 线性链并行度应为 1，实际 ${graph.maxWidth}`)
    const layerOf = (id) => graph.nodes.find((n) => n.taskId === id).layer
    assert(layerOf('A') === 0 && layerOf('B') === 1 && layerOf('C') === 2, '1 线性链分层应为 0/1/2')
    assert(graph.edges.length === 2 && graph.edges.every((e) => e.kind === 'dep'), '1 线性链应有 2 条依赖边')
    assert(graph.cycleNodeIds.length === 0, '1 线性链不应有环节点')
    assert(graph.danglingEdges.length === 0, '1 线性链不应有悬空边')
    // 坐标：第 i 层 x = PAD + i*(NODE_W+GAP_X)
    const a = graph.nodes.find((n) => n.taskId === 'A')
    assert(a.x === PAD && a.y === PAD, `1 首节点坐标应为 (${PAD},${PAD})，实际 (${a.x},${a.y})`)
    assert(a.w === NODE_W && a.h === NODE_H, '1 节点尺寸应等于常量')
  }

  // 2) 菱形 A→B, A→C, B/C→D：layer(A)=0、layer(D)=2、maxWidth=2
  {
    const graph = buildTaskGraph([
      task('A'),
      task('B', { dependsOn: ['A'] }),
      task('C', { dependsOn: ['A'] }),
      task('D', { dependsOn: ['B', 'C'] })
    ])
    const layerOf = (id) => graph.nodes.find((n) => n.taskId === id).layer
    assert(layerOf('A') === 0, `2 菱形 layer(A) 应为 0，实际 ${layerOf('A')}`)
    assert(layerOf('D') === 2, `2 菱形 layer(D) 应为 2，实际 ${layerOf('D')}`)
    assert(layerOf('B') === 1 && layerOf('C') === 1, '2 菱形 B/C 应同处第 1 层')
    assert(graph.maxWidth === 2, `2 菱形并行度应为 2，实际 ${graph.maxWidth}`)
    assert(graph.layerCount === 3, `2 菱形应有 3 层，实际 ${graph.layerCount}`)
    assert(graph.layers[1].length === 2, '2 第 1 层应含 2 个节点')
  }

  // 3) 父子树边：kind==='parent'，与依赖边不混淆
  {
    const graph = buildTaskGraph([
      task('req', { kind: 'requirement' }),
      task('s1', { kind: 'step', parentTaskId: 'req' }),
      task('s2', { kind: 'step', parentTaskId: 'req', dependsOn: ['s1'] })
    ])
    const parentEdges = graph.edges.filter((e) => e.kind === 'parent')
    const depEdges = graph.edges.filter((e) => e.kind === 'dep')
    assert(parentEdges.length === 2, `3 应有 2 条父子边，实际 ${parentEdges.length}`)
    assert(depEdges.length === 1, `3 应有 1 条依赖边，实际 ${depEdges.length}`)
    assert(parentEdges.every((e) => e.from === 'req'), '3 父子边方向应为 parent → child')
    assert(depEdges[0].from === 's1' && depEdges[0].to === 's2', '3 依赖边方向应为 dep → task')
    // 父子边不参与「未满足」判定（只有依赖边才有 pending 语义）
    assert(parentEdges.every((e) => e.pending === false), '3 父子边 pending 应恒为 false')
    // 父子关系也参与分层：step 不能和 requirement 挤在第 0 层
    const layerOf = (id) => graph.nodes.find((n) => n.taskId === id).layer
    assert(layerOf('req') === 0 && layerOf('s1') === 1, '3 父子边应参与分层')
  }

  // 4) 环防御：A↔B 互依赖 → 不抛错、cycleNodeIds 含 A、B
  {
    let graph
    try {
      graph = buildTaskGraph([
        task('A', { dependsOn: ['B'] }),
        task('B', { dependsOn: ['A'] })
      ])
    } catch (err) {
      throw new Error(`4 环数据不应抛错，实际抛出：${err && err.message}`)
    }
    assert(graph.nodes.length === 2, '4 环节点仍应全部产出')
    assert(graph.cycleNodeIds.includes('A') && graph.cycleNodeIds.includes('B'), `4 cycleNodeIds 应含 A、B，实际 ${JSON.stringify(graph.cycleNodeIds)}`)
    assert(graph.nodes.every((n) => n.isCycle), '4 环节点应打 isCycle 标记')
    assert(graph.layerCount === 1, `4 环节点应统一落到最后一层（1 层），实际 ${graph.layerCount}`)
  }

  // 4b) 自依赖（脏数据）同样不炸
  {
    const graph = buildTaskGraph([task('S', { dependsOn: ['S'] })])
    assert(graph.cycleNodeIds.includes('S'), '4b 自依赖应被记为环节点')
    assert(graph.edges.length === 0, '4b 自依赖不应渲染成零长边')
  }

  // 5) 悬空依赖：dependsOn=['task_ghost'] → danglingEdges.length===1
  {
    const graph = buildTaskGraph([task('X', { dependsOn: ['task_ghost'] })])
    assert(graph.danglingEdges.length === 1, `5 应有 1 条悬空边，实际 ${graph.danglingEdges.length}`)
    assert(graph.danglingEdges[0].from === 'task_ghost' && graph.danglingEdges[0].to === 'X', '5 悬空边端点应保留')
    assert(graph.nodes.length === 1, '5 悬空依赖不应新增节点')
    assert(graph.edges.length === 0, '5 悬空边不应进入可渲染边集')
  }

  // 6) 卡点派生：blocked + attention.kind='approval' → attentionKind='approval'
  {
    const blocked = task('K', {
      status: 'blocked',
      waitingOn: 'approval',
      attention: { kind: 'approval', question: '是否允许执行 rm -rf' }
    })
    const graph = buildTaskGraph([blocked])
    const node = graph.nodes[0]
    assert(node.attentionKind === 'approval', `6 attentionKind 应为 approval，实际 ${node.attentionKind}`)
    assert(node.sublineKey === 'remote.taskAttentionKinds.approval', `6 副行 key 应为 attentionKinds.approval，实际 ${node.sublineKey}`)
    assert(node.sublineText === '是否允许执行 rm -rf', `6 副行文案应为卡点问题，实际 ${node.sublineText}`)
    assert(node.tone === 'attention', `6 blocked 色调应为 attention，实际 ${node.tone}`)

    // waitingOn='dependency' → 对应 i18n key
    const dep = task('W', { status: 'open', waitingOn: 'dependency', queueState: 'waiting_dependency' })
    assert(
      dagSublineKey(dep) === 'remote.taskWaitingOn.dependency',
      `6 waitingOn=dependency 应映射到 remote.taskWaitingOn.dependency，实际 ${dagSublineKey(dep)}`
    )
    // 依赖告警优先于普通 waitingOn
    const alert = task('E', {
      status: 'open',
      waitingOn: 'dependency',
      dependencyAlerts: [{ ticketId: 'up', status: 'failed', code: 'dependency_failed', at: 1 }]
    })
    assert(dagSublineKey(alert) === 'remote.taskDagDependencyAlert', `6 依赖告警 key 应为 taskDagDependencyAlert，实际 ${dagSublineKey(alert)}`)
    // failed 带 code → 带参 key
    const failed = task('F', { status: 'failed', failure: { code: 'process_exit', message: 'x', at: 1 } })
    assert(dagSublineKey(failed) === 'remote.taskDagFailedCode', `6 failed+code 应映射 taskDagFailedCode，实际 ${dagSublineKey(failed)}`)
    assert(
      buildTaskGraph([failed]).nodes[0].sublineParams?.code === 'process_exit',
      '6 failed 节点应带 code 参数'
    )
    // waitingOnDependency 由 dependsOn 上游状态推导
    const g6 = buildTaskGraph([
      task('up', { status: 'working' }),
      task('down', { status: 'open', dependsOn: ['up'] })
    ])
    assert(
      g6.nodes.find((n) => n.taskId === 'down').waitingOnDependency === true,
      '6 上游未 done 时 waitingOnDependency 应为 true'
    )
    assert(
      g6.nodes.find((n) => n.taskId === 'up').waitingOnDependency === false,
      '6 无依赖时 waitingOnDependency 应为 false'
    )
  }

  // 7) 并行度三值：3 working + 2 ready → running=3 / ready=2
  {
    const graph = buildTaskGraph([
      task('w1', { status: 'working' }),
      task('w2', { status: 'working' }),
      task('w3', { status: 'working' }),
      task('r1', { status: 'open', queueState: 'ready' }),
      task('r2', { status: 'open', queueState: 'ready' }),
      task('d1', { status: 'done' }),
      task('b1', { status: 'blocked', attention: { kind: 'question', question: '?' } })
    ])
    assert(graph.stats.working === 3, `7 working 应为 3，实际 ${graph.stats.working}`)
    assert(graph.stats.ready === 2, `7 ready 应为 2，实际 ${graph.stats.ready}`)
    assert(graph.stats.total === 7, `7 total 应为 7，实际 ${graph.stats.total}`)
    assert(graph.stats.blocked === 1, `7 blocked 应为 1，实际 ${graph.stats.blocked}`)
    assert(graph.stats.attention === 1, `7 attention 应为 1，实际 ${graph.stats.attention}`)
    // 静态并行度（同层最大宽度）与 working 数无关
    assert(graph.maxWidth === 7, `7 全部无依赖应同处第 0 层（maxWidth=7），实际 ${graph.maxWidth}`)
  }

  // 7b) 重复 taskId：stats 必须与 nodes 同口径（都按 taskId 去重），不能「total=2 但 working=2」
  {
    const dup = [
      task('dup', { status: 'working' }),
      task('dup', { status: 'working' }),
      task('other', { status: 'blocked', attention: { kind: 'question', question: '?' } })
    ]
    const graph = buildTaskGraph(dup)
    assert(graph.nodes.length === 2, `7b 重复 taskId 应只产出 2 个节点，实际 ${graph.nodes.length}`)
    assert(graph.stats.total === 2, `7b stats.total 应为 2，实际 ${graph.stats.total}`)
    assert(
      graph.stats.working === 1,
      `7b stats 必须按去重后的节点统计：working 应为 1，实际 ${graph.stats.working}（若为 2 说明统计用了未去重的入参）`
    )
    assert(graph.stats.blocked === 1, `7b blocked 应为 1，实际 ${graph.stats.blocked}`)
    assert(graph.stats.attention === 1, `7b attention 应为 1，实际 ${graph.stats.attention}`)
    assert(
      graph.stats.working + graph.stats.ready + graph.stats.blocked <= graph.stats.total,
      '7b working/ready/blocked 之和不得超过去重后的 total（口径自洽）'
    )
    // 重复 taskId 的依赖边也应去重（端点唯一）
    const dupWithDep = buildTaskGraph([
      task('a'),
      task('b', { dependsOn: ['a'] }),
      task('b', { dependsOn: ['a'] })
    ])
    assert(dupWithDep.nodes.length === 2, `7b 重复 taskId 带依赖时应产出 2 个节点，实际 ${dupWithDep.nodes.length}`)
    assert(dupWithDep.edges.length === 1, `7b 重复 taskId 的依赖边应去重为 1 条，实际 ${dupWithDep.edges.length}`)
  }

  // 8) 反事实对照：同一数据 dependsOn 清空 vs 保留 → edges 数从 0 变 N
  {
    const withDeps = [
      task('A'),
      task('B', { dependsOn: ['A'] }),
      task('C', { dependsOn: ['A', 'B'] })
    ]
    const stripped = withDeps.map((t) => ({ ...t, dependsOn: [] }))
    const gWith = buildTaskGraph(withDeps)
    const gWithout = buildTaskGraph(stripped)
    assert(gWithout.edges.length === 0, `8 清空 dependsOn 后边数应为 0，实际 ${gWithout.edges.length}`)
    assert(gWith.edges.length === 3, `8 保留 dependsOn 后边数应为 3，实际 ${gWith.edges.length}`)
    assert(gWithout.maxWidth === 3 && gWith.maxWidth === 1, `8 分层应随依赖变化：${gWithout.maxWidth} → ${gWith.maxWidth}`)
  }

  // 9) 规模护栏：>MAX_GRAPH_NODES 触发 truncated
  {
    const many = Array.from({ length: MAX_GRAPH_NODES + 5 }, (_, i) => task(`t${i}`))
    const graph = buildTaskGraph(many)
    assert(graph.truncated === true, '9 超限应置 truncated')
    assert(graph.nodes.length === MAX_GRAPH_NODES, `9 应裁剪到 ${MAX_GRAPH_NODES}，实际 ${graph.nodes.length}`)
    assert(graph.omittedCount === 5, `9 omittedCount 应为 5，实际 ${graph.omittedCount}`)
    const small = buildTaskGraph([task('only')])
    assert(small.truncated === false && small.omittedCount === 0, '9 未超限不应置 truncated')
  }

  // 10) 空输入 / 工具函数
  {
    const empty = buildTaskGraph([])
    assert(empty.nodes.length === 0 && empty.layerCount === 0 && empty.maxWidth === 0, '10 空图应为全零')
    assert(empty.width === 0 && empty.height === 0, '10 空图尺寸应为 0')
    assert(truncateLabel('一二三四五六七八九十十一十二十三', 13).length === 13, '10 truncateLabel 应截到 max 长度（含省略号）')
    assert(truncateLabel('短标题', 13) === '短标题', '10 truncateLabel 不应改动短文本')
    // 边路径：同行直连用直线，跨行用三次贝塞尔
    const g10 = buildTaskGraph([task('A'), task('B'), task('C', { dependsOn: ['B'] })])
    const nodeA = g10.nodes.find((n) => n.taskId === 'A')
    const nodeB = g10.nodes.find((n) => n.taskId === 'B')
    const nodeC = g10.nodes.find((n) => n.taskId === 'C')
    const straight = dagEdgePath(nodeA, nodeC)
    assert(straight.startsWith('M ') && !straight.includes(' C '), `10 同行边应为直线，实际 ${straight}`)
    const curved = dagEdgePath(nodeB, nodeC)
    assert(curved.startsWith('M ') && curved.includes(' C '), `10 跨行边应为三次贝塞尔，实际 ${curved}`)
  }
}

/* -------------------------------------------------------------------------- */
/* 2. 渲染层（Vite SSR）                                                        */
/* -------------------------------------------------------------------------- */

async function testRenderLayer() {
  const { createServer } = await import('vite')
  const vue = (await import('@vitejs/plugin-vue')).default
  const { createSSRApp } = await import('vue')
  const { renderToString } = await import('@vue/server-renderer')
  const { createI18n } = await import('vue-i18n')

  const zh = JSON.parse(readFileSync(join(root, 'src/renderer/src/i18n/locales/zh-CN.json'), 'utf8'))
  const en = JSON.parse(readFileSync(join(root, 'src/renderer/src/i18n/locales/en.json'), 'utf8'))

  const server = await createServer({
    root,
    configFile: false,
    appType: 'custom',
    logLevel: 'error',
    plugins: [vue()],
    resolve: {
      alias: {
        '@': join(root, 'src/renderer/src'),
        '@shared': join(root, 'src/shared')
      }
    },
    // 关掉依赖预扫描：SSR 只加载单个组件，无需 optimizeDeps（否则会刷一屏 dep-scan 噪声）
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, watch: null, hmr: false }
  })

  try {
    const TaskDagView = (await server.ssrLoadModule('/src/renderer/src/components/center/TaskDagView.vue')).default

    const render = async (tasks) => {
      const app = createSSRApp(TaskDagView, { tasks })
      app.use(createI18n({ legacy: false, locale: 'zh-CN', fallbackLocale: 'zh-CN', messages: { 'zh-CN': zh, en } }))
      return await renderToString(app)
    }

    // 9) 3 节点（含 1 blocked+attention）
    const html = await render([
      task('task_a', { goal: '调研登录链路' }),
      task('task_b', { goal: '实现登录修复', status: 'working', dependsOn: ['task_a'] }),
      task('task_c', {
        goal: '验收登录修复',
        status: 'blocked',
        waitingOn: 'approval',
        attention: { kind: 'approval', question: '是否允许改动鉴权模块' },
        dependsOn: ['task_b']
      })
    ])
    // 每个节点 2 个 <rect>（外框 + 左侧竖条），3 节点 = 6
    const rectCount = (html.match(/<rect/g) || []).length
    assert(rectCount === 6, `9 3 个节点应渲染 6 个 <rect>（外框+竖条），实际 ${rectCount}`)
    assert((html.match(/data-task-id=/g) || []).length === 3, '9 应有 3 个 data-task-id 锚点')
    assert(html.includes('data-task-id="task_c"'), '9 应含 task_c 节点锚点')
    assert(html.includes('是否允许改动鉴权模块'), '9 应渲染卡点问题文案')
    // aria-label 必须是已翻译文案：不得出现裸 i18n key（读屏会原样念出 remote.xxx）
    assert(
      !/aria-label="[^"]*remote\./.test(html),
      '9 aria-label 不得包含裸 i18n key（应走 sublineOf 的已翻译文案）'
    )
    // 具体已翻译文案：open 无依赖 → taskWaitingOn.none「无」；working → 「Worker 执行中」；
    // blocked+attention → 卡点问题原文
    assert(
      html.includes('aria-label="调研登录链路（无）"'),
      '9 首个节点 aria-label 应为「标题（已翻译副行文案=无）」，而非裸 key'
    )
    assert(
      html.includes('aria-label="实现登录修复（Worker 执行中）"'),
      '9 working 节点 aria-label 应带翻译后的 waitingOn 文案'
    )
    assert(
      html.includes('aria-label="验收登录修复（是否允许改动鉴权模块）"'),
      '9 blocked 节点 aria-label 应带卡点问题文案'
    )
    assert(html.includes('--text-warning'), '9 blocked 节点应写入 warning 语义色变量')
    assert(html.includes('--status-bar'), '9 节点应写入状态竖条变量')
    // 统计行：节点 3 · 层 3 · 并行度 1 · 运行中 1 · 可派发 0 · 卡点 1
    assert(html.includes('节点 3'), `9 统计行应含「节点 3」`)
    assert(html.includes('层 3'), '9 统计行应含「层 3」')
    assert(html.includes('并行度 1'), '9 统计行应含「并行度 1」')
    assert(html.includes('运行中 1'), '9 统计行应含「运行中 1」')
    assert(html.includes('卡点 1'), '9 统计行应含「卡点 1」')
    assert(html.includes('dag-node'), '9 应含节点 class')
    assert(html.includes('dag-edge'), '9 应含边元素')
    // 交互可达性：节点必须可聚焦（键盘可达）
    assert(html.includes('tabindex="0"'), '9 节点应带 tabindex=0（键盘可达）')
    assert(html.includes('role="button"'), '9 节点应带 role=button')

    // 10) 空态
    const emptyHtml = await render([])
    assert(emptyHtml.includes('暂无任务'), '10 空任务应渲染空态文案')
    assert(!emptyHtml.includes('dag-svg'), '10 空任务不应渲染 SVG 画布')
    assert(!emptyHtml.includes('data-task-id='), '10 空任务不应有节点锚点')

    // 11) 环 / 悬空提示行
    const warnHtml = await render([
      task('c1', { dependsOn: ['c2'] }),
      task('c2', { dependsOn: ['c1'] }),
      task('c3', { dependsOn: ['task_ghost'] })
    ])
    assert(warnHtml.includes('循环依赖'), '11 环数据应渲染循环依赖提示')
    assert(warnHtml.includes('未加载的任务'), '11 悬空依赖应渲染提示')
  } finally {
    await server.close()
  }
}

/* -------------------------------------------------------------------------- */
/* 3. 源码守卫                                                                 */
/* -------------------------------------------------------------------------- */

function testSourceGuards() {
  const panelSrc = readFileSync(join(root, 'src/renderer/src/components/center/RemotePanel.vue'), 'utf8')
  const dagSrc = readFileSync(join(root, 'src/renderer/src/components/center/TaskDagView.vue'), 'utf8')
  const graphSrc = readFileSync(join(root, 'src/shared/taskGraph.ts'), 'utf8')
  const storeSrc = readFileSync(join(root, 'src/renderer/src/stores/remote.ts'), 'utf8')
  const zh = JSON.parse(readFileSync(join(root, 'src/renderer/src/i18n/locales/zh-CN.json'), 'utf8'))
  const en = JSON.parse(readFileSync(join(root, 'src/renderer/src/i18n/locales/en.json'), 'utf8'))

  // 10a) RemotePanel 存在 dag subtab
  assert(/sectionTab === 'dag'/.test(panelSrc), '10a RemotePanel 应含 dag subtab 判定')
  assert(/setSectionTab\('dag'\)/.test(panelSrc), '10a RemotePanel 应有 setSectionTab(\'dag\') 入口')
  assert(/taskDagTabLabel/.test(panelSrc), '10a dag subtab 应使用 taskDagTabLabel 文案')
  // 10b) TaskDagView 被挂载且 select-task 接到 openTaskDetail
  assert(/<TaskDagView/.test(panelSrc), '10b RemotePanel 应挂载 TaskDagView')
  assert(/import TaskDagView from '\.\/TaskDagView\.vue'/.test(panelSrc), '10b 应 import TaskDagView')
  assert(
    /<TaskDagView[\s\S]{0,220}@select-task="openTaskDetail"/.test(panelSrc),
    '10b TaskDagView 的 @select-task 必须绑到 openTaskDetail（点击节点跳详情）'
  )
  assert(/taskDagOpen/.test(panelSrc), '10b RemotePanel 应以 remoteStore.taskDagOpen 作为分支条件')
  // 10b2) 侧栏计数与图节点必须同源（都用 dagTasks），否则「Tab 显示 3、图里画 10」
  assert(
    /<TaskDagView[\s\S]{0,220}:tasks="dagTasks"/.test(panelSrc),
    '10b2 TaskDagView 的 :tasks 必须绑定 dagTasks（与侧栏 subtab 计数同源）'
  )
  assert(
    !/<TaskDagView[\s\S]{0,220}:tasks="remoteStore\.allMergedTasks"/.test(panelSrc),
    '10b2 TaskDagView 不得直接绑 allMergedTasks（会与 dagTasks 计数口径不一致）'
  )
  assert(
    /subtab-count">\{\{ dagTasks\.length \}\}/.test(panelSrc),
    '10b2 dag subtab 计数应使用 dagTasks.length'
  )
  // 10b3) 组件 aria-label 不得拼接裸 i18n key（读屏会念出 remote.xxx）
  assert(
    !/aria-label="`\$\{node\.(sublineKey|queueState)/.test(dagSrc),
    '10b3 aria-label 不得拼裸 i18n key'
  )
  assert(
    /:aria-label="ariaLabelOf\(node\)"/.test(dagSrc),
    '10b3 节点 aria-label 应走 ariaLabelOf(node)（已翻译文案）'
  )
  assert(
    /function ariaLabelOf\(node: TaskGraphNode\): string \{\s*return `\$\{node\.goal\}（\$\{sublineOf\(node\)\}）`/.test(dagSrc),
    '10b3 ariaLabelOf 应复用 sublineOf(node) 的已翻译文案'
  )
  // 10c) sectionTab 类型与白名单同步扩展
  assert(
    /type AssistantSidebarSectionTab = 'branches' \| 'tasks' \| 'dag' \| 'schedules'/.test(panelSrc),
    '10c sectionTab 具名类型应含 dag'
  )
  assert(/storedSectionTab === 'dag'/.test(panelSrc), '10c localStorage 白名单应含 dag')
  // 10d) 不吃搜索的分区判定抽成显式函数（避免新增 Tab 漏改）
  assert(/function isGraphSectionTab/.test(panelSrc), '10d 应抽出 isGraphSectionTab 判定')
  assert(/!isGraphSectionTab\(sectionTab\)/.test(panelSrc), '10d 模板应以 isGraphSectionTab 判定搜索按钮')
  // 10e) store 暴露 taskDagOpen / setTaskDagOpen
  assert(/const taskDagOpen = ref\(false\)/.test(storeSrc), '10e store 应有 taskDagOpen ref')
  assert(/function setTaskDagOpen/.test(storeSrc), '10e store 应有 setTaskDagOpen')
  assert(/^    taskDagOpen,$/m.test(storeSrc), '10e store return 对象应导出 taskDagOpen')
  assert(/^    setTaskDagOpen,$/m.test(storeSrc), '10e store return 对象应导出 setTaskDagOpen')
  // 10f) 零三方图库依赖
  assert(
    !/from '(d3|@dagrejs\/dagre|dagre|elkjs|cytoscape|vis-network)/.test(dagSrc),
    '10f TaskDagView 不得引入三方图库'
  )
  assert(
    !/from '(d3|@dagrejs\/dagre|dagre|elkjs|cytoscape|vis-network)/.test(graphSrc),
    '10f taskGraph 不得引入三方图库'
  )
  // 10g) taskGraph 不得依赖 electron（纯函数，主/渲染通用）
  assert(!/from 'electron'/.test(graphSrc), '10g taskGraph 不得 import electron')
  // 10h) 组件不得使用胶囊/圆角徽章堆叠（用户 UI 偏好）
  assert(
    !/border-radius:\s*(999px|50%|var\(--radius-full\))/.test(dagSrc),
    '10h TaskDagView 不应出现胶囊/圆形徽章样式'
  )
  assert(!/box-shadow/.test(dagSrc), '10h TaskDagView 不应有 box-shadow')
  // 10i) i18n 两文件 key 齐平（与 scripts/i18n-check.mjs 同口径）
  const flat = (obj, prefix = '', out = new Set()) => {
    for (const [k, v] of Object.entries(obj)) {
      const key = prefix ? `${prefix}.${k}` : k
      if (v && typeof v === 'object' && !Array.isArray(v)) flat(v, key, out)
      else out.add(key)
    }
    return out
  }
  const zhKeys = flat(zh)
  const enKeys = flat(en)
  const missingInEn = [...zhKeys].filter((k) => !enKeys.has(k))
  const missingInZh = [...enKeys].filter((k) => !zhKeys.has(k))
  assert(missingInEn.length === 0, `10i en.json 缺少 key：${missingInEn.slice(0, 5).join(', ')}`)
  assert(missingInZh.length === 0, `10i zh-CN.json 缺少 key：${missingInZh.slice(0, 5).join(', ')}`)
  // 10j) 组件/纯函数用到的每个 taskDag*/taskWaitingOn.*/taskAttentionKinds.* key 必须真实存在
  const usedKeys = [
    'remote.taskDagTabLabel',
    'remote.taskDagTitle',
    'remote.taskDagBack',
    'remote.taskDagBackTitle',
    'remote.taskDagEmpty',
    'remote.taskDagStats',
    'remote.taskDagLegendDep',
    'remote.taskDagLegendParent',
    'remote.taskDagCycleNote',
    'remote.taskDagDanglingNote',
    'remote.taskDagTruncated',
    'remote.taskDagDepCount',
    'remote.taskDagReady',
    'remote.taskDagPaused',
    'remote.taskDagDone',
    'remote.taskDagCancelled',
    'remote.taskDagFailed',
    'remote.taskDagFailedCode',
    'remote.taskDagDependencyAlert',
    'remote.taskWaitingOn.assistant',
    'remote.taskWaitingOn.worker',
    'remote.taskWaitingOn.user',
    'remote.taskWaitingOn.approval',
    'remote.taskWaitingOn.environment',
    'remote.taskWaitingOn.dependency',
    'remote.taskWaitingOn.none',
    'remote.taskAttentionKinds.question',
    'remote.taskAttentionKinds.approval',
    'remote.taskAttentionKinds.decision'
  ]
  for (const key of usedKeys) {
    assert(zhKeys.has(key), `10j zh-CN.json 缺少被引用的 key：${key}`)
    assert(enKeys.has(key), `10j en.json 缺少被引用的 key：${key}`)
  }
  // 10k) 未改主进程（本次实现不得触碰 taskStore / taskCoordinator / bridge）
  assert(
    !/taskDag/.test(readFileSync(join(root, 'src/main/assistant/taskStore.ts'), 'utf8')),
    '10k taskStore.ts 不应被本次改动污染'
  )
}

/* -------------------------------------------------------------------------- */
/* 4. 变异自证                                                                 */
/* -------------------------------------------------------------------------- */

const MUTATIONS = [
  {
    name: 'M1 并行度退化：maxWidth 计算写死为 1',
    file: 'src/shared/taskGraph.ts',
    patch: (src) => src.replace('maxWidth = Math.max(maxWidth, bucket.length)', 'maxWidth = 1'),
    expect: '菱形并行度应为 2'
  },
  {
    name: 'M2 环防御删除：未分层节点直接丢弃（不标 cycleNodeIds）',
    file: 'src/shared/taskGraph.ts',
    patch: (src) =>
      src.replace(
        '  const cycleLayer = resolvedMaxLayer + 1\n  for (const id of cycleNodeIds) {\n    if (!layerOf.has(id)) layerOf.set(id, cycleLayer)\n  }',
        '  const cycleLayer = resolvedMaxLayer + 1\n  void cycleLayer'
      ),
    expect: '4 环节点仍应全部产出'
  },
  {
    name: 'M3 依赖边清空：dependsOn 边不再建立',
    file: 'src/shared/taskGraph.ts',
    patch: (src) => src.replace("      addEdge(dep, id, 'dep')", "      void dep"),
    expect: '1 线性链应有 3 层'
  },
  {
    name: 'M4 统计口径回退：stats 重新用未去重的 input 计数',
    file: 'src/shared/taskGraph.ts',
    patch: (src) =>
      src.replace('  const uniqueTasks = [...byId.values()]', '  const uniqueTasks = input'),
    expect: '7b stats 必须按去重后的节点统计'
  }
]

function prepareMutationRoot(dest) {
  mkdirSync(join(dest, 'scripts'), { recursive: true })
  mkdirSync(join(dest, 'src', 'shared'), { recursive: true })
  copyFileSync(join(root, 'scripts', 'task-dag-selftest.mjs'), join(dest, 'scripts', 'task-dag-selftest.mjs'))
  copyFileSync(join(root, 'src', 'shared', 'taskGraph.ts'), join(dest, 'src', 'shared', 'taskGraph.ts'))
  copyFileSync(join(root, 'src', 'shared', 'statusColors.ts'), join(dest, 'src', 'shared', 'statusColors.ts'))
  copyFileSync(join(root, 'src', 'shared', 'assistantTasks.ts'), join(dest, 'src', 'shared', 'assistantTasks.ts'))
  copyFileSync(join(root, 'src', 'shared', 'acp.ts'), join(dest, 'src', 'shared', 'acp.ts'))
  const nm = join(dest, 'node_modules')
  if (!existsSync(nm)) symlinkSync(join(root, 'node_modules'), nm, 'dir')
}

/** 只跑「纯函数层」的自测（变异自证不需要 SSR / 源码守卫） */
function runGraphOnly(dest) {
  const res = spawnSync(process.execPath, [join(dest, 'scripts', 'task-dag-selftest.mjs')], {
    env: { ...process.env, MIR_TASK_DAG_GRAPH_ONLY: '1' },
    encoding: 'utf8',
    timeout: 120000
  })
  return { status: res.status, out: `${res.stdout || ''}${res.stderr || ''}` }
}

function runMutationSuite() {
  const mutationRoot = mkdtempSync(join(tmpdir(), 'mir-task-dag-mutation-'))
  let bad = 0
  try {
    // 0) 对照组：未变异必须绿
    prepareMutationRoot(mutationRoot)
    const control = runGraphOnly(mutationRoot)
    if (control.status === 0) {
      console.log('  control（未变异）: PASS (exit 0)')
    } else {
      console.error(`  control（未变异）: 意外失败 (exit ${control.status})\n${control.out}`)
      return 1
    }

    for (const m of MUTATIONS) {
      prepareMutationRoot(mutationRoot)
      const target = join(mutationRoot, m.file)
      const original = readFileSync(target, 'utf8')
      const mutated = m.patch(original)
      if (mutated === original) {
        console.error(`  MUTATION-APPLY-FAIL ${m.name}：变异未生效（源码已变化？）`)
        bad++
        continue
      }
      writeFileSync(target, mutated)
      const res = runGraphOnly(mutationRoot)
      const detected = res.status !== 0 && res.out.includes(m.expect)
      if (detected) {
        console.log(`  killed   ${m.name} -> exit ${res.status}，命中断言「${m.expect}」`)
      } else {
        console.error(`  SURVIVED ${m.name} -> exit ${res.status}，未命中断言「${m.expect}」`)
        console.error(res.out.split('\n').slice(-12).join('\n'))
        bad++
      }
    }
  } finally {
    rmSync(mutationRoot, { recursive: true, force: true })
  }
  return bad
}

/* -------------------------------------------------------------------------- */
/* 入口                                                                        */
/* -------------------------------------------------------------------------- */

async function main() {
  const graphOnly = process.env.MIR_TASK_DAG_GRAPH_ONLY === '1'
  console.log('task-dag:selftest')

  console.log('\n[1/4] 纯函数层 — src/shared/taskGraph.ts')
  const graphMod = await import(pathToFileURL(bundle('src/shared/taskGraph.ts', 'taskGraph.mjs')).href)
  await testGraphLayer(graphMod)
  console.log(`  ✓ 纯函数层断言通过（累计 ${checks} 条）`)

  if (!graphOnly) {
    console.log('\n[2/4] 渲染层 — TaskDagView.vue SSR')
    await testRenderLayer()
    console.log(`  ✓ 渲染层断言通过（累计 ${checks} 条）`)

    console.log('\n[3/4] 源码守卫 — RemotePanel.vue / store / i18n / 零依赖')
    testSourceGuards()
    console.log(`  ✓ 源码守卫断言通过（累计 ${checks} 条）`)

    console.log('\n[4/4] 变异自证 — 4 组已知回归必须让闸变红')
    const bad = runMutationSuite()
    if (bad > 0) {
      console.error(`\n变异自证失败：${bad} 组未杀掉`)
      process.exit(1)
    }
    console.log(`  ✓ 变异自证通过（${MUTATIONS.length}/${MUTATIONS.length} killed）`)
  }

  console.log(`\n✓ task-dag-selftest passed ${checks} assertions!`)
}

main()
  .catch((err) => {
    console.error('FAIL:', err && err.stack ? err.stack : err)
    process.exitCode = 1
  })
  .finally(() => {
    rmSync(workDir, { recursive: true, force: true })
  })

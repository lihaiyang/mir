#!/usr/bin/env node
/**
 * usage-dashboard:selftest — 成本与用量看板回归自测（防回归闸）。
 *
 * 覆盖 11 组断言（全部纯 Node + 临时 userData，不启动 Electron、不碰真实数据）：
 *
 *   U1 采集：`handleUsageEvent` 模拟 prompt-start / session-update / prompt-end 三条路径 ——
 *      成功带 usage、异常带 error（也要有 durationMs）、**无 usage 的 Agent**（只有轮次与耗时）；
 *      tool_call / tool_call_update 累计 toolCount 与 toolDurationMs；
 *      usage_update 的 `_meta.turn*` 兜底（只报 usage_update 的 Agent）。
 *   U2 taskId 归并：事件自带 `taskId` 与「只带 executorSessionId 由任务账本反查」两种情形
 *      必须归到**同一任务行**（fold 后 byTask 只有一行、turns 累加正确）。
 *   U3 去抖 + 原子写：连续 N 次记录在去抖窗口内不落盘；窗口后落盘一次且内容完整；
 *      `flushUsageLedger()` 立即刷盘且幂等；**不留 .tmp 残留**（tmp + rename 原子替换）。
 *   U4 保留策略：按天过期裁掉**最旧**的、按条数上限裁掉**最旧**的（绝不是静默丢最新）；
 *      `pruneUsageRecords` 直接断言边界。
 *   U5 聚合正确性：四维度（会话 / 任务 / Agent / 模型）+ 按天趋势 ——
 *      **守恒断言**：byDay 求和 ≡ totals、bySession/byAgent/byModel 求和 ≡ totals、
 *      byTask 只含带 taskId 的记录（≤ totals）；Top N 按 token 降序；按天零填充。
 *   U6 兼容性：`getTokenStatsSummary()` 返回结构未变（老字段仍在），
 *      `acp:get-token-stats` / `acp:clear-token-stats` IPC 仍在。
 *   U7 隐私：归一化是**白名单重建** —— 传入 text / prompt / apiKey / rawInput 一律被丢弃；
 *      落盘 JSON 里不含这些键（源码级 + 数据级双断言）。
 *   U8 源码守卫：shutdown 刷盘已挂、IPC 已注册、preload / env.d.ts 已同步、
 *      resources.ts 已登记（含硬禁清理名单）、i18n 两文件 key 齐平、UI 无图表库依赖。
 *   U9 变异自证（`--mutation` 模式，本脚本自带）：在 /tmp 副本上改坏 6 处
 *      （按天分桶 / taskId 归并 / 保留策略 / legacy 回填标记 / store 补查环 /
 *      focus 过期指纹校验），对应的 U 断言**必须变红**。
 *   U10 legacy 回填幂等 + 清空不回流：首次回填 1 条 → flush → 重启 → 回填 0 条（标记已落盘）；
 *      清空（不动旧 acp-token-stats.json）→ 重启 → 回填仍 0 条（账本里 legacyBackfilledAt 生效）。
 *   U11 store 并发（渲染器 stores/usage.ts 的 refresh 意图合并）：在飞期间改聚焦行 / 切时间窗 /
 *      取消聚焦 → 最终 focus / days / summary / focusSummary 与**最后一次意图**一致，
 *      且过期结果不写脏（旧实现 `if (inflight) return inflight` 会把第二次调用整个吞掉）。
 *      **健壮性**：放行循环有迭代上界（`MAX_DRAIN_ITERS=20`）+ 查询次数上界（`MAX_CALLS=8`），
 *      补查不收敛时给可读 FAIL 而不是挂死；时序推进用宏任务 `tick()`（setTimeout 0），
 *      不依赖打包器内部的 await 层数；U11-3 还钉住 `currentFocusKey` 过期校验分支
 *      （放行过期 focus 结果后 focusSummary 必须仍为 null）。
 *
 * 运行：
 *   node scripts/usage-dashboard-selftest.mjs            # 主闸（含变异自证，约 10s）
 *   MIR_USAGE_SELFTEST_NO_MUTATION=1 node scripts/usage-dashboard-selftest.mjs   # 只跑主闸
 *   node scripts/usage-dashboard-selftest.mjs --mutation  # 只跑变异自证
 */
import { execFileSync, spawnSync } from 'node:child_process'
import Module, { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// 渲染器 store 的 bundle 里 vue / pinia 是 external，需要能从仓库 node_modules 解析
process.env.NODE_PATH = join(repoRoot, 'node_modules')
Module._initPaths?.()
const esbuild = join(repoRoot, 'node_modules', '.bin', 'esbuild')
const ARGS = new Set(process.argv.slice(2))
const MUTATION_ONLY = ARGS.has('--mutation')
const NO_MUTATION = process.env.MIR_USAGE_SELFTEST_NO_MUTATION === '1' || MUTATION_ONLY

/* ========================================================================== */
/* 变异自证（在 /tmp 副本上改坏源码 → 主闸必须变红）                             */
/* ========================================================================== */

/** 每个变异：改一处源码 = 重放一个真实回归；主闸必须变红且命中期望断言 */
const MUTATIONS = [
  {
    name: 'M1 按天分桶坏掉：fold 不再把记录累加进日桶',
    file: 'src/shared/usage.ts',
    patch: (src) => src.replace('    if (bucket) accumulate(bucket, rec)', '    void bucket'),
    expect: 'U5-'
  },
  {
    name: 'M2 taskId 归并坏掉：去掉 executorSessionId 反查兜底',
    file: 'src/main/acp/usageLedger.ts',
    patch: (src) =>
      src.replace(
        'const taskId = event.taskId || scratch.taskId || taskResolver?.(sessionId)?.taskId',
        'const taskId = event.taskId || scratch.taskId'
      ),
    expect: 'U2-'
  },
  {
    name: 'M3 保留策略坏掉：裁掉最新而不是最旧',
    file: 'src/shared/usage.ts',
    patch: (src) => src.replace('kept = [...kept].sort((a, b) => a.at - b.at).slice(-maxRecords)', 'kept = [...kept].sort((a, b) => a.at - b.at).slice(0, maxRecords)'),
    expect: 'U4-'
  },
  {
    name: 'M4 legacy 回填标记失效：清空后重启又把历史灌回来（清空回流）',
    file: 'src/main/acp/usageLedger.ts',
    patch: (src) => src.replace('  if (legacyBackfilledAt !== null) return 0', '  // marker check removed'),
    expect: 'U10-'
  },
  {
    // 真实回归：refresh() 的 do/while 补查环被拆掉 → 在飞期间的最后一次意图永远不被查
    // （聚焦查询在飞时改点另一行 → focusSummary 停在 null；在飞时切时间窗 → days 不跟随）
    name: 'M5 store 补查环失效：refresh 不再 do/while 重跑（在飞期间的意图不跟随）',
    file: 'src/renderer/src/stores/usage.ts',
    patch: (src) => src.replace('        } while (pending)', '        } while (false)'),
    expect: 'U11-'
  },
  {
    // 真实回归：focus 结果的过期指纹校验被去掉 → 取消聚焦后过期的 focusSummary 仍被写回（写脏）
    name: 'M6 focus 过期指纹校验失效：if (currentFocusKey() === focusKey) 变成 if (true)（过期结果写脏）',
    file: 'src/renderer/src/stores/usage.ts',
    patch: (src) => src.replace('if (currentFocusKey() === focusKey) {', 'if (true) {'),
    expect: 'U11-3'
  }
]

function runMutationSuite() {
  console.log('[U9] 变异自证（/tmp 副本 + 注入已知回归）')
  let bad = 0
  const copySrc = () => {
    const root = mkdtempSync(join(tmpdir(), 'mir-usage-mutation-'))
    execFileSync('cp', ['-R', join(repoRoot, 'src'), join(root, 'src')], { stdio: 'pipe' })
    // docs 参与 U8-8 源码守卫（章节存在性），必须一起复制
    execFileSync('cp', ['-R', join(repoRoot, 'docs'), join(root, 'docs')], { stdio: 'pipe' })
    mkdirSync(join(root, 'scripts'), { recursive: true })
    execFileSync('cp', [join(repoRoot, 'scripts', 'usage-dashboard-selftest.mjs'), join(root, 'scripts')], {
      stdio: 'pipe'
    })
    execFileSync('cp', [join(repoRoot, 'package.json'), root], { stdio: 'pipe' })
    // esbuild / typescript 从仓库 node_modules 解析（不复制整个 node_modules）
    try {
      execFileSync('ln', ['-s', join(repoRoot, 'node_modules'), join(root, 'node_modules')], { stdio: 'pipe' })
    } catch {
      // 已存在就忽略
    }
    return root
  }
  const runGate = (root) => {
    const res = spawnSync(process.execPath, [join(root, 'scripts', 'usage-dashboard-selftest.mjs')], {
      env: { ...process.env, MIR_USAGE_SELFTEST_NO_MUTATION: '1' },
      encoding: 'utf8',
      timeout: 180_000
    })
    const timedOut = Boolean(res.error && res.error.code === 'ETIMEDOUT')
    return {
      status: res.status,
      timedOut,
      out: `${res.stdout || ''}${res.stderr || ''}${timedOut ? '\n[mutant gate] ETIMEDOUT' : ''}`
    }
  }

  let controlRoot = null
  try {
    // 0) 对照组：未变异必须绿，否则后面的红都不说明问题
    controlRoot = copySrc()
    const control = runGate(controlRoot)
    if (control.status === 0) {
      console.log('  control（未变异）: PASS (exit 0)')
    } else {
      console.error('  control（未变异）: 意外失败，变异测试无意义')
      console.error(control.out.split('\n').slice(-25).join('\n'))
      return 1
    }

    for (const m of MUTATIONS) {
      const root = copySrc()
      try {
        const target = join(root, m.file)
        const original = readFileSync(target, 'utf8')
        const mutated = m.patch(original)
        if (mutated === original) {
          console.error(`  MUTATION-APPLY-FAIL ${m.name}: 变异未能应用到 ${m.file}`)
          bad += 1
          continue
        }
        writeFileSync(target, mutated, 'utf8')
        const res = runGate(root)
        const detected = res.status !== 0 && res.out.includes(m.expect)
        if (detected) {
          console.log(`  killed   ${m.name}  -> exit ${res.status}，命中「${m.expect}」断言`)
        } else {
          console.error(`  SURVIVED ${m.name}  -> exit ${res.status}，未命中「${m.expect}」`)
          console.error(res.out.split('\n').slice(-20).join('\n'))
          bad += 1
        }
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
  } finally {
    if (controlRoot) rmSync(controlRoot, { recursive: true, force: true })
  }

  if (bad) {
    console.error(`\nusage-dashboard 变异自证失败：${bad} 项（有变异存活 = 闸里有恒真断言）`)
    return 1
  }
  console.log(`\nusage-dashboard 变异自证通过：${MUTATIONS.length}/${MUTATIONS.length} 个变异全部被闸杀死`)
  return 0
}

if (MUTATION_ONLY) {
  process.exit(runMutationSuite())
}

/* ========================================================================== */
/* 主闸                                                                       */
/* ========================================================================== */

/**
 * 硬超时看门狗：任何分支（含 U11 的放行循环不收敛 / 变异子进程挂住）都不许把闸挂死。
 * 正常一轮约 10–20s，120s 足够宽裕；命中即 exit 1（可读的 FAIL，而不是外部 ETIMEDOUT）。
 */
const HARD_TIMEOUT_MS = 120_000
const watchdog = setTimeout(() => {
  console.error(`[usage-dashboard:selftest] TIMEOUT after ${HARD_TIMEOUT_MS}ms（检测到挂起，强制失败）`)
  process.exit(1)
}, HARD_TIMEOUT_MS)
watchdog.unref?.()

const work = mkdtempSync(join(tmpdir(), 'mir-usage-selftest-'))
const userData = join(work, 'userData')
mkdirSync(userData, { recursive: true })

let checks = 0
let failures = 0
async function check(label, fn) {
  try {
    await fn()
    checks += 1
    console.log(`  ok   ${label}`)
  } catch (err) {
    failures += 1
    console.error(`  FAIL ${label}`)
    console.error(`       ${err?.message ?? err}`)
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed')
}
function eq(actual, expected, msg) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a !== b) throw new Error(`${msg || 'eq'}: ${a} !== ${b}`)
}

/** 打一个 CJS bundle：electron / electron-store 用内联桩替换（不碰真实 app） */
function bundle(entry, outFile) {
  const electronStub = join(work, 'electron.stub.cjs')
  writeFileSync(
    electronStub,
    `module.exports = { app: { getPath: () => ${JSON.stringify(userData)} } }\n`
  )
  const storeStub = join(work, 'electron-store.stub.cjs')
  writeFileSync(
    storeStub,
    `const data = (globalThis.__MIR_USAGE_TEST_STORE__ ??= new Map())\n` +
      `class Store { get(k) { return data.get(k) } set(k, v) { data.set(k, v) } }\n` +
      `module.exports = Store\n`
  )
  execFileSync(
    esbuild,
    [
      join(repoRoot, entry),
      '--bundle',
      '--platform=node',
      '--format=cjs',
      `--outfile=${outFile}`,
      `--alias:electron=${electronStub}`,
      `--alias:electron-store=${storeStub}`,
      '--log-level=error'
    ],
    { cwd: repoRoot, stdio: 'pipe' }
  )
  return require(outFile)
}

const usage = bundle('src/shared/usage.ts', join(work, 'usage.cjs'))
const ledger = bundle('src/main/acp/usageLedger.ts', join(work, 'usageLedger.cjs'))
const tokenStats = bundle('src/main/acp/tokenStats.ts', join(work, 'tokenStats.cjs'))
const ledgerFile = join(userData, 'acp-usage-ledger.json')

const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')
/** 去注释（源码守卫用：注释里提到某标识符不算「读取」） */
const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

/* ========================================================================== */
/* U1 采集                                                                     */
/* ========================================================================== */
console.log('\n[U1] 采集：成功 / 异常 / 无 usage 三条路径')

ledger.resetUsageLedgerCacheForTest()
ledger.setUsageSessionMetaResolver((sessionId) =>
  sessionId === 'sess-a'
    ? { agentId: 'mir-harness', agentName: 'MIR Harness', modelId: 'm1', cwd: '/proj/a', role: 'worker', origin: 'assistant' }
    : sessionId === 'sess-b'
      ? { agentId: 'deepseek-harness', agentName: 'DeepSeek', cwd: '/proj/b', role: 'assistant-branch', origin: 'user' }
      : undefined
)

const T0 = Date.now()

await check('U1-1 成功路径：prompt-end.usage 落到记录（input/output/total/duration/source=response）', () => {
  ledger.handleUsageEvent({ type: 'prompt-start', sessionId: 'sess-a' }, T0)
  ledger.handleUsageEvent(
    {
      type: 'prompt-end',
      sessionId: 'sess-a',
      stopReason: 'end_turn',
      durationMs: 1200,
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 }
    },
    T0 + 1200
  )
  const s = ledger.getUsageDashboard({ days: 1 })
  eq(s.totals.turns, 1, 'turns')
  eq([s.totals.inputTokens, s.totals.outputTokens], [100, 50], 'tokens')
  eq(s.totals.durationMs, 1200, 'durationMs')
  const rec = ledger.readUsageLedgerFromDiskForTest()
  // 还没 flush：以内存为准（用 fold 结果断言）
  eq(s.bySession[0].key, 'sess-a', 'sessionId')
  eq(s.byAgent[0].key, 'mir-harness', 'agentId')
  eq(s.byModel[0].key, 'm1', 'modelId')
  assert(rec === null || Array.isArray(rec), 'disk read 可调用')
})

await check('U1-2 异常路径：prompt-end 带 error 也记一条，且必须有 durationMs（usageSource=none）', () => {
  ledger.handleUsageEvent({ type: 'prompt-start', sessionId: 'sess-a' }, T0 + 2000)
  ledger.handleUsageEvent(
    { type: 'prompt-end', sessionId: 'sess-a', error: 'boom', durationMs: 800 },
    T0 + 2800
  )
  const s = ledger.getUsageDashboard({ days: 1 })
  eq(s.totals.turns, 2, 'turns 累加')
  eq(s.totals.durationMs, 2000, '异常轮次也计入耗时')
  eq([s.totals.inputTokens, s.totals.outputTokens], [100, 50], '异常轮次不伪造 token')
})

await check('U1-3 无 usage 的 Agent：只记轮次与耗时（不编造 token，且被列进 unreportedAgents）', () => {
  ledger.handleUsageEvent({ type: 'prompt-start', sessionId: 'sess-b' }, T0 + 3000)
  ledger.handleUsageEvent(
    { type: 'prompt-end', sessionId: 'sess-b', stopReason: 'end_turn', durationMs: 500 },
    T0 + 3500
  )
  const s = ledger.getUsageDashboard({ days: 1 })
  eq(s.totals.turns, 3, 'turns')
  eq(s.totals.durationMs, 2500, 'durationMs')
  assert(s.unreportedAgents.includes('deepseek-harness'), 'unreportedAgents 应包含未上报的 Agent')
  assert(!s.unreportedAgents.includes('mir-harness'), '上报过的 Agent 不应进 unreportedAgents')
  const bRow = s.bySession.find((r) => r.key === 'sess-b')
  eq(bRow.reportedTokens, false, 'sess-b.reportedTokens 应为 false')
  eq([bRow.inputTokens, bRow.outputTokens], [0, 0], '不伪造 token')
})

await check('U1-4 工具调用：tool_call / tool_call_update 累计 toolCount 与 toolDurationMs', () => {
  ledger.handleUsageEvent({ type: 'prompt-start', sessionId: 'sess-tools' }, T0 + 4000)
  ledger.handleUsageEvent(
    { type: 'session-update', sessionId: 'sess-tools', update: { sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'read' } },
    T0 + 4100
  )
  ledger.handleUsageEvent(
    { type: 'session-update', sessionId: 'sess-tools', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'completed' } },
    T0 + 4400
  )
  ledger.handleUsageEvent(
    { type: 'session-update', sessionId: 'sess-tools', update: { sessionUpdate: 'tool_call', toolCallId: 'tc2', title: 'bash' } },
    T0 + 4500
  )
  ledger.handleUsageEvent(
    { type: 'session-update', sessionId: 'sess-tools', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc2', status: 'failed' } },
    T0 + 4800
  )
  // agent_message_chunk 必须被忽略（每个 chunk 一条，绝不能在这里做任何累计）
  ledger.handleUsageEvent(
    { type: 'session-update', sessionId: 'sess-tools', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } } },
    T0 + 4900
  )
  ledger.handleUsageEvent(
    { type: 'prompt-end', sessionId: 'sess-tools', stopReason: 'end_turn', durationMs: 1000, usage: { inputTokens: 10, outputTokens: 5 } },
    T0 + 5000
  )
  const s = ledger.getUsageDashboard({ days: 1 })
  eq(s.totals.toolCount, 2, 'toolCount')
  eq(s.totals.toolDurationMs, 600, 'toolDurationMs = 300 + 300')
  eq(s.totals.turns, 4, 'turns')
})

await check('U1-5 usage_update._meta.turn* 兜底：只报 usage_update 的 Agent 也能记到 token', () => {
  ledger.handleUsageEvent({ type: 'prompt-start', sessionId: 'sess-u' }, T0 + 6000)
  ledger.handleUsageEvent(
    {
      type: 'session-update',
      sessionId: 'sess-u',
      update: {
        sessionUpdate: 'usage_update',
        used: 100,
        size: 1000,
        _meta: {
          turnStepCount: 2,
          turnUncachedInputTokens: 40,
          turnCacheReadTokens: 10,
          turnCacheWriteTokens: 5,
          turnThinkingTokens: 7,
          turnTextOrToolTokens: 20
        }
      }
    },
    T0 + 6100
  )
  ledger.handleUsageEvent(
    { type: 'prompt-end', sessionId: 'sess-u', stopReason: 'end_turn', durationMs: 900 },
    T0 + 6900
  )
  const s = ledger.getUsageDashboard({ days: 1 })
  const row = s.bySession.find((r) => r.key === 'sess-u')
  assert(row, 'sess-u 行应存在')
  eq([row.inputTokens, row.outputTokens], [55, 27], 'input = 40+10+5, output = 20+7')
  eq([row.cacheReadTokens, row.cacheWriteTokens, row.thinkingTokens], [10, 5, 7], 'cache/thinking 明细')
  eq(row.reportedTokens, true, 'reportedTokens')
})

await check('U1-8 usage_update 只给 turnUncachedInputTokens + totalOutputTokens 时 output 不丢（回落 totalOutputTokens - thinkingTokens）', () => {
  // 场景 A：无 turnTextOrToolTokens，但有 totalOutputTokens 与 thinking → output = (40-5)+5 = 40
  ledger.handleUsageEvent({ type: 'prompt-start', sessionId: 'sess-u2' }, T0 + 6500)
  ledger.handleUsageEvent(
    {
      type: 'session-update',
      sessionId: 'sess-u2',
      update: {
        sessionUpdate: 'usage_update',
        used: 10,
        size: 100,
        _meta: { turnUncachedInputTokens: 30, turnThinkingTokens: 5, totalOutputTokens: 40 }
      }
    },
    T0 + 6550
  )
  ledger.handleUsageEvent(
    { type: 'prompt-end', sessionId: 'sess-u2', stopReason: 'end_turn', durationMs: 300 },
    T0 + 6850
  )
  const s = ledger.getUsageDashboard({ days: 1 })
  const row = s.bySession.find((r) => r.key === 'sess-u2')
  assert(row, 'sess-u2 行应存在')
  eq([row.inputTokens, row.outputTokens], [30, 40], 'output 回落 totalOutputTokens - thinking + thinking')

  // 场景 B：thinking > totalOutputTokens → 负数归零，只保留 thinking
  ledger.handleUsageEvent({ type: 'prompt-start', sessionId: 'sess-u3' }, T0 + 6900)
  ledger.handleUsageEvent(
    {
      type: 'session-update',
      sessionId: 'sess-u3',
      update: {
        sessionUpdate: 'usage_update',
        used: 10,
        size: 100,
        _meta: { turnUncachedInputTokens: 10, turnThinkingTokens: 9, totalOutputTokens: 3 }
      }
    },
    T0 + 6950
  )
  ledger.handleUsageEvent(
    { type: 'prompt-end', sessionId: 'sess-u3', stopReason: 'end_turn', durationMs: 100 },
    T0 + 7050
  )
  const s2 = ledger.getUsageDashboard({ days: 1 })
  const row3 = s2.bySession.find((r) => r.key === 'sess-u3')
  eq([row3.inputTokens, row3.outputTokens], [10, 9], '负数归零：textOrTool=0，output 只剩 thinking')
})

await check('U1-9 session-removed 同时清掉 sessionTurnIndex（per-session map 不泄漏）', () => {
  ledger.handleUsageEvent({ type: 'prompt-start', sessionId: 'sess-idx' }, T0 + 9500)
  ledger.handleUsageEvent(
    { type: 'prompt-end', sessionId: 'sess-idx', stopReason: 'end_turn', durationMs: 10 },
    T0 + 9510
  )
  ledger.handleUsageEvent({ type: 'prompt-start', sessionId: 'sess-idx' }, T0 + 9600)
  ledger.handleUsageEvent(
    { type: 'prompt-end', sessionId: 'sess-idx', stopReason: 'end_turn', durationMs: 10 },
    T0 + 9610
  )
  ledger.flushUsageLedger()
  const before = ledger.readUsageLedgerFromDiskForTest().filter((r) => r.sessionId === 'sess-idx')
  eq(before.map((r) => r.turnIndex), [1, 2], '前两轮 turnIndex = 1,2')

  ledger.handleUsageEvent({ type: 'session-removed', sessionId: 'sess-idx', reason: 'closed' }, T0 + 9700)
  ledger.handleUsageEvent({ type: 'prompt-start', sessionId: 'sess-idx' }, T0 + 9800)
  ledger.handleUsageEvent(
    { type: 'prompt-end', sessionId: 'sess-idx', stopReason: 'end_turn', durationMs: 10 },
    T0 + 9810
  )
  ledger.flushUsageLedger()
  const after = ledger.readUsageLedgerFromDiskForTest()
    .filter((r) => r.sessionId === 'sess-idx')
    .sort((a, b) => a.at - b.at)
  eq(after.map((r) => r.turnIndex), [1, 2, 1], 'session-removed 后轮次序号从 1 重新开始（index 已清）')
})

await check('U1-6 durationMs 缺省时用 prompt-start 起止时间推导', () => {
  ledger.handleUsageEvent({ type: 'prompt-start', sessionId: 'sess-d' }, T0 + 7000)
  ledger.handleUsageEvent({ type: 'prompt-end', sessionId: 'sess-d', stopReason: 'end_turn' }, T0 + 8250)
  const s = ledger.getUsageDashboard({ days: 1 })
  const row = s.bySession.find((r) => r.key === 'sess-d')
  eq(row.durationMs, 1250, '由 prompt-start 推导的耗时')
})

await check('U1-7 session-removed 丢弃该会话的轮次暂存态（map 不无限增长）', () => {
  ledger.handleUsageEvent({ type: 'prompt-start', sessionId: 'sess-gone' }, T0 + 9000)
  ledger.handleUsageEvent({ type: 'session-removed', sessionId: 'sess-gone', reason: 'closed' }, T0 + 9100)
  // 之后迟到的 prompt-end 仍能落一条（不丢数据），但不会沿用被丢弃的 startedAt
  ledger.handleUsageEvent({ type: 'prompt-end', sessionId: 'sess-gone', stopReason: 'cancelled', durationMs: 0 }, T0 + 9200)
  const s = ledger.getUsageDashboard({ days: 1 })
  assert(s.bySession.some((r) => r.key === 'sess-gone'), '迟到的 prompt-end 仍应记录')
})

/* ========================================================================== */
/* U2 taskId 归并                                                              */
/* ========================================================================== */
console.log('\n[U2] taskId 归并：事件自带 + executorSessionId 反查')

// U1 的 flush 已经把记录落盘 → 这里连磁盘一起清，保证 U2 从干净状态开始
rmSync(ledgerFile, { force: true })
ledger.resetUsageLedgerCacheForTest()
ledger.setUsageSessionMetaResolver(() => ({ agentId: 'mir-harness', agentName: 'MIR Harness', role: 'worker' }))
ledger.setUsageTaskResolver((sessionId) =>
  sessionId === 'sess-worker' ? { taskId: 'task-1', goal: '实现用量看板' } : undefined
)
ledger.setUsageLabelResolvers({
  session: (id) => `title-${id}`,
  task: (id) => (id === 'task-1' ? '实现用量看板' : undefined)
})

await check('U2-1 事件自带 taskId 直接落到记录', () => {
  ledger.handleUsageEvent({ type: 'prompt-start', sessionId: 'sess-dispatch', taskId: 'task-1' }, T0)
  ledger.handleUsageEvent(
    { type: 'prompt-end', sessionId: 'sess-dispatch', taskId: 'task-1', stopReason: 'end_turn', durationMs: 400, usage: { inputTokens: 20, outputTokens: 10 } },
    T0 + 400
  )
  const s = ledger.getUsageDashboard({ days: 1 })
  eq(s.byTask.length, 1, 'byTask 行数')
  eq(s.byTask[0].key, 'task-1', 'taskId')
  eq(s.byTask[0].turns, 1, 'turns')
})

await check('U2-2 事件不带 taskId 时按 executorSessionId 反查，归到同一任务行', () => {
  ledger.handleUsageEvent({ type: 'prompt-start', sessionId: 'sess-worker' }, T0 + 1000)
  ledger.handleUsageEvent(
    { type: 'prompt-end', sessionId: 'sess-worker', stopReason: 'end_turn', durationMs: 600, usage: { inputTokens: 30, outputTokens: 15 } },
    T0 + 1600
  )
  const s = ledger.getUsageDashboard({ days: 1 })
  eq(s.byTask.length, 1, '两种来源必须合并到同一任务行')
  eq(s.byTask[0].key, 'task-1', 'taskId')
  eq(s.byTask[0].turns, 2, 'turns 累加')
  eq([s.byTask[0].inputTokens, s.byTask[0].outputTokens], [50, 25], 'token 累加')
  eq(s.byTask[0].label, '实现用量看板', '任务可读标签来自 goal')
})

await check('U2-3 未绑定任务的轮次不进 byTask（byTask 之和 ≤ totals）', () => {
  ledger.handleUsageEvent({ type: 'prompt-start', sessionId: 'sess-free' }, T0 + 2000)
  ledger.handleUsageEvent(
    { type: 'prompt-end', sessionId: 'sess-free', stopReason: 'end_turn', durationMs: 100, usage: { inputTokens: 7, outputTokens: 3 } },
    T0 + 2100
  )
  const s = ledger.getUsageDashboard({ days: 1 })
  const taskTurns = s.byTask.reduce((n, r) => n + r.turns, 0)
  eq(taskTurns, 2, 'byTask turns')
  eq(s.totals.turns, 3, 'totals turns')
  assert(taskTurns < s.totals.turns, '未绑定任务的轮次不计入 byTask')
})

/* ========================================================================== */
/* U3 去抖 + 原子写                                                            */
/* ========================================================================== */
console.log('\n[U3] 去抖 + 原子写 + flush')

ledger.resetUsageLedgerCacheForTest()
ledger.setUsageSessionMetaResolver(() => ({ agentId: 'mir-harness', agentName: 'MIR Harness' }))
ledger.setUsageTaskResolver(() => undefined)
try {
  rmSync(ledgerFile, { force: true })
} catch {
  // ignore
}

await check('U3-1 去抖窗口内不落盘（连续 5 次记录合并为一次写入）', async () => {
  for (let i = 0; i < 5; i += 1) {
    ledger.handleUsageEvent(
      {
        type: 'prompt-end',
        sessionId: `sess-deb-${i}`,
        stopReason: 'end_turn',
        durationMs: 100,
        usage: { inputTokens: 10, outputTokens: 5 }
      },
      T0 + i * 10
    )
  }
  eq(existsSync(ledgerFile), false, '刚 record 完不应立刻落盘')
  await new Promise((r) => setTimeout(r, 300))
  eq(existsSync(ledgerFile), false, '300ms 内不应落盘（SAVE_DEBOUNCE_MS 必须显著大于 300）')
  const s = ledger.getUsageDashboard({ days: 1 })
  eq(s.totals.turns, 5, '内存态即时可见（不依赖落盘）')
})

await check('U3-2 去抖窗口后落盘一次，内容完整可读（紧凑 JSON，无 .tmp 残留）', async () => {
  await new Promise((r) => setTimeout(r, 1600))
  eq(existsSync(ledgerFile), true, '去抖窗口后应已落盘')
  const raw = readFileSync(ledgerFile, 'utf-8')
  eq(raw.includes('\n'), false, '紧凑 JSON（无 pretty-print）')
  const parsed = JSON.parse(raw)
  eq(parsed.v, usage.USAGE_RECORD_VERSION, '版本号')
  eq(parsed.records.length, 5, '记录条数')
  const leftovers = readdirSync(userData).filter((f) => f.endsWith('.tmp'))
  eq(leftovers, [], '不得残留 .tmp（tmp + rename 原子替换）')
})

await check('U3-3 flushUsageLedger 立即刷盘且幂等', () => {
  ledger.handleUsageEvent(
    { type: 'prompt-end', sessionId: 'sess-flush', stopReason: 'end_turn', durationMs: 1, usage: { inputTokens: 3, outputTokens: 2 } },
    T0 + 5000
  )
  const before = readFileSync(ledgerFile, 'utf-8')
  ledger.flushUsageLedger()
  const after = readFileSync(ledgerFile, 'utf-8')
  assert(before !== after, 'flush 应把新记录写入磁盘')
  assert(JSON.parse(after).records.some((r) => r.sessionId === 'sess-flush'), 'flush 后记录可读回')
  ledger.flushUsageLedger()
  eq(readFileSync(ledgerFile, 'utf-8'), after, 'flush 幂等（无待写变更时不重写）')
})

await check('U3-4 多实例：外部改写过文件时落盘前先归并（不静默覆盖对方记录）', async () => {
  const snapshot = JSON.parse(readFileSync(ledgerFile, 'utf-8'))
  snapshot.records.push({
    v: usage.USAGE_RECORD_VERSION,
    id: 'other-instance-1',
    at: T0 + 6000,
    date: usage.localDateKey(T0 + 6000),
    sessionId: 'sess-other-instance',
    agentId: 'other-agent',
    turns: 1,
    inputTokens: 999,
    outputTokens: 111,
    totalTokens: 1110,
    durationMs: 42,
    usageSource: 'response'
  })
  writeFileSync(ledgerFile, JSON.stringify(snapshot), 'utf-8')

  ledger.handleUsageEvent(
    { type: 'prompt-end', sessionId: 'sess-local-after', stopReason: 'end_turn', durationMs: 1, usage: { inputTokens: 1, outputTokens: 1 } },
    T0 + 7000
  )
  ledger.flushUsageLedger()
  const after = JSON.parse(readFileSync(ledgerFile, 'utf-8')).records
  assert(after.some((r) => r.id === 'other-instance-1'), '另一个实例写入的记录必须被保留')
  assert(after.some((r) => r.sessionId === 'sess-local-after'), '本实例的新记录必须写入')
  eq(after.filter((r) => r.id === 'other-instance-1').length, 1, '归并去重（同 id 只留一条）')
})

/* ========================================================================== */
/* U4 保留策略                                                                 */
/* ========================================================================== */
console.log('\n[U4] 保留策略：按天过期 + 条数兜底，绝不裁掉最新')

function mkRec(i, at) {
  return {
    v: usage.USAGE_RECORD_VERSION,
    id: `r-${i}`,
    at,
    date: usage.localDateKey(at),
    sessionId: `sess-${i}`,
    agentId: 'mir-harness',
    turns: 1,
    inputTokens: i,
    outputTokens: 0,
    totalTokens: i,
    durationMs: 1,
    usageSource: 'response'
  }
}

await check('U4-1 按天过期：早于保留期的记录被裁掉，窗口内的保留', () => {
  const now = T0
  const dayMs = 24 * 60 * 60 * 1000
  const records = [
    usage.normalizeUsageRecord(mkRec(1, now - 200 * dayMs)),
    usage.normalizeUsageRecord(mkRec(2, now - 91 * dayMs)),
    usage.normalizeUsageRecord(mkRec(3, now - 10 * dayMs)),
    usage.normalizeUsageRecord(mkRec(4, now - 1 * dayMs))
  ]
  const kept = usage.pruneUsageRecords(records, now, { retentionDays: 90 })
  eq(kept.map((r) => r.id), ['r-3', 'r-4'], '只保留 90 天内的记录')
  eq(usage.USAGE_RETENTION_DAYS, 90, '默认保留期常量')
})

await check('U4-2 条数兜底：超出上限时裁掉**最旧**的（最新的一定在）', () => {
  const now = T0
  const records = []
  for (let i = 0; i < 60; i += 1) records.push(usage.normalizeUsageRecord(mkRec(i, now - (60 - i) * 1000)))
  const kept = usage.pruneUsageRecords(records, now, { retentionDays: 90, maxRecords: 10 })
  eq(kept.length, 10, '裁剪后条数')
  eq(kept[kept.length - 1].id, 'r-59', '最新一条必须保留')
  eq(kept[0].id, 'r-50', '保留的是最新 10 条')
})

await check('U4-3 默认上限 5000（> 旧的 2000），且落盘前先 prune（不再尾裁剪静默丢历史）', () => {
  assert(usage.USAGE_MAX_RECORDS > 2000, `USAGE_MAX_RECORDS 应 > 2000（当前 ${usage.USAGE_MAX_RECORDS}）`)
  const src = read('src/main/acp/usageLedger.ts')
  assert(/pruneUsageRecords\(/.test(src), 'usageLedger 落盘前必须走 pruneUsageRecords')
  assert(
    !/slice\(-MAX_RECORDS\)/.test(stripComments(src)),
    'usageLedger 不得再用旧的 slice(-MAX_RECORDS) 尾裁剪'
  )
})

await check('U4-4 落盘路径确实会裁剪（超过上限时磁盘文件不无限增长）', () => {
  const src = read('src/main/acp/usageLedger.ts')
  assert(/const pruned = pruneUsageRecords\(/.test(src), 'writeRecordsNow 必须先 prune 再写盘')
})

/* ========================================================================== */
/* U5 聚合正确性                                                               */
/* ========================================================================== */
console.log('\n[U5] 聚合正确性：四维度 + 按天趋势 + 守恒断言')

const NOW = new Date(2026, 5, 15, 12, 0, 0, 0).getTime() // 2026-06-15 12:00 本地
const dayMs = 24 * 60 * 60 * 1000

function buildFixture() {
  const mk = (o) => usage.normalizeUsageRecord(o)
  return [
    mk({
      v: 1,
      id: 'f1',
      at: NOW - 2 * dayMs,
      sessionId: 's1',
      agentId: 'mir-harness',
      agentName: 'MIR Harness',
      modelId: 'm1',
      taskId: 'task-a',
      turns: 1,
      inputTokens: 100,
      outputTokens: 50,
      durationMs: 1000,
      usageSource: 'response'
    }),
    mk({
      v: 1,
      id: 'f2',
      at: NOW - 2 * dayMs + 1000,
      sessionId: 's1',
      agentId: 'mir-harness',
      agentName: 'MIR Harness',
      modelId: 'm1',
      taskId: 'task-a',
      turns: 1,
      inputTokens: 200,
      outputTokens: 100,
      durationMs: 2000,
      usageSource: 'response'
    }),
    mk({
      v: 1,
      id: 'f3',
      at: NOW - 1 * dayMs,
      sessionId: 's2',
      agentId: 'deepseek-harness',
      agentName: 'DeepSeek',
      modelId: 'm2',
      taskId: 'task-b',
      turns: 1,
      inputTokens: 50,
      outputTokens: 25,
      durationMs: 500,
      usageSource: 'response'
    }),
    mk({
      v: 1,
      id: 'f4',
      at: NOW,
      sessionId: 's3',
      agentId: 'no-usage-agent',
      agentName: 'NoUsage',
      modelId: 'm3',
      turns: 1,
      inputTokens: 0,
      outputTokens: 0,
      durationMs: 300,
      usageSource: 'none'
    }),
    mk({
      v: 1,
      id: 'f5',
      at: NOW,
      sessionId: 's1',
      agentId: 'mir-harness',
      agentName: 'MIR Harness',
      modelId: 'm1',
      turns: 1,
      inputTokens: 10,
      outputTokens: 5,
      durationMs: 100,
      usageSource: 'response'
    })
  ]
}

const fixture = buildFixture()
const folded = usage.foldUsageRecords(fixture, {
  days: 7,
  topN: 10,
  now: NOW,
  labels: { session: (id) => `title-${id}`, task: (id) => `goal-${id}` }
})

await check('U5-1 总量 = 五条记录累加（turns/tokens/duration 逐项核对）', () => {
  eq(folded.totals.turns, 5, 'turns')
  eq([folded.totals.inputTokens, folded.totals.outputTokens], [360, 180], 'tokens')
  eq(folded.totals.durationMs, 3900, 'durationMs')
  eq(folded.recordCount, 5, 'recordCount')
})

await check('U5-2 守恒：byDay 逐日求和 ≡ totals（含零填充的 7 天）', () => {
  eq(folded.byDay.length, 7, 'byDay 长度 = 时间窗天数（零填充）')
  const sum = folded.byDay.reduce(
    (acc, b) => ({
      turns: acc.turns + b.turns,
      input: acc.input + b.inputTokens,
      output: acc.output + b.outputTokens,
      duration: acc.duration + b.durationMs
    }),
    { turns: 0, input: 0, output: 0, duration: 0 }
  )
  eq(sum.turns, folded.totals.turns, 'byDay turns 求和 ≡ totals.turns')
  eq(sum.input, folded.totals.inputTokens, 'byDay input 求和 ≡ totals.inputTokens')
  eq(sum.output, folded.totals.outputTokens, 'byDay output 求和 ≡ totals.outputTokens')
  eq(sum.duration, folded.totals.durationMs, 'byDay duration 求和 ≡ totals.durationMs')
  // 零填充日必须存在且为 0
  const zeroDays = folded.byDay.filter((b) => b.turns === 0)
  eq(zeroDays.length, 4, '7 天窗口里 4 天无数据（零填充）')
})

await check('U5-3 守恒：bySession / byAgent / byModel 求和 ≡ totals', () => {
  for (const [name, rows] of [
    ['bySession', folded.bySession],
    ['byAgent', folded.byAgent],
    ['byModel', folded.byModel]
  ]) {
    const tokens = rows.reduce((n, r) => n + r.inputTokens + r.outputTokens, 0)
    const turns = rows.reduce((n, r) => n + r.turns, 0)
    eq(tokens, folded.totals.inputTokens + folded.totals.outputTokens, `${name} token 求和 ≡ totals`)
    eq(turns, folded.totals.turns, `${name} turns 求和 ≡ totals`)
  }
})

await check('U5-4 byTask 只含带 taskId 的记录（3 条），且按 token 降序', () => {
  eq(folded.byTask.length, 2, 'byTask 行数')
  eq(folded.byTask.map((r) => r.key), ['task-a', 'task-b'], '按 token 降序')
  eq(folded.byTask[0].turns, 2, 'task-a turns')
  eq(folded.byTask[0].inputTokens + folded.byTask[0].outputTokens, 450, 'task-a token')
  eq(folded.byTask[0].label, 'goal-task-a', '任务标签来自 resolver')
  const taskTurns = folded.byTask.reduce((n, r) => n + r.turns, 0)
  eq(taskTurns, 3, 'byTask turns（f4/f5 未绑定任务）')
})

await check('U5-5 排行排序：bySession 按 token 降序、byAgent 按 token 降序', () => {
  eq(folded.bySession.map((r) => r.key), ['s1', 's2', 's3'], 'bySession 顺序（s3 无 token 排最后）')
  eq(folded.bySession[0].label, 'title-s1', '会话标签来自 resolver')
  eq(folded.bySession[0].inputTokens + folded.bySession[0].outputTokens, 465, 's1 token = 150+300+15')
  eq(folded.byAgent.map((r) => r.key), ['mir-harness', 'deepseek-harness', 'no-usage-agent'], 'byAgent 顺序')
  eq(folded.byModel.map((r) => r.key), ['m1', 'm2', 'm3'], 'byModel 顺序')
})

await check('U5-6 占比 share：每行 share 之和 = 1（时间窗内全部记录）', () => {
  const sum = folded.byAgent.reduce((n, r) => n + r.share, 0)
  assert(Math.abs(sum - 1) < 1e-9, `byAgent share 之和应 = 1（当前 ${sum}）`)
})

await check('U5-7 Top N 截断：topN=1 时每个维度只返回 1 行（且是最高的那行）', () => {
  const top1 = usage.foldUsageRecords(fixture, { days: 7, topN: 1, now: NOW })
  eq(top1.bySession.length, 1, 'bySession')
  eq(top1.bySession[0].key, 's1', 'bySession top1')
  eq(top1.byAgent.length, 1, 'byAgent')
  eq(top1.byAgent[0].key, 'mir-harness', 'byAgent top1')
  eq(top1.byTask.length, 1, 'byTask')
  eq(top1.byTask[0].key, 'task-a', 'byTask top1')
})

await check('U5-8 时间窗过滤：days=1 时只统计今天的记录（f4/f5）', () => {
  const oneDay = usage.foldUsageRecords(fixture, { days: 1, now: NOW })
  eq(oneDay.recordCount, 2, 'recordCount')
  eq(oneDay.totals.turns, 2, 'turns')
  eq(oneDay.totals.inputTokens, 10, 'inputTokens')
  eq(oneDay.byDay.length, 1, 'byDay 长度')
})

await check('U5-9 focus 过滤：只看 s1 时 totals 只含 s1 的记录', () => {
  const focused = usage.foldUsageRecords(fixture, {
    days: 7,
    now: NOW,
    filter: (rec) => usage.recordMatchesFocus(rec, 'session', 's1')
  })
  eq(focused.recordCount, 3, 'recordCount')
  eq(focused.totals.turns, 3, 'turns')
  eq(focused.totals.inputTokens, 310, 'inputTokens')
  eq(focused.byAgent.length, 1, 'byAgent 只剩一个')
})

await check('U5-10 unreportedAgents：只有 no-usage-agent（有记录但从未上报 token）', () => {
  eq(folded.unreportedAgents, ['no-usage-agent'], 'unreportedAgents')
  eq(folded.hasReportedTokens, true, 'hasReportedTokens')
})

await check('U5-11 costAvailable 恒 false（上游不报成本），且不编造金额', () => {
  eq(folded.costAvailable, false, 'costAvailable')
  eq(folded.costTotal, null, 'costTotal 必须为 null（不编造）')
})

/* ========================================================================== */
/* U6 兼容性                                                                   */
/* ========================================================================== */
console.log('\n[U6] 兼容性：老 tokenStats 契约未变')

await check('U6-1 getTokenStatsSummary() 返回结构未变（老字段全在）', () => {
  tokenStats.clearTokenStats()
  tokenStats.recordTokenUsage({
    agentId: 'mir-harness',
    agentName: 'MIR Harness',
    modelId: 'm1',
    sessionId: 'compat-1',
    inputTokens: 10,
    outputTokens: 5,
    durationMs: 100
  })
  const s = tokenStats.getTokenStatsSummary()
  for (const key of ['totalInputTokens', 'totalOutputTokens', 'totalTurns', 'totalDurationMs', 'byDay', 'byModel', 'byAgent', 'records']) {
    assert(key in s, `老字段 ${key} 丢失`)
  }
  eq(s.totalTurns, 1, 'totalTurns')
  eq(s.records[0].sessionId, 'compat-1', 'records')
})

await check('U6-2 两个老 IPC 通道仍在注册（acp:get-token-stats / acp:clear-token-stats）', () => {
  const src = read('src/main/acp/index.ts')
  assert(src.includes("ipcMain.handle('acp:get-token-stats'"), 'acp:get-token-stats 必须保留')
  assert(src.includes("ipcMain.handle('acp:clear-token-stats'"), 'acp:clear-token-stats 必须保留')
})

await check('U6-3 新 IPC 通道命名沿用 <域>:<动作>，且只读视图 + 唯一写通道', () => {
  const src = read('src/main/acp/index.ts')
  assert(src.includes("ipcMain.handle('acp:usage-dashboard'"), 'acp:usage-dashboard 未注册')
  assert(src.includes("ipcMain.handle('acp:usage-clear'"), 'acp:usage-clear 未注册')
  assert(/sanitizeUsageQuery\(/.test(src), '看板查询入参必须归一化（白名单）')
})

/* ========================================================================== */
/* U7 隐私                                                                     */
/* ========================================================================== */
console.log('\n[U7] 隐私：白名单重建，prompt / 密钥一律不入库')

await check('U7-1 normalizeUsageRecord 丢弃所有额外字段（text / prompt / apiKey / rawInput）', () => {
  const rec = usage.normalizeUsageRecord({
    v: 1,
    id: 'priv-1',
    at: NOW,
    sessionId: 'sess-priv',
    agentId: 'mir-harness',
    turns: 1,
    inputTokens: 1,
    outputTokens: 1,
    durationMs: 1,
    usageSource: 'response',
    // 下面这些是必须被丢掉的
    text: '用户 prompt 正文，绝不能被记录',
    prompt: 'secret prompt',
    apiKey: 'sk-xxxxxxxxxxxx',
    apiBase: 'https://internal.example/v1',
    rawInput: { command: 'rm -rf /' },
    firstPrompt: '首条提问原文',
    desktopPromptPreview: '预览正文'
  })
  for (const key of ['text', 'prompt', 'apiKey', 'apiBase', 'rawInput', 'firstPrompt', 'desktopPromptPreview']) {
    assert(!(key in rec), `额外字段 ${key} 必须被丢弃`)
  }
  eq(Object.keys(rec).sort(), [
    'agentId',
    'at',
    'cost',
    'date',
    'durationMs',
    'id',
    'inputTokens',
    'outputTokens',
    'sessionId',
    'totalTokens',
    'turns',
    'usageSource',
    'v'
  ].sort(), '字段集合必须是白名单')
})

await check('U7-2 落盘 JSON 里不含 prompt / 密钥 / 正文键', () => {
  const raw = readFileSync(ledgerFile, 'utf-8')
  for (const needle of ['"text"', '"prompt"', '"apiKey"', '"apiBase"', '"rawInput"', '"desktopPromptPreview"']) {
    assert(!raw.includes(needle), `账本文件不得出现 ${needle}`)
  }
})

await check('U7-3 事件里的 desktopPromptPreview / wakeDetail 不被读取（源码级）', () => {
  const src = stripComments(read('src/main/acp/usageLedger.ts'))
  assert(!/desktopPromptPreview/.test(src), 'usageLedger 不得读取 desktopPromptPreview')
  assert(!/wakeDetail/.test(src), 'usageLedger 不得读取 wakeDetail')
  assert(!/\.text\b/.test(src), 'usageLedger 不得读取消息正文 text')
  assert(!/promptText|rawInput/.test(src), 'usageLedger 不得读取 prompt 正文 / 工具参数')
})

/* ========================================================================== */
/* U8 源码守卫                                                                 */
/* ========================================================================== */
console.log('\n[U8] 源码守卫：shutdown 刷盘 / IPC / preload / resources / i18n / UI')

await check('U8-1 shutdownAcp 里挂了 flushUsageLedger() 与 disposeUsageLedger()', () => {
  const src = read('src/main/acp/index.ts')
  assert(/flushUsageLedger\(\)/.test(src), 'shutdownAcp 必须 flushUsageLedger()')
  assert(/disposeUsageLedger\(\)/.test(src), 'shutdownAcp 必须 disposeUsageLedger()')
  assert(/initUsageLedger\(\)/.test(src), 'registerAcpIpc 必须 initUsageLedger()')
  // flush 必须在 shutdownAcp 函数体内（而不是别处）
  const idx = src.indexOf('export function shutdownAcp')
  assert(idx > 0, '找不到 shutdownAcp')
  const body = src.slice(idx)
  assert(body.includes('flushUsageLedger()'), 'flushUsageLedger 必须在 shutdownAcp 内')
})

await check('U8-2 preload 与 env.d.ts 已同步暴露两个新方法', () => {
  const preload = read('src/preload/index.ts')
  assert(preload.includes('acpUsageDashboard'), 'preload 缺 acpUsageDashboard')
  assert(preload.includes('acpUsageClear'), 'preload 缺 acpUsageClear')
  assert(preload.includes("'acp:usage-dashboard'"), 'preload 未 invoke acp:usage-dashboard')
  const env = read('src/renderer/env.d.ts')
  assert(env.includes('acpUsageDashboard'), 'env.d.ts 缺 acpUsageDashboard')
  assert(env.includes('acpUsageClear'), 'env.d.ts 缺 acpUsageClear')
})

await check('U8-3 resources.ts 已登记账本文件，且进了硬禁清理名单', () => {
  const src = read('src/shared/resources.ts')
  assert(src.includes("id: 'acpUsageLedger'"), 'buildStorageSpecs 缺 acpUsageLedger')
  assert(/CLEAN_PROTECTED_SUFFIXES[\s\S]*?'acp-usage-ledger\.json'/.test(src), 'acp-usage-ledger.json 必须在 CLEAN_PROTECTED_SUFFIXES')
  // 账本不能被标成可清理
  const specLine = src.split('\n').find((l) => l.includes("id: 'acpUsageLedger'")) || ''
  assert(!/clean:/.test(specLine), '账本条目不得带 clean')
})

await check('U8-4 i18n 两语言文件 key 齐平，且 usage.* 全部存在、无裸 @', () => {
  const dir = join(repoRoot, 'src/renderer/src/i18n/locales')
  const readLocale = (f) => JSON.parse(readFileSync(join(dir, f), 'utf-8'))
  const zh = readLocale('zh-CN.json')
  const en = readLocale('en.json')
  const flat = (obj, prefix = '', out = new Map()) => {
    for (const [k, v] of Object.entries(obj)) {
      const key = prefix ? `${prefix}.${k}` : k
      if (v && typeof v === 'object' && !Array.isArray(v)) flat(v, key, out)
      else out.set(key, v)
    }
    return out
  }
  const zhMap = flat(zh)
  const enMap = flat(en)
  const missing = [...zhMap.keys()].filter((k) => !enMap.has(k))
  const extra = [...enMap.keys()].filter((k) => !zhMap.has(k))
  eq(missing, [], 'en 缺 key')
  eq(extra, [], 'en 多 key')
  for (const key of [
    'usage.title',
    'usage.subtitle',
    'usage.refresh',
    'usage.clear',
    'usage.empty',
    'usage.totalsLine',
    'usage.costUnavailable',
    'usage.dim.session',
    'usage.dim.task',
    'usage.dim.agent',
    'usage.dim.model',
    'usage.trend.title',
    'usage.trend.tokens',
    'usage.trend.duration',
    'usage.unreported',
    'usage.col.name',
    'usage.col.turns',
    'usage.col.total',
    'usage.col.duration'
  ]) {
    assert(zhMap.has(key), `zh-CN 缺 key ${key}`)
    assert(enMap.has(key), `en 缺 key ${key}`)
  }
  for (const [k, v] of [...zhMap, ...enMap]) {
    if (typeof v !== 'string') continue
    const stripped = v.replace(/\{'(?:[^']|'')*'\}/g, '')
    assert(!stripped.includes('@'), `${k} 含未转义 @`)
  }
})

await check('U8-5 UI：看板无图表库依赖，TokenStatsSection 委托给 UsageDashboard，侧栏有「用量」Tab', () => {
  const dash = read('src/renderer/src/components/UsageDashboard.vue')
  assert(/UsageTrend/.test(dash), '看板必须用自写 SVG 趋势组件')
  assert(!/chart\.js|echarts|d3|recharts|apexcharts/i.test(dash), '不得引入图表库')
  const trend = read('src/renderer/src/components/UsageTrend.vue')
  assert(/<svg/.test(trend) && /<rect/.test(trend), '趋势必须手写 SVG（<svg> + <rect>）')
  const shell = read('src/renderer/src/components/TokenStatsSection.vue')
  assert(/UsageDashboard/.test(shell), 'TokenStatsSection 应委托给 UsageDashboard（保留 ai.usage 挂载点）')
  const panel = read('src/renderer/src/components/center/RemotePanel.vue')
  assert(panel.includes("sectionTab === 'usage'"), 'RemotePanel 缺 usage Tab 分支')
  assert(panel.includes("setSectionTab('usage')"), 'RemotePanel 缺 usage Tab 按钮')
  assert(panel.includes("import UsageDashboard from '../UsageDashboard.vue'"), 'RemotePanel 未引入 UsageDashboard')
  const store = read('src/renderer/src/stores/usage.ts')
  assert(store.includes('acpUsageDashboard'), 'usage store 必须走 acpUsageDashboard IPC')
})

await check('U8-6 package.json 已接入 selftest 链（脚本 + 聚合），且 version 是合法 semver', () => {
  const pkg = JSON.parse(read('package.json'))
  eq(pkg.scripts['usage-dashboard:selftest'], 'node scripts/usage-dashboard-selftest.mjs', '脚本未注册')
  assert(
    String(pkg.scripts.selftest || '').includes('usage-dashboard:selftest'),
    'selftest 聚合链里缺 usage-dashboard:selftest'
  )
  // 只守 semver 合法性：开发期曾用 `eq(pkg.version, '0.3.139', '本次任务禁止改 version')`
  // 防擅改版本，但那会在每次正常发版升版时必然变红，与发版流程互斥。
  assert(
    /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(String(pkg.version || '')),
    `version 应为合法 semver: ${JSON.stringify(pkg.version)}`
  )
})

await check('U8-8 docs/acp-client.md 有看板章节（采集点 / 记录格式 / 保留策略 / 成本缺失 / 已知限制）', () => {
  const doc = read('docs/acp-client.md')
  for (const needle of [
    '成本与用量看板',
    'acp-usage-ledger.json',
    'pruneUsageRecords',
    '成本缺失说明',
    '已知限制',
    '手写 SVG'
  ]) {
    assert(doc.includes(needle), `docs/acp-client.md 缺「${needle}」`)
  }
})

await check('U8-7 采集点挂在 addAcpEventListener（覆盖后台会话），不是渲染进程路径', () => {
  const src = read('src/main/acp/usageLedger.ts')
  assert(/addAcpEventListener\(/.test(src), 'usageLedger 必须通过 addAcpEventListener 采集')
  assert(/prompt-end/.test(src), '必须消费 prompt-end')
  assert(!/session-update[\s\S]{0,120}scheduleSave\(/.test(src), 'session-update 绝不能触发落盘')
  assert(!/session-update'[\s\S]{0,80}writeRecordsNow/.test(src), 'session-update 绝不能触发写盘')
})

/* ========================================================================== */
/* U10 legacy 回填与清空不回流                                                  */
/* ========================================================================== */
console.log('\n[U10] legacy 回填幂等 + 清空后重启不回流')

const legacyStatsFile = join(userData, 'acp-token-stats.json')
const recentLegacyDate = usage.localDateKey(Date.now() - 5 * 24 * 60 * 60 * 1000)

await check('U10-1 首次回填：旧 acp-token-stats.json 的聚合记录转成 legacy 记录', () => {
  // 先把 tokenStats 的待写定时器排空（U6-1 曾 recordTokenUsage，1s 去抖），避免它稍后覆盖本夹具
  tokenStats.flushTokenStats()
  rmSync(ledgerFile, { force: true })
  ledger.resetUsageLedgerCacheForTest()
  writeFileSync(
    legacyStatsFile,
    JSON.stringify({
      records: [
        {
          date: recentLegacyDate,
          agentId: 'mir-harness',
          agentName: 'MIR Harness',
          modelId: 'm1',
          sessionId: 'legacy-sess-1',
          turns: 3,
          inputTokens: 100,
          outputTokens: 50,
          durationMs: 1234,
          updatedAt: T0
        }
      ]
    }),
    'utf-8'
  )
  const added = ledger.backfillLegacyTokenStats()
  eq(added, 1, '首次回填条数')
  const s = ledger.getUsageDashboard({ days: 30 })
  eq(s.totals.turns, 3, 'legacy turns 计入')
  eq([s.totals.inputTokens, s.totals.outputTokens], [100, 50], 'legacy token 计入')
})

await check('U10-2 未清空场景：重启后不再重复回填（标记落盘 + 确定性 id 双重保护）', () => {
  ledger.flushUsageLedger()
  // 模拟重启：内存态清空、磁盘文件保留
  ledger.resetUsageLedgerCacheForTest()
  const added = ledger.backfillLegacyTokenStats()
  eq(added, 0, '重启后不应再次回填')
  const s = ledger.getUsageDashboard({ days: 30 })
  eq(s.totals.turns, 3, '记录不重复计数')
})

await check('U10-3 清空 → 重启 → legacy 记录不再回流（清空标记已落盘）', () => {
  ledger.clearUsageLedger()
  eq(ledger.getUsageDashboard({ days: 30 }).recordCount, 0, '清空后 0 条')
  // 旧 acp-token-stats.json 仍在（清空不动它），所以回流只能靠「标记」拦住
  assert(existsSync(legacyStatsFile), '旧 acp-token-stats.json 仍存在（未被删除）')
  // 模拟重启
  ledger.resetUsageLedgerCacheForTest()
  const added = ledger.backfillLegacyTokenStats()
  eq(added, 0, '清空后重启不得再回填 legacy')
  eq(ledger.getUsageDashboard({ days: 30 }).recordCount, 0, '账本仍为 0 条（无回流）')
  // 标记确实写在账本文件里（不是靠进程内布尔蒙过去的）
  const raw = JSON.parse(readFileSync(ledgerFile, 'utf-8'))
  assert(
    typeof raw.legacyBackfilledAt === 'number' && raw.legacyBackfilledAt > 0,
    '账本文件里必须落盘 legacyBackfilledAt 标记'
  )
})

/* ========================================================================== */
/* U11 store 并发：inflight 期间的意图合并（pending 补查）                        */
/* ========================================================================== */
console.log('\n[U11] store 并发：聚焦/时间窗在飞期间改意图 → 最终状态与最后一次意图一致')

/** 把渲染器 store 打包成 CJS（vue / pinia 走仓库 node_modules，不重复打包） */
const usageStoreBundle = (() => {
  const out = join(work, 'usageStore.cjs')
  execFileSync(
    esbuild,
    [
      join(repoRoot, 'src/renderer/src/stores/usage.ts'),
      '--bundle',
      '--platform=node',
      '--format=cjs',
      `--outfile=${out}`,
      '--alias:@shared=' + join(repoRoot, 'src/shared'),
      '--external:vue',
      '--external:pinia',
      '--log-level=error'
    ],
    { cwd: repoRoot, stdio: 'pipe' }
  )
  return require(out)
})()
const { createPinia, setActivePinia } = require('pinia')

/** 最小 localStorage stub（store 读写维度 / 时间窗偏好） */
const lsData = new Map()
globalThis.localStorage = {
  getItem: (k) => (lsData.has(k) ? lsData.get(k) : null),
  setItem: (k, v) => lsData.set(k, String(v)),
  removeItem: (k) => lsData.delete(k)
}

/** 构造一份假的 UsageDashboardSummary（只填 store/断言关心的字段） */
function fakeSummary({ days, focusKey, turns, inputTokens }) {
  const row = (key) => ({
    key,
    label: key,
    turns,
    inputTokens,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    thinkingTokens: 0,
    durationMs: 100,
    toolCount: 0,
    toolDurationMs: 0,
    reportedTokens: true,
    lastAt: 1,
    share: 1
  })
  return {
    totals: {
      turns,
      inputTokens,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      thinkingTokens: 0,
      durationMs: 100,
      toolCount: 0,
      toolDurationMs: 0
    },
    byDay: [{ date: '2026-01-01', turns, inputTokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, thinkingTokens: 0, durationMs: 100, toolCount: 0, toolDurationMs: 0 }],
    bySession: focusKey ? [row(focusKey)] : [row('s1'), row('s2')],
    byTask: [],
    byAgent: [],
    byModel: [],
    recordCount: turns,
    days,
    from: '2026-01-01',
    to: '2026-01-01',
    generatedAt: 1,
    costAvailable: false,
    costTotal: null,
    hasReportedTokens: true,
    unreportedAgents: []
  }
}

/**
 * 搭一个可控的假 `window.electronAPI.acpUsageDashboard`：
 * - 记录每次发出的 query（用于断言「补查确实发出了」）；
 * - 每个请求返回一个可手动 resolve 的 deferred（用于精确控制「在飞」时序）。
 */
function makeApiHarness() {
  const calls = []
  const pendingResolvers = []
  const api = {
    acpUsageDashboard: (query) => {
      calls.push(query)
      return new Promise((resolve) => {
        pendingResolvers.push({
          query,
          resolve: () =>
            resolve(
              fakeSummary({
                days: query.days ?? 30,
                focusKey: query.focus?.key,
                turns: query.focus ? 1 : 2,
                inputTokens: query.focus ? 111 : 999
              })
            )
        })
      })
    },
    acpUsageClear: async () => {}
  }
  globalThis.window = { electronAPI: api, confirm: () => true }
  return { calls, pendingResolvers, api }
}

/** 推进一个宏任务：比 `await Promise.resolve()` 更抗打包器内部 await 层数变化 */
const tick = () => new Promise((r) => setTimeout(r, 0))

/** 放行循环的迭代上界 / 单用例的查询次数上界（不收敛 → 可读 FAIL，而不是挂死） */
const MAX_DRAIN_ITERS = 20
const MAX_CALLS = 8

/**
 * 放行所有在飞请求直到收敛（每次放行后推进一个宏任务）。
 *
 * **必须有迭代上界**：没有上界时，一旦 `refresh()` 的补查环不收敛（例如把指纹校验改坏），
 * 这个循环会永远有新请求冒出来 → 闸表现为「挂死 / ETIMEDOUT」，而不是一条可读的 FAIL。
 */
async function drainPending(h, label) {
  let iters = 0
  while (h.pendingResolvers.length > 0 && iters < MAX_DRAIN_ITERS) {
    iters += 1
    h.pendingResolvers.shift().resolve()
    await tick()
  }
  assert(
    iters < MAX_DRAIN_ITERS,
    `${label}: 补查未在 ${MAX_DRAIN_ITERS} 轮内收敛（已发 ${h.calls.length} 次查询，仍有 ${h.pendingResolvers.length} 个在飞）`
  )
  assert(
    h.calls.length <= MAX_CALLS,
    `${label}: 查询次数应 ≤ ${MAX_CALLS}（补查有界），实际 ${h.calls.length} 次：${JSON.stringify(
      h.calls.map((q) => (q.focus ? `focus:${q.focus.key}` : `base:${q.days}`))
    )}`
  )
  return iters
}

await check('U11-1 聚焦在飞时改点另一行 → 最终 focusSummary 对应新行且非 null（旧实现会吞掉第二次调用）', async () => {
  const h = makeApiHarness()
  setActivePinia(createPinia())
  const store = usageStoreBundle.useUsageStore()
  store.days = 30

  // 第 1 轮：点 s1 → base 发出
  store.focusRow('session', 's1')
  await tick()
  eq(h.calls.map((q) => (q.focus ? `focus:${q.focus.key}` : 'base')), ['base'], '第 1 步只发 base')
  h.pendingResolvers.shift().resolve() // base 返回
  await tick()
  eq(
    h.calls.map((q) => (q.focus ? `focus:${q.focus.key}` : 'base')),
    ['base', 'focus:s1'],
    'base 返回后应立刻发 focus:s1'
  )
  // 现在 focus:s1 在飞 → 立刻改点 s2
  store.focusRow('session', 's2')
  // 放行 focus:s1（已过期）
  h.pendingResolvers.shift().resolve()
  await tick()
  // 补查应该已经发出：base + focus:s2（迭代上界见 drainPending）
  await drainPending(h, 'U11-1')

  const keys = h.calls.map((q) => (q.focus ? `focus:${q.focus.key}` : 'base'))
  assert(keys.includes('focus:s2'), `s2 的聚焦查询必须真的发出（实际序列：${JSON.stringify(keys)}）`)
  eq(store.focus, { dimension: 'session', key: 's2' }, 'focus 指向 s2')
  assert(store.focusSummary !== null, 'focusSummary 不得为 null（旧实现这里会空白）')
  eq(store.focusSummary.bySession[0].key, 's2', 'focusSummary 对应新行 s2')
})

await check('U11-2 在飞时 setDays → 最终 summary.days 等于新值（旧实现会吞掉这次刷新）', async () => {
  const h = makeApiHarness()
  setActivePinia(createPinia())
  const store = usageStoreBundle.useUsageStore()
  store.days = 30

  void store.refresh()
  await tick()
  // 首个 base 请求在飞 → 立刻切到 7 天
  store.setDays(7)
  // 放行首个（已过期的 days=30）请求
  h.pendingResolvers.shift().resolve()
  await tick()
  // 过期结果不得写脏：第一个 base（days=30）返回后 summary 必须仍是初始空态
  // （fakeSummary 的 base 是 recordCount=2 / days=30；初始 emptySummary 是 recordCount=0）
  eq(store.summary.recordCount, 0, '过期的 days=30 结果不得写脏 summary（仍为初始空态）')
  // 补查应发出 days=7
  await drainPending(h, 'U11-2')

  eq(store.days, 7, 'days 已是 7')
  eq(store.summary.days, 7, 'summary.days 必须跟上最后一次意图（旧实现停在 30）')
  assert(
    h.calls.some((q) => q.days === 7),
    `必须真的发出 days=7 的查询（实际：${JSON.stringify(h.calls.map((q) => q.days))}）`
  )
})

await check('U11-3 在飞时取消聚焦 → 最终 focus=null 且 focusSummary=null 且无残留脏数据', async () => {
  const h = makeApiHarness()
  setActivePinia(createPinia())
  const store = usageStoreBundle.useUsageStore()
  store.days = 30

  store.focusRow('session', 's1')
  await tick()
  h.pendingResolvers.shift().resolve() // base
  await tick()
  eq(
    h.calls.map((q) => (q.focus ? `focus:${q.focus.key}` : 'base')),
    ['base', 'focus:s1'],
    'base 返回后应立刻发 focus:s1'
  )
  // focus:s1 在飞 → 取消聚焦
  store.clearFocus()
  h.pendingResolvers.shift().resolve() // 过期的 focus:s1
  await tick()
  // 关键断言（覆盖 `if (currentFocusKey() === focusKey)` 的过期分支）：
  // 放行过期 focus 结果之后、补查之前，focusSummary 必须仍为 null（不得写脏）
  eq(store.focusSummary, null, '过期 focus 结果不得写脏 focusSummary（currentFocusKey 校验分支）')
  await drainPending(h, 'U11-3')

  eq(store.focus, null, 'focus 已清空')
  eq(store.focusSummary, null, 'focusSummary 必须为 null（不得残留 s1 的脏数据）')
  eq(store.summary.bySession.length, 2, 'summary 仍是未过滤的完整结果')
})

/* ========================================================================== */
/* U9 变异自证（默认随主闸一起跑；可用 env 关闭）                                */
/* ========================================================================== */
if (!NO_MUTATION) {
  console.log('')
  const code = runMutationSuite()
  if (code !== 0) failures += 1
}

rmSync(work, { recursive: true, force: true })

if (failures > 0) {
  console.error(`\nusage-dashboard:selftest 失败 — ${failures} 项失败 / 共 ${checks + failures} 项`)
  process.exit(1)
}
console.log(`\nusage-dashboard:selftest 通过 — ${checks} 项断言全部通过`)

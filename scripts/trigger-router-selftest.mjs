#!/usr/bin/env node
/**
 * P2 专项自测脚本：多信道差异化回复规范 + 统一外部事件两级过滤 TriggerRouter。
 *
 * 使用 esbuild 将 TypeScript 模块打包到临时目录运行，验证：
 * 1. `formatChannelAwarePrompt`：桌面端 / Web 端原样返回；QQ / 飞书 / 微信（weixin & wechat）追加轻量信道提示，空文本不污染
 * 2. `TriggerRouter` Fast Path：
 *    - 黑名单发送者（blockedSenders）与忽略关键词（ignoreKeywords）直接 drop
 *    - 白名单发送者（whitelistedSenders）与白名单前缀/高优告警关键词（[MIR] / @mir / P0）快速放行 notify_main
 *    - 短窗口去重（source + threadId + contentHash，TTL 内 drop，TTL 过期后放行）
 *    - 滑动窗口限流（按 source 限流，窗口滑过后恢复）
 *    - 统计计数 getStats() 准确性
 * 3. `TriggerRouter` Slow Path：
 *    - 默认启发式分流：显式指令 → notify_main、普通邮件/群讨论 → speculative（带静默投机提示词）、噪音消息 → drop
 *    - 自定义异步 `semanticClassifier` 钩子覆盖行为（含自动补齐 speculativePrompt）
 * 4. 合法 Webhook 场景向后兼容放行 + 重复风暴拦截
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const workDir = mkdtempSync(join(tmpdir(), 'mir-trigger-router-test-'))

function bundle(relSrc, outName) {
  const esbuild = join(root, 'node_modules', '.bin', 'esbuild')
  const out = join(workDir, outName)
  execFileSync(
    esbuild,
    [
      join(root, relSrc),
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

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`)
}

async function run() {
  const imFormatMod = await import(pathToFileURL(bundle('src/main/remote/imFormat.ts', 'imFormat.mjs')).href)
  const triggerRouterMod = await import(
    pathToFileURL(bundle('src/main/assistant/triggerRouter.ts', 'triggerRouter.mjs')).href
  )

  const { formatChannelAwarePrompt, formatImReplyWithDesktopQuote, IM_DESKTOP_QUOTE_DIVIDER } = imFormatMod
  const { TriggerRouter, getTriggerRouter, buildSpeculativePromptTemplate } = triggerRouterMod

  // =========================================================================
  // 1. 多信道差异化输出规范（formatChannelAwarePrompt）
  // =========================================================================
  const sample = '帮我看一下今天构建失败的原因'

  assert(
    formatChannelAwarePrompt(sample, 'desktop') === sample,
    'desktop channel must return prompt verbatim without hints'
  )
  assert(
    formatChannelAwarePrompt(sample, 'web') === sample,
    'web channel must return prompt verbatim without hints'
  )

  const qqPrompt = formatChannelAwarePrompt(sample, 'qq')
  assert(qqPrompt.startsWith(sample), 'qq prompt should preserve original user text at start')
  assert(qqPrompt.includes('[信道提示：') && qqPrompt.includes('QQ 手机端'), 'qq prompt should include QQ mobile hint')
  assert(qqPrompt.includes('200 字以内'), 'qq prompt should include concise length guidance')

  const feishuPrompt = formatChannelAwarePrompt(sample, 'feishu')
  assert(
    feishuPrompt.startsWith(sample) && feishuPrompt.includes('飞书 手机端'),
    'feishu prompt should include Feishu mobile hint'
  )

  const weixinPrompt = formatChannelAwarePrompt(sample, 'weixin')
  assert(
    weixinPrompt.startsWith(sample) && weixinPrompt.includes('微信 手机端'),
    'weixin channel alias should include WeChat mobile hint'
  )

  const wechatPrompt = formatChannelAwarePrompt(sample, 'wechat')
  assert(
    wechatPrompt === weixinPrompt,
    'wechat and weixin channels should produce identical WeChat mobile hint'
  )

  assert(formatChannelAwarePrompt('   ', 'qq') === '   ', 'whitespace-only text should not be appended with hint')

  // 确保 formatImReplyWithDesktopQuote 使用紧凑分割线并清理正文前导空行与引用头换行
  const quoted = formatImReplyWithDesktopQuote(
    '\n\n  \n已定位问题\n\n详情见桌面端。',
    { source: 'user', hasRemoteInput: false, desktopPromptPreview: '查一下\n报错' },
    true
  )
  assert(
    quoted === `> [桌面端] 查一下 报错\n${IM_DESKTOP_QUOTE_DIVIDER}\n已定位问题\n\n详情见桌面端。`,
    `desktop quote formatting should use compact divider and trim leading blank lines, got: ${JSON.stringify(quoted)}`
  )
  assert(
    !quoted.includes('\n\n已定位问题'),
    'desktop quote formatting must not leave blank lines between divider and body'
  )

  console.log('✓ 1. 多信道差异化提示注入（desktop / web / qq / feishu / weixin / wechat）通过')

  // =========================================================================
  // 2. TriggerRouter Fast Path（黑名单、忽略词、白名单、去重 TTL、限流、统计）
  // =========================================================================
  let fakeNow = 1_700_000_000_000
  const router = new TriggerRouter({
    now: () => fakeNow,
    rules: {
      blockedSenders: ['spam@bad.example', 'bot-noise'],
      ignoreKeywords: ['抽奖活动', 'unsubscribe-digest'],
      whitelistedSenders: ['ceo@company.example'],
      whitelistPrefixesOrKeywords: ['#urgent-ops'],
      dedupeTtlMs: 60_000,
      rateLimit: { windowMs: 10_000, maxEvents: 4 }
    }
  })

  // 2.1 黑名单发送者 → drop
  const dBlockedSender = await router.route({
    id: 'ev-1',
    source: 'mail',
    sender: 'SPAM@BAD.EXAMPLE',
    subject: '[MIR] 重要通知',
    content: '即使带白名单前缀也应先被黑名单拦截',
    receivedAt: fakeNow
  })
  assert(
    dBlockedSender.action === 'drop' &&
      dBlockedSender.stage === 'fast_path' &&
      dBlockedSender.reason.startsWith('blocked_sender:'),
    `expected blocked_sender drop, got ${JSON.stringify(dBlockedSender)}`
  )

  // 2.2 忽略关键词 → drop
  const dIgnoredKw = await router.route({
    id: 'ev-2',
    source: 'im_group',
    sender: 'member-a',
    content: '转发：周年庆抽奖活动开始啦',
    receivedAt: fakeNow
  })
  assert(
    dIgnoredKw.action === 'drop' &&
      dIgnoredKw.stage === 'fast_path' &&
      dIgnoredKw.reason.startsWith('ignored_keyword:'),
    `expected ignored_keyword drop, got ${JSON.stringify(dIgnoredKw)}`
  )

  // 2.3 白名单前缀（[MIR] / @mir / 自定义 #urgent-ops）快速放行 → notify_main
  const dWhitelistPrefix = await router.route({
    id: 'ev-3',
    source: 'mail',
    threadId: 'thread-mir-1',
    sender: 'colleague@company.example',
    subject: '[MIR-TASK] 帮忙核对发布清单',
    content: '详见附件说明',
    receivedAt: fakeNow
  })
  assert(
    dWhitelistPrefix.action === 'notify_main' &&
      dWhitelistPrefix.stage === 'fast_path' &&
      dWhitelistPrefix.reason.startsWith('whitelist_match:'),
    `expected whitelist_match notify_main, got ${JSON.stringify(dWhitelistPrefix)}`
  )

  // 2.4 短窗口去重（60s 内同 source + threadId + contentHash → drop）
  fakeNow += 5_000
  const dDup = await router.route({
    id: 'ev-3-dup',
    source: 'mail',
    threadId: 'thread-mir-1',
    sender: 'colleague@company.example',
    subject: '[MIR-TASK] 帮忙核对发布清单',
    content: '详见附件说明',
    receivedAt: fakeNow
  })
  assert(
    dDup.action === 'drop' &&
      dDup.stage === 'fast_path' &&
      dDup.reason.startsWith('duplicate_within_'),
    `expected duplicate drop within TTL, got ${JSON.stringify(dDup)}`
  )

  // 超过 60s TTL 后同内容应再次放行
  fakeNow += 61_000
  const dAfterTtl = await router.route({
    id: 'ev-3-after-ttl',
    source: 'mail',
    threadId: 'thread-mir-1',
    sender: 'colleague@company.example',
    subject: '[MIR-TASK] 帮忙核对发布清单',
    content: '详见附件说明',
    receivedAt: fakeNow
  })
  assert(
    dAfterTtl.action === 'notify_main' && dAfterTtl.stage === 'fast_path',
    `expected notify_main after dedupe TTL expired, got ${JSON.stringify(dAfterTtl)}`
  )

  // 2.5 白名单发送者快速放行
  const dWhitelistSender = await router.route({
    id: 'ev-4',
    source: 'mail',
    sender: 'ceo@company.example',
    subject: 'Q3 规划同步',
    content: '明早十点过一下方案',
    receivedAt: fakeNow
  })
  assert(
    dWhitelistSender.action === 'notify_main' &&
      dWhitelistSender.stage === 'fast_path' &&
      dWhitelistSender.reason === 'whitelisted_sender:ceo@company.example',
    `expected whitelisted_sender notify_main, got ${JSON.stringify(dWhitelistSender)}`
  )

  // 2.6 滑动窗口限流（按 source=webhook 独立限流，maxEvents=4 / 10s）
  for (let i = 1; i <= 4; i += 1) {
    const res = await router.route({
      id: `wh-${i}`,
      source: 'webhook',
      threadId: 'schedule:job-1',
      content: JSON.stringify({ seq: i }),
      receivedAt: fakeNow
    })
    assert(
      res.action === 'notify_main' && res.stage === 'fast_path',
      `webhook #${i} within rate limit should notify_main, got ${JSON.stringify(res)}`
    )
  }

  const dRateLimited = await router.route({
    id: 'wh-5',
    source: 'webhook',
    threadId: 'schedule:job-1',
    content: JSON.stringify({ seq: 5 }),
    receivedAt: fakeNow
  })
  assert(
    dRateLimited.action === 'drop' &&
      dRateLimited.stage === 'fast_path' &&
      dRateLimited.reason.startsWith('rate_limited:webhook'),
    `webhook #5 should be rate limited, got ${JSON.stringify(dRateLimited)}`
  )

  // 滑过 10s 限流窗口后 webhook 恢复放行
  fakeNow += 11_000
  const dAfterWindow = await router.route({
    id: 'wh-6',
    source: 'webhook',
    threadId: 'schedule:job-1',
    content: JSON.stringify({ seq: 6 }),
    receivedAt: fakeNow
  })
  assert(
    dAfterWindow.action === 'notify_main' && dAfterWindow.stage === 'fast_path',
    `webhook #6 after window slide should recover, got ${JSON.stringify(dAfterWindow)}`
  )

  const statsAfterFast = router.getStats()
  assert(statsAfterFast.total === 12, `expected total=12, got ${statsAfterFast.total}`)
  assert(statsAfterFast.droppedFastPath === 4, `expected droppedFastPath=4, got ${statsAfterFast.droppedFastPath}`)
  assert(statsAfterFast.passedFastPath === 8, `expected passedFastPath=8, got ${statsAfterFast.passedFastPath}`)
  assert(statsAfterFast.notified === 8, `expected notified=8, got ${statsAfterFast.notified}`)

  console.log('✓ 2. TriggerRouter Fast Path（黑名单/忽略词/白名单/去重TTL/滑动窗口限流/统计）通过')

  // =========================================================================
  // 3. TriggerRouter Slow Path（内置启发式 + 自定义 semanticClassifier）
  // =========================================================================
  const slowRouter = new TriggerRouter({ now: () => fakeNow })

  // 3.1 内置启发式：显式请求 → notify_main
  const sExplicit = await slowRouter.route({
    id: 'slow-1',
    source: 'mail',
    sender: 'dev@company.example',
    subject: '发布前确认',
    content: '请帮我排查一下登录接口超时的问题',
    receivedAt: fakeNow
  })
  assert(
    sExplicit.action === 'notify_main' && sExplicit.stage === 'slow_path',
    `expected heuristic notify_main, got ${JSON.stringify(sExplicit)}`
  )

  // 3.2 内置启发式：普通群讨论 / 协作线索 → speculative + 附带静默投机提示词
  const sSpec = await slowRouter.route({
    id: 'slow-2',
    source: 'im_group',
    threadId: 'group-eng',
    sender: 'alice',
    content: '大家觉得下周把缓存策略改成 LRU 会不会更稳妥？',
    receivedAt: fakeNow
  })
  assert(
    sSpec.action === 'speculative' &&
      sSpec.stage === 'slow_path' &&
      typeof sSpec.speculativePrompt === 'string' &&
      sSpec.speculativePrompt.includes('静默投机调研建议') &&
      sSpec.speculativePrompt.includes('不要直接对外发送消息'),
    `expected heuristic speculative with prompt template, got ${JSON.stringify(sSpec)}`
  )

  // 3.3 内置启发式：噪音消息（纯寒暄 / 自动回复）→ drop
  const sNoise1 = await slowRouter.route({
    id: 'slow-3',
    source: 'im_group',
    sender: 'bob',
    content: '收到！',
    receivedAt: fakeNow
  })
  assert(
    sNoise1.action === 'drop' && sNoise1.stage === 'slow_path' && sNoise1.reason === 'heuristic_noise',
    `expected heuristic_noise drop for ack text, got ${JSON.stringify(sNoise1)}`
  )

  const sNoise2 = await slowRouter.route({
    id: 'slow-4',
    source: 'mail',
    sender: 'partner@ext.example',
    subject: 'Automatic reply: Out of Office',
    content: 'I am currently out of office until Monday.',
    receivedAt: fakeNow
  })
  assert(
    sNoise2.action === 'drop' && sNoise2.stage === 'slow_path',
    `expected heuristic_noise drop for OOO email, got ${JSON.stringify(sNoise2)}`
  )

  // 3.4 自定义异步 semanticClassifier 钩子
  let classifierCalls = 0
  slowRouter.setSemanticClassifier(async (ev) => {
    classifierCalls += 1
    if (ev.content.includes('预算审批')) {
      return {
        action: 'notify_main',
        stage: 'slow_path',
        priority: 'high',
        reason: 'llm_classified_urgent_approval'
      }
    }
    if (ev.content.includes('竞品动态')) {
      return {
        action: 'speculative',
        stage: 'slow_path',
        reason: 'llm_classified_research_lead'
      }
    }
    return {
      action: 'drop',
      stage: 'slow_path',
      reason: 'llm_classified_irrelevant'
    }
  })

  const cNotify = await slowRouter.route({
    id: 'cls-1',
    source: 'mail',
    sender: 'finance@company.example',
    content: '需要今天确认 Q4 预算审批单',
    receivedAt: fakeNow
  })
  assert(
    cNotify.action === 'notify_main' &&
      cNotify.stage === 'slow_path' &&
      cNotify.reason === 'llm_classified_urgent_approval',
    `expected custom classifier notify_main, got ${JSON.stringify(cNotify)}`
  )

  const cSpec = await slowRouter.route({
    id: 'cls-2',
    source: 'mail',
    sender: 'pm@company.example',
    content: '分享一篇竞品动态分析文章',
    receivedAt: fakeNow
  })
  assert(
    cSpec.action === 'speculative' &&
      cSpec.stage === 'slow_path' &&
      cSpec.reason === 'llm_classified_research_lead' &&
      typeof cSpec.speculativePrompt === 'string' &&
      cSpec.speculativePrompt.includes('竞品动态'),
    `expected custom classifier speculative with auto-filled template, got ${JSON.stringify(cSpec)}`
  )

  const cDrop = await slowRouter.route({
    id: 'cls-3',
    source: 'im_group',
    sender: 'charlie',
    content: '午饭吃什么',
    receivedAt: fakeNow
  })
  assert(
    cDrop.action === 'drop' && cDrop.stage === 'slow_path' && cDrop.reason === 'llm_classified_irrelevant',
    `expected custom classifier drop, got ${JSON.stringify(cDrop)}`
  )
  assert(classifierCalls === 3, `expected semanticClassifier called 3 times, got ${classifierCalls}`)

  const slowStats = slowRouter.getStats()
  assert(slowStats.total === 7, `expected slowStats.total=7, got ${slowStats.total}`)
  assert(slowStats.passedFastPath === 7, `expected slowStats.passedFastPath=7, got ${slowStats.passedFastPath}`)
  assert(slowStats.notified === 2, `expected slowStats.notified=2, got ${slowStats.notified}`)
  assert(slowStats.speculative === 2, `expected slowStats.speculative=2, got ${slowStats.speculative}`)
  assert(slowStats.droppedSlowPath === 3, `expected slowStats.droppedSlowPath=3, got ${slowStats.droppedSlowPath}`)

  console.log('✓ 3. TriggerRouter Slow Path（启发式分流 + 自定义 semanticClassifier）通过')

  // =========================================================================
  // 4. 单例 getTriggerRouter() 与合法 Webhook 默认放行 + 重复风暴拦截
  // =========================================================================
  const sharedA = getTriggerRouter()
  const sharedB = getTriggerRouter()
  assert(sharedA === sharedB, 'getTriggerRouter() must return singleton instance')
  sharedA.reset()

  const wh1 = await sharedA.route({
    id: 'wh-compat-1',
    source: 'webhook',
    threadId: 'schedule:job-demo',
    subject: 'CI 构建回调',
    content: JSON.stringify({ branch: 'main', status: 'passed' }),
    receivedAt: Date.now()
  })
  assert(
    wh1.action === 'notify_main' && wh1.stage === 'fast_path' && wh1.reason === 'trusted_source:webhook',
    `default router must pass legitimate webhook, got ${JSON.stringify(wh1)}`
  )

  const wh1Storm = await sharedA.route({
    id: 'wh-compat-2',
    source: 'webhook',
    threadId: 'schedule:job-demo',
    subject: 'CI 构建回调',
    content: JSON.stringify({ branch: 'main', status: 'passed' }),
    receivedAt: Date.now()
  })
  assert(
    wh1Storm.action === 'drop' && wh1Storm.reason.startsWith('duplicate_within_'),
    `duplicate webhook storm must be dropped, got ${JSON.stringify(wh1Storm)}`
  )

  // 验证 buildSpeculativePromptTemplate 导出可用
  const tmpl = buildSpeculativePromptTemplate({
    id: 'tmpl-1',
    source: 'mail',
    sender: 'test@example.com',
    subject: '测试主题',
    content: '测试内容',
    receivedAt: Date.now()
  })
  assert(tmpl.includes('外部邮件') && tmpl.includes('测试主题'), 'speculative prompt template should render fields')

  console.log('✓ 4. getTriggerRouter() 单例与 Webhook 默认放行/重复风暴拦截通过')
  console.log('\nALL trigger-router-selftest checks passed!')
}

run()
  .catch((err) => {
    console.error('trigger-router-selftest FAILED:', err)
    process.exitCode = 1
  })
  .finally(() => {
    rmSync(workDir, { recursive: true, force: true })
  })

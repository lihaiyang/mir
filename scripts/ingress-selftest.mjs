#!/usr/bin/env node
/**
 * Mirai 通用外部/插件消息入站通道自测（ingress:selftest）：
 *
 * 1. 共享契约 `src/shared/ingress.ts`：`normalizeIngressEvent` 与 `formatIngressPayloadPreview`
 * 2. 入站服务 `src/main/assistant/ingress.ts`：
 *    - 必填字段校验（missing source/eventType/title）
 *    - 防循环 `hopCount >= 2` 拦截
 *    - 超长 Payload（>3000 字符）落盘到缓存目录并在 Prompt 预览中附带路径
 *    - 防注入分隔符 & `__SILENT__` 引导注入
 *    - Outbox 幂等去重 & 限流（429）
 * 3. `outboxBatch.ts`：`isBatchableWakeEntry` 纳入 `ingress_event`、按优先级（urgent 15 / high 35 / normal 65 / low 85）排序并批合并
 * 4. `turnFilter.ts`：`wakeKind === 'ingress_event'` 静默策略与 `auto` 模式下的 `__SILENT__` 过滤
 * 5. `schedulerCore.ts`：HTTP `POST /hooks/ingress`（401 拒绝无效 Token、200 入队、429 限流、discovery 文件 0o600 权限）
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const workDir = mkdtempSync(join(tmpdir(), 'mir-ingress-selftest-'))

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
  const ingressSharedMod = await import(
    pathToFileURL(bundle('src/shared/ingress.ts', 'shared-ingress.mjs')).href
  )
  const ingressServiceMod = await import(
    pathToFileURL(bundle('src/main/assistant/ingress.ts', 'main-ingress.mjs')).href
  )
  const outboxMod = await import(
    pathToFileURL(bundle('src/main/assistant/outbox.ts', 'outbox.mjs')).href
  )
  const outboxBatchMod = await import(
    pathToFileURL(bundle('src/main/assistant/outboxBatch.ts', 'outboxBatch.mjs')).href
  )
  const turnFilterMod = await import(
    pathToFileURL(bundle('src/main/remote/turnFilter.ts', 'turnFilter.mjs')).href
  )
  const triggerRouterMod = await import(
    pathToFileURL(bundle('src/main/assistant/triggerRouter.ts', 'triggerRouter.mjs')).href
  )
  const schedulerCoreMod = await import(
    pathToFileURL(bundle('src/main/assistant/schedulerCore.ts', 'schedulerCore.mjs')).href
  )

  const { normalizeIngressEvent, formatIngressPayloadPreview } = ingressSharedMod
  const { MiraiIngressService } = ingressServiceMod
  const { AssistantOutbox } = outboxMod
  const { isBatchableWakeEntry, getWakePriority, sortResolvedWakeEntries, resolveWakeEntry, buildBatchedWakePrompt } =
    outboxBatchMod
  const { isInternalWorkerCoordinationTurn } = turnFilterMod
  const { TriggerRouter } = triggerRouterMod
  const {
    ScheduleStore,
    ScheduleWebhookServer,
    loadOrCreateIngressToken,
    writeIngressDiscoveryFile
  } = schedulerCoreMod

  // -------------------------------------------------------------------------
  // 1. 共享契约测试
  // -------------------------------------------------------------------------
  const normalized = normalizeIngressEvent({
    source: 'plugin:mir-daxiang',
    eventType: 'im.message',
    title: '新消息',
    priority: 'high'
  })
  assert(normalized.id.startsWith('ing_'), 'normalizeIngressEvent should generate ing_ id')
  assert(normalized.sourceType === 'plugin', 'should infer plugin sourceType from plugin: prefix')
  assert(normalized.replyPolicy === 'auto', 'default replyPolicy should be auto')
  assert(normalized.hopCount === 0, 'default hopCount should be 0')

  const longText = 'x'.repeat(2500)
  const preview = formatIngressPayloadPreview(longText, 1200)
  assert(preview.length < 1300 && preview.includes('已截断'), 'formatIngressPayloadPreview should truncate long text')

  // -------------------------------------------------------------------------
  // 2. MiraiIngressService：校验、防循环、超长落盘、去重、限流
  // -------------------------------------------------------------------------
  const stateDir = join(workDir, 'state')
  const cacheDir = join(workDir, 'ingress-cache')
  const outbox = new AssistantOutbox(stateDir)
  let pumpCalls = 0
  const router = new TriggerRouter({
    rules: {
      dedupeTtlMs: 0,
      rateLimit: { windowMs: 60_000, maxEvents: 5 }
    }
  })
  const service = new MiraiIngressService({
    getOutbox: () => outbox,
    pumpOutbox: () => {
      pumpCalls += 1
    },
    router,
    cacheDir
  })

  // 2.1 缺少必填字段
  const invalidRes = await service.ingest({ source: 'plugin:test' })
  assert(invalidRes.ok === false && invalidRes.decision === 'invalid' && invalidRes.statusCode === 400, 'should reject missing required fields')

  // 2.2 hopCount >= 2 防循环拦截
  const loopRes = await service.ingest({
    source: 'plugin:mir-daxiang',
    eventType: 'im.message',
    title: '循环消息',
    hopCount: 2
  })
  assert(loopRes.ok === true && loopRes.accepted === false && loopRes.decision === 'loop_blocked', 'should block hopCount >= 2')

  // 2.3 超长 Payload 落盘保护
  const hugePayload = { items: Array.from({ length: 200 }, (_, i) => ({ idx: i, text: 'hello-mirai-ingress' })) }
  const bigRes = await service.ingest({
    id: 'ing_big_payload',
    source: 'plugin:mir-mail',
    eventType: 'mail.received',
    title: '超长邮件正文的测试',
    payload: hugePayload,
    priority: 'urgent',
    dedupeKey: 'mail:big-1'
  })
  assert(bigRes.ok === true && bigRes.accepted === true && bigRes.decision === 'enqueued', 'big payload should enqueue')
  assert(pumpCalls === 1, 'should trigger pumpOutbox')
  const spillFile = join(cacheDir, 'ing_big_payload.json')
  assert(existsSync(spillFile), 'huge payload should spill to cache file')
  const enqueuedBig = outbox.all().find((e) => e.id === bigRes.outboxId)
  assert(enqueuedBig && String(enqueuedBig.payload.text).includes(spillFile), 'prompt should reference spill file path')
  assert(String(enqueuedBig.payload.text).includes('BEGIN EXTERNAL INGRESS DATA'), 'prompt should isolate untrusted data')
  assert(String(enqueuedBig.payload.text).includes('__SILENT__'), 'prompt should include __SILENT__ instruction')

  // 2.4 Outbox dedupeKey 幂等去重
  const dupRes = await service.ingest({
    source: 'plugin:mir-mail',
    eventType: 'mail.received',
    title: '超长邮件正文的测试',
    payload: hugePayload,
    dedupeKey: 'mail:big-1'
  })
  assert(dupRes.ok === true && dupRes.accepted === false && dupRes.decision === 'deduplicated', 'duplicate dedupeKey should deduplicate')

  // 2.5 限流测试（maxEvents=5，发 5 次 custom 桶成功，第 6 次触发 429）
  for (let i = 0; i < 5; i += 1) {
    const okRes = await service.ingest({
      source: 'mcp:github',
      eventType: 'pr.opened',
      title: `PR #${i}`,
      dedupeKey: `pr-${i}`
    })
    assert(okRes.accepted === true, `event ${i} before rate limit should pass`)
  }
  const rateLimitedRes = await service.ingest({
    source: 'mcp:github',
    eventType: 'pr.opened',
    title: 'PR #overflow',
    dedupeKey: 'pr-overflow'
  })
  assert(rateLimitedRes.ok === false && rateLimitedRes.decision === 'rate_limited' && rateLimitedRes.statusCode === 429, 'should rate limit at 429')

  // -------------------------------------------------------------------------
  // 3. Outbox 批合并与优先级排序
  // -------------------------------------------------------------------------
  const batchOutbox = new AssistantOutbox(join(workDir, 'batch-state'))
  const pLow = batchOutbox.enqueue({
    kind: 'ingress_event',
    dedupeKey: 'b-low',
    payload: { source: 'plugin:mail', eventType: 'mail', title: '低优邮件', priority: 'low', priorityScore: 85, text: 'low-body' }
  }).entry
  const pNormal = batchOutbox.enqueue({
    kind: 'ingress_event',
    dedupeKey: 'b-normal',
    payload: { source: 'plugin:daxiang', eventType: 'im', title: '普通消息', priority: 'normal', priorityScore: 65, text: 'normal-body' }
  }).entry
  const pHigh = batchOutbox.enqueue({
    kind: 'ingress_event',
    dedupeKey: 'b-high',
    payload: { source: 'plugin:daxiang', eventType: 'im', title: '高优消息', priority: 'high', priorityScore: 35, text: 'high-body' }
  }).entry
  const pUrgent = batchOutbox.enqueue({
    kind: 'ingress_event',
    dedupeKey: 'b-urgent',
    payload: { source: 'webhook:alert', eventType: 'alert', title: '紧急告警', priority: 'urgent', priorityScore: 15, text: 'urgent-body' }
  }).entry

  assert(isBatchableWakeEntry(pLow) === true, 'ingress_event should be batchable')
  assert(getWakePriority(pUrgent) === 15 && getWakePriority(pHigh) === 35 && getWakePriority(pNormal) === 65 && getWakePriority(pLow) === 85, 'priorities should map to 15/35/65/85')

  const fakeStore = { getTask: () => undefined, queueTokenFor: () => undefined }
  const resolvedList = [pLow, pNormal, pHigh, pUrgent].map((e) => resolveWakeEntry(e, fakeStore)).filter(Boolean)
  const sorted = sortResolvedWakeEntries(resolvedList)
  assert(sorted[0].entry.id === pUrgent.id && sorted[1].entry.id === pHigh.id && sorted[2].entry.id === pNormal.id && sorted[3].entry.id === pLow.id, 'should sort urgent -> high -> normal -> low')
  const batchedPrompt = buildBatchedWakePrompt(sorted)
  assert(batchedPrompt.includes('urgent-body') && batchedPrompt.indexOf('urgent-body') < batchedPrompt.indexOf('low-body'), 'batched prompt should place urgent before low')

  // -------------------------------------------------------------------------
  // 4. turnFilter 静默过滤测试
  // -------------------------------------------------------------------------
  assert(
    isInternalWorkerCoordinationTurn(
      { source: 'assistant-wake', wakeKind: 'ingress_event', replyPolicy: 'silent', silent: true },
      { replyText: '正常分析结论' }
    ) === true,
    'replyPolicy=silent without user decision should be muted'
  )
  assert(
    isInternalWorkerCoordinationTurn(
      { source: 'assistant-wake', wakeKind: 'ingress_event', replyPolicy: 'silent', silent: true },
      { hasUserDecision: true, replyText: '需要用户拍板' }
    ) === false,
    'silent ingress with hasUserDecision should not be muted'
  )
  assert(
    isInternalWorkerCoordinationTurn(
      { source: 'assistant-wake', wakeKind: 'ingress_event', replyPolicy: 'auto', silent: true },
      { replyText: '__SILENT__' }
    ) === true,
    'auto ingress with __SILENT__ should be muted'
  )
  assert(
    isInternalWorkerCoordinationTurn(
      { source: 'assistant-wake', wakeKind: 'ingress_event', replyPolicy: 'auto', silent: false },
      { replyText: '这是一条需要汇报给用户的正文' }
    ) === false,
    'auto ingress with real body should pass through'
  )

  // -------------------------------------------------------------------------
  // 5. HTTP POST /hooks/ingress（Token 鉴权、401、200、discovery 0o600）
  // -------------------------------------------------------------------------
  const tokenFile = join(workDir, 'ingress.token')
  const discoveryFile = join(workDir, 'ingress.json')
  const ingressToken = loadOrCreateIngressToken(tokenFile)
  assert(ingressToken.startsWith('mir_in_'), 'ingress token should start with mir_in_')
  assert(loadOrCreateIngressToken(tokenFile) === ingressToken, 'should reuse persisted ingress token')

  const httpOutbox = new AssistantOutbox(join(workDir, 'http-state'))
  const httpRouter = new TriggerRouter({ rules: { dedupeTtlMs: 0, rateLimit: { windowMs: 60_000, maxEvents: 10 } } })
  const httpIngressService = new MiraiIngressService({
    getOutbox: () => httpOutbox,
    pumpOutbox: () => {},
    router: httpRouter,
    cacheDir: join(workDir, 'http-cache')
  })

  const schedStore = new ScheduleStore(join(workDir, 'sched-state'))
  const server = new ScheduleWebhookServer({
    store: schedStore,
    preferredPort: 0,
    ingressToken,
    onTriggerJob: async () => ({ ok: true }),
    onIngress: async (payload) => httpIngressService.ingest(payload)
  })
  const info = await server.start()
  try {
    writeIngressDiscoveryFile(discoveryFile, {
      url: `${info.baseUrl}/hooks/ingress`,
      token: ingressToken,
      pid: process.pid,
      updatedAt: Date.now()
    })
    if (process.platform !== 'win32') {
      const mode = statSync(discoveryFile).mode & 0o777
      assert(mode === 0o600, `ingress.json mode should be 0o600, got ${mode.toString(8)}`)
    }
    const parsedDiscovery = JSON.parse(readFileSync(discoveryFile, 'utf8'))
    assert(parsedDiscovery.token === ingressToken && parsedDiscovery.url.endsWith('/hooks/ingress'), 'discovery json should contain url & token')

    // 5.1 无 Token / 错误 Token → 401
    const unauthResp = await fetch(`${info.baseUrl}/hooks/ingress`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong_token' },
      body: JSON.stringify({ source: 'mcp:test', eventType: 'ping', title: 'hi' })
    })
    assert(unauthResp.status === 401, `expected 401 for bad token, got ${unauthResp.status}`)

    // 5.2 正确 Token → 200 入队
    const okResp = await fetch(`${info.baseUrl}/hooks/ingress`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ingressToken}` },
      body: JSON.stringify({
        source: 'mcp:local-script',
        eventType: 'build.done',
        title: '本地脚本构建完成',
        priority: 'high'
      })
    })
    assert(okResp.status === 200, `expected 200 for valid ingress, got ${okResp.status}`)
    const okJson = await okResp.json()
    assert(okJson.ok === true && okJson.accepted === true && okJson.decision === 'enqueued', 'HTTP ingress should enqueue')
  } finally {
    server.stop()
  }

  console.log('ingress:selftest ALL PASSED')
}

run()
  .catch((err) => {
    console.error(err)
    process.exitCode = 1
  })
  .finally(() => {
    try {
      rmSync(workDir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  })

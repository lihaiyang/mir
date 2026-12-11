#!/usr/bin/env node
/**
 * piEngine 步级指标计算 & 会话统计持久化单测。
 *
 * 运行方式：
 *   node scripts/session-stats-selftest.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSync } from 'esbuild'

const require = createRequire(import.meta.url)

const tempDir = mkdtempSync(join(tmpdir(), 'mir-session-stats-test-'))
const homeDir = join(tempDir, 'home')
process.env.HOME = homeDir

function bundleAndRequire(entryRelative, outName) {
  const outFile = join(tempDir, outName)
  buildSync({
    entryPoints: [join(process.cwd(), entryRelative)],
    outfile: outFile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['electron', '@earendil-works/pi-coding-agent', '@earendil-works/pi-ai']
  })
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(outFile)
}

try {
  const piEngineMod = bundleAndRequire('src/agent/piEngine.ts', 'piEngine.cjs')
  const sessionsMod = bundleAndRequire('src/agent/sessions.ts', 'sessions.cjs')

  const { computeStepMetrics } = piEngineMod
  const { writePersistedSession, readPersistedSession } = sessionsMod

  // 1. 验证 TTFT、streamDuration、genTps、e2eTps、cacheRead/cacheWrite/uncached 与 reasoning 拆分
  const r1 = computeStepMetrics({
    usage: {
      input: 1200,
      cacheRead: 8800,
      cacheWrite: 500,
      output: 300,
      reasoning: 120,
      totalTokens: 10800
    },
    activeStepStartedAt: 1_000_000,
    activeStepFirstTokenAt: 1_000_400,
    msgDurationMs: 2_400,
    kernelContextTokens: 10_500,
    contextWindow: 100_000,
    genIndex: 3,
    turnStepIndex: 2
  })

  assert.equal(r1.inputTokens, 10_500)
  assert.equal(r1.outputTokens, 300)
  assert.equal(r1.contextTokens, 10_500)
  assert.equal(r1.step.genIndex, 3)
  assert.equal(r1.step.turnStepIndex, 2)
  assert.equal(r1.step.uncachedInputTokens, 1200)
  assert.equal(r1.step.cacheReadTokens, 8800)
  assert.equal(r1.step.cacheWriteTokens, 500)
  assert.equal(r1.step.thinkingTokens, 120)
  assert.equal(r1.step.textOrToolTokens, 180)
  assert.equal(r1.step.ttftMs, 400)
  assert.equal(r1.step.streamDurationMs, 2000)
  assert.equal(r1.step.durationMs, 2400)
  assert.equal(r1.step.genTps, 150) // 300 / 2.0s
  assert.equal(r1.step.e2eTps, 125) // 300 / 2.4s
  console.log('PASS  computeStepMetrics: reasoning split + TTFT/stream TPS')

  // 2. 验证缺失 reasoning 与 msgDurationMs 时回退到 nowMs - startedAt，且 textOrToolTokens 为 undefined
  const r2 = computeStepMetrics({
    usage: {
      input: 500,
      cacheRead: 0,
      cacheWrite: 0,
      output: 100
    },
    activeStepStartedAt: 2_000_000,
    activeStepFirstTokenAt: 0,
    nowMs: 2_001_000,
    contextWindow: 64_000,
    genIndex: 1,
    turnStepIndex: 1
  })

  assert.equal(r2.step.durationMs, 1000)
  assert.equal(r2.step.ttftMs, undefined)
  assert.equal(r2.step.streamDurationMs, undefined)
  assert.equal(r2.step.genTps, undefined)
  assert.equal(r2.step.e2eTps, 100)
  assert.equal(r2.step.thinkingTokens, undefined)
  assert.equal(r2.step.textOrToolTokens, undefined)
  console.log('PASS  computeStepMetrics: fallback durationMs and missing reasoning')

  // 3. 验证 PersistedSession.usage 完整落盘与读取恢复
  const sessionId = 'test-stats-session-1'
  writePersistedSession({
    sessionId,
    cwd: '/tmp/demo',
    createdAt: 1000,
    updatedAt: 2000,
    messages: [{ role: 'user', content: 'hello' }],
    config: { model: 'fake-model', thoughtLevel: 'max', mode: 'workspace' },
    usage: {
      inputTokens: 10_500,
      outputTokens: 300,
      contextTokens: 10_500,
      totalCalls: 3,
      totalUncachedInputTokens: 1200,
      totalCacheReadTokens: 8800,
      totalCacheWriteTokens: 500,
      totalThinkingTokens: 120,
      totalTextOrToolTokens: 180,
      turns: 2,
      totalDurationMs: 4200,
      lastStep: r1.step,
      lastTurn: {
        turnIndex: 2,
        startedAt: 1_000_000,
        endedAt: 1_002_400,
        durationMs: 2400,
        modelDurationMs: 2400,
        toolDurationMs: 0,
        toolCount: 0,
        inputTokens: 10_500,
        outputTokens: 300,
        tps: 125,
        stepCount: 2,
        uncachedInputTokens: 1200,
        cacheReadTokens: 8800,
        cacheWriteTokens: 500,
        thinkingTokens: 120,
        textOrToolTokens: 180,
        lastStep: r1.step
      }
    }
  })

  const loaded = readPersistedSession(sessionId)
  assert.ok(loaded, 'loaded persisted session should not be null')
  assert.equal(loaded.usage?.totalCalls, 3)
  assert.equal(loaded.usage?.totalUncachedInputTokens, 1200)
  assert.equal(loaded.usage?.totalCacheReadTokens, 8800)
  assert.equal(loaded.usage?.totalCacheWriteTokens, 500)
  assert.equal(loaded.usage?.totalThinkingTokens, 120)
  assert.equal(loaded.usage?.totalTextOrToolTokens, 180)
  assert.equal(loaded.usage?.turns, 2)
  assert.equal(loaded.usage?.totalDurationMs, 4200)
  assert.equal(loaded.usage?.lastStep?.genIndex, 3)
  assert.equal(loaded.usage?.lastStep?.genTps, 150)
  assert.equal(loaded.usage?.lastTurn?.stepCount, 2)
  assert.equal(loaded.usage?.lastTurn?.lastStep?.turnStepIndex, 2)
  console.log('PASS  PersistedSession.usage roundtrip')
} finally {
  rmSync(tempDir, { recursive: true, force: true })
}

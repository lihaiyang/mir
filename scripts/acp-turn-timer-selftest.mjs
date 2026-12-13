#!/usr/bin/env node
/**
 * acp-turn-timer:selftest — ACP 轮次计时起点回归自测。
 *
 * 覆盖三层，全部在纯 Node 里跑，不启动 Electron：
 *   1. Store 行为层（Vite SSR 加载 src/renderer/src/stores/acp.ts + Pinia）：
 *      - 上一轮已结束（带旧 turnStartedAt / turnEndedAt / turnDurationMs，十几分钟前）后，
 *        新轮次收到 `prompt-start` 且新消息（`user_message_chunk`）晚于 `prompt-start` 到达时：
 *        * `state.currentTurnStartedAt` 必须等于新 `startedAt`，绝不复用旧轮次的 `turnStartedAt`；
 *        * 旧轮次 `user` item 的 `turnStartedAt` / `turnEndedAt` / `turnDurationMs` 不被新轮次覆盖；
 *        * 紧接着到达的 `user_message_chunk` 继承当前轮次 `currentTurnStartedAt`；
 *        * 若是本轮刚发出尚未结束的 `user` item（无 `turnEndedAt`/`turnDurationMs`，且在 15s 等待窗口内），
 *          `prompt-start` 正常复用其 `turnStartedAt`；
 *        * `prompt-end` 时 `currentTurnStartedAt` 被清空，不会跨轮次残留。
 *   2. UI 保护层（AcpChatTab.vue）：
 *      - 验证计算 `turnStartTime` 时存在 `triggerAt - activeTurnStart > 5_000` 保护逻辑，
 *        防止异常残留的 `activeTurnStart` 把新轮次拉回过去。
 *
 * 运行：node scripts/acp-turn-timer-selftest.mjs
 */
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'
import { createPinia, setActivePinia } from 'pinia'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const failures = []

function check(name, ok, detail = '') {
  if (ok) {
    console.log(`  ✓ ${name}`)
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`)
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

async function testStoreTurnTimer(load) {
  // 模拟最小 window.electronAPI 以供 store 内部辅助逻辑引用
  globalThis.window = {
    electronAPI: {
      acpSaveChatItems: async () => {},
      acpReadChatItems: async () => null,
      acpSubmitInput: async () => ({ inputId: 'mock', disposition: 'started' }),
      onAcpEvent: () => () => {},
      onAcpAgentMonitor: () => () => {}
    }
  }

  const { useAcpStore } = await load('/src/renderer/src/stores/acp.ts')
  setActivePinia(createPinia())
  const store = useAcpStore()

  const sessionId = 'test-session-timer'
  const oldStart = Date.now() - 1200_000 // 20 分钟前
  const oldEnd = oldStart + 3_500

  store.sessions[sessionId] = {
    session: {
      sessionId,
      agentId: 'mir-harness',
      agentName: 'Mir',
      cwd: '/tmp',
      createdAt: oldStart,
      updatedAt: oldEnd,
      status: 'idle',
      supportsLoad: false,
      supportsResume: false
    },
    items: [
      {
        kind: 'user',
        id: 'old-user-1',
        at: oldStart,
        text: '[QQ] 上一轮问题',
        turnStartedAt: oldStart,
        turnEndedAt: oldEnd,
        turnDurationMs: 3_500
      },
      {
        kind: 'agent',
        id: 'old-agent-1',
        at: oldStart + 500,
        endedAt: oldEnd,
        durationMs: 3_000,
        text: '上一轮回答',
        streaming: false
      }
    ],
    pendingPermissions: [],
    promptInFlight: false,
    queuedInputs: 0,
    queuedItems: [],
    loading: false,
    metrics: {
      turns: 1,
      totalDurationMs: 3_500,
      totalModelDurationMs: 3_500,
      totalToolDurationMs: 0,
      totalToolCount: 0,
      totalInputTokens: 100,
      totalOutputTokens: 50
    }
  }

  // 场景 A：上一轮已结束后，远程消息触发 prompt-start，且 user_message_chunk 晚于 prompt-start 到达
  const beforeStart = Date.now()
  store.handleEvent({
    type: 'prompt-start',
    sessionId,
    source: 'remote'
  })
  const afterStart = Date.now()

  const state = store.sessions[sessionId]
  check(
    '新轮次 prompt-start 不复用已结束旧轮次的 turnStartedAt',
    typeof state.currentTurnStartedAt === 'number' &&
      state.currentTurnStartedAt >= beforeStart &&
      state.currentTurnStartedAt <= afterStart &&
      state.currentTurnStartedAt > oldStart + 1_000_000,
    `currentTurnStartedAt=${state.currentTurnStartedAt}, oldStart=${oldStart}`
  )
  check(
    '旧轮次 user item 的 turnStartedAt / turnEndedAt / turnDurationMs 不被新轮次篡改',
    state.items[0].turnStartedAt === oldStart &&
      state.items[0].turnEndedAt === oldEnd &&
      state.items[0].turnDurationMs === 3_500
  )

  const newTurnStartedAt = state.currentTurnStartedAt
  // 紧接着 user_message_chunk 到达
  store.handleEvent({
    type: 'session-update',
    sessionId,
    update: {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: '[QQ] 新一轮消息' }
    }
  })

  const newUserItem = state.items[state.items.length - 1]
  check(
    '晚到的 user_message_chunk 关联到新轮次的 turnStartedAt',
    newUserItem?.kind === 'user' &&
      newUserItem.text === '[QQ] 新一轮消息' &&
      newUserItem.turnStartedAt === newTurnStartedAt &&
      newUserItem.at === newTurnStartedAt,
    `newUserItem=${JSON.stringify(newUserItem)}`
  )

  // prompt-end 清理 currentTurnStartedAt
  store.handleEvent({
    type: 'prompt-end',
    sessionId,
    stopReason: 'end_turn'
  })
  check(
    'prompt-end 后 currentTurnStartedAt 被清理为 undefined',
    state.currentTurnStartedAt === undefined && state.promptInFlight === false
  )

  // 场景 B：桌面端刚发出处于等待窗口内的未结束 user item，prompt-start 应复用其 turnStartedAt
  const pendingSentAt = Date.now() - 800
  state.items.push({
    kind: 'user',
    id: 'pending-user-2',
    at: pendingSentAt,
    text: '桌面端新消息',
    delivery: 'pending',
    turnStartedAt: pendingSentAt
  })
  store.handleEvent({
    type: 'prompt-start',
    sessionId,
    source: 'user'
  })
  check(
    '同一未结束轮次的 pending user item 正常复用其 turnStartedAt',
    state.currentTurnStartedAt === pendingSentAt,
    `currentTurnStartedAt=${state.currentTurnStartedAt}, pendingSentAt=${pendingSentAt}`
  )
  store.handleEvent({
    type: 'prompt-end',
    sessionId,
    stopReason: 'end_turn'
  })
}

function testSourceGuards() {
  const acpChatTabSrc = readFileSync(join(ROOT, 'src/renderer/src/components/center/AcpChatTab.vue'), 'utf8')
  check(
    'AcpChatTab.vue turnStartTime 包含 triggerAt - activeTurnStart > 5_000 保护',
    /triggerAt - activeTurnStart > 5_000\s*\?\s*triggerAt\s*:\s*Math\.min\(triggerAt, activeTurnStart\)/.test(
      acpChatTabSrc
    )
  )
}

async function main() {
  const server = await createServer({
    root: ROOT,
    configFile: false,
    appType: 'custom',
    logLevel: 'error',
    plugins: [vue()],
    resolve: {
      alias: {
        '@': join(ROOT, 'src/renderer/src'),
        '@shared': join(ROOT, 'src/shared')
      }
    },
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, watch: null, hmr: false }
  })

  const load = (id) => server.ssrLoadModule(id)

  try {
    console.log('acp-turn-timer:selftest')
    console.log('\n[1/2] Store 行为层 — stores/acp.ts')
    await testStoreTurnTimer(load)
    console.log('\n[2/2] UI 保护层 — AcpChatTab.vue')
    testSourceGuards()
  } finally {
    await server.close()
  }

  console.log('')
  if (failures.length > 0) {
    console.error(`失败 (${failures.length}):\n- ${failures.join('\n- ')}`)
    process.exit(1)
  }
  console.log('全部通过！')
  process.exit(0)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})

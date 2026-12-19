#!/usr/bin/env node
/**
 * 插件安装队列自测（纯 Node，不启动 Electron）。
 *
 * 覆盖场景：
 *   1. 源码锚定：PluginManager.vue 不再有全局 installingId 静默拦截（`if (installingId.value) return`），
 *      5 处安装按钮的 disabled 都是 per-plugin 状态判断，四个安装入口共用同一个队列；
 *      src/main/plugins.ts 里所有 `plugins` 状态读-改-写都在 withPluginStateLock 内，
 *      git 临时目录名带随机后缀，同 id 并发安装有 in-flight 保护。
 *   2. 行为断言（注入 installer，直接单测 src/renderer/src/utils/pluginInstallQueue.ts）：
 *      连点 A、B → A 立刻 installing、B 为 queued → A 完成后 B 才开始；调用顺序 [A, B] 且最大并发度恒为 1。
 *   3. 幂等：A 安装中再点 A（及 B 排队中再点 B）不入队、不产生第二次调用。
 *   4. 失败不阻塞：A 抛错后 onError 触发一次，B 仍被执行，队列清空后状态复位。
 *   5. 变异自证：
 *      5a 把泵里的 `await item.task()` 去掉 → 并发度断言必须变红；
 *      5b 把入队去重改成「泵忙就 early-return」→ 「B 必须排队并被调用」断言必须变红。
 *   6. 主进程写锁（stub-electron 打包 src/main/plugins.ts）：并发两次读-改-写 plugins 状态不丢条目；
 *      对照（不加锁）必须丢条目，证明该断言有效。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-plugin-install-queue-selftest-'))
const require = createRequire(import.meta.url)
const esbuild = join(root, 'node_modules/.bin/esbuild')

let passed = 0
let failed = 0

function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`  PASS  ${name}`)
  } else {
    failed++
    console.error(`  FAIL  ${name}${detail ? ` -> ${detail}` : ''}`)
  }
}

function bundleTs(entry, outFile, extraArgs = []) {
  execFileSync(
    esbuild,
    [entry, '--bundle', '--platform=node', '--format=cjs', `--outfile=${outFile}`, '--log-level=warning', ...extraArgs],
    { cwd: root, stdio: 'pipe' }
  )
  return require(outFile)
}

function deferred() {
  let resolveFn
  let rejectFn
  const promise = new Promise((res, rej) => {
    resolveFn = res
    rejectFn = rej
  })
  return { promise, resolve: resolveFn, reject: rejectFn }
}

const tick = () => new Promise((r) => setImmediate(r))

/** 连点 A、B 的标准场景：返回观测到的顺序 / 并发度 / 状态轨迹。 */
async function runConcurrencyScenario(queue, deferredPair) {
  const calls = []
  let active = 0
  let maxConcurrent = 0
  const trace = []

  const dA = deferredPair ? deferredPair[0] : deferred()
  const dB = deferredPair ? deferredPair[1] : deferred()

  const acceptedA = queue.enqueue('A', async () => {
    calls.push('A')
    active++
    maxConcurrent = Math.max(maxConcurrent, active)
    await dA.promise
    active--
  })
  trace.push(['after-enqueue-A', queue.stateOf('A'), queue.stateOf('B')])
  const acceptedB = queue.enqueue('B', async () => {
    calls.push('B')
    active++
    maxConcurrent = Math.max(maxConcurrent, active)
    await dB.promise
    active--
  })
  trace.push(['after-enqueue-B', queue.stateOf('A'), queue.stateOf('B')])

  dA.resolve()
  await tick()
  trace.push(['after-A-resolve', queue.stateOf('A'), queue.stateOf('B')])
  dB.resolve()
  await queue.whenIdle()
  trace.push(['after-idle', queue.stateOf('A'), queue.stateOf('B')])

  return { acceptedA, acceptedB, calls, maxConcurrent, trace }
}

async function main() {
  const unhandledRejections = []
  process.on('unhandledRejection', (reason) => unhandledRejections.push(String(reason)))

  // ---------- 1. 源码锚定 ----------
  const vueSrc = readFileSync(join(root, 'src/renderer/src/components/PluginManager.vue'), 'utf8')
  const queueSrc = readFileSync(join(root, 'src/renderer/src/utils/pluginInstallQueue.ts'), 'utf8')
  const mainSrc = readFileSync(join(root, 'src/main/plugins.ts'), 'utf8')

  check('1a PluginManager.vue 不再有全局 installingId 静默拦截', !/if\s*\(\s*installingId\.value\s*\)\s*return/.test(vueSrc) && !/\binstallingId\b/.test(vueSrc))
  const perPluginDisabled = (vueSrc.match(/:disabled="isEntryInstallBusy\(entry\.id\)"/g) || []).length
  check('1b 5 处安装按钮 disabled 均为 per-plugin 状态判断', perPluginDisabled === 5, `count=${perPluginDisabled}`)
  check(
    '1c PluginManager.vue 使用统一安装队列',
    vueSrc.includes('createPluginInstallQueue') && (vueSrc.match(/installQueue\.enqueue\(/g) || []).length >= 4,
    `enqueue=${(vueSrc.match(/installQueue\.enqueue\(/g) || []).length}`
  )
  check('1d 队列模块含 await item.task() 串行点与幂等去重', /await item\.task\(\)/.test(queueSrc) && /hasOwnProperty\.call\(states, id\)/.test(queueSrc))
  check(
    '1d-2 onError 调用被 try/catch 包裹（不打断 pump）',
    /try \{\s*options\.onError\?\.\(item\.id, error\)/.test(queueSrc)
  )
  check(
    '1d-3 反馈合并纯函数存在且 PluginManager.vue 已接入',
    /export function applyInstallFeedback\(/.test(queueSrc) && /applyInstallFeedback\(/.test(vueSrc)
  )
  const lockSites = (mainSrc.match(/await withPluginStateLock\(/g) || []).length
  check('1e plugins.ts 所有 plugins 状态读-改-写都进写锁（≥5 处）', lockSites >= 5, `count=${lockSites}`)
  check('1f git 临时目录名带随机后缀', /mir-plugin-git-\$\{Date\.now\(\)\}-\$\{randomBytes\(/.test(mainSrc))
  check(
    '1g 同 plugin id 并发安装有 in-flight 保护（dir + git 两个入口）',
    (mainSrc.match(/if \(!beginPluginInstall\(manifest\.id\)\)/g) || []).length === 2
  )

  // ---------- 2. 行为断言 ----------
  const queueModule = bundleTs(
    join(root, 'src/renderer/src/utils/pluginInstallQueue.ts'),
    join(work, 'queue.cjs')
  )

  {
    const stateEmits = []
    const q = queueModule.createPluginInstallQueue({
      onStateChange: (s) => stateEmits.push(s)
    })
    const res = await runConcurrencyScenario(q)
    check('2a 连点 A、B：A 立刻 installing', res.acceptedA === true && res.trace[0][1] === 'installing', JSON.stringify(res.trace[0]))
    check('2b 连点 A、B：B 立刻 queued 且等待数为 1', res.trace[1][2] === 'queued' && res.trace[1][1] === 'installing', JSON.stringify(res.trace[1]))
    check('2c A 完成后 B 才开始（B 转 installing）', res.trace[2][2] === 'installing' && res.trace[2][1] === null, JSON.stringify(res.trace[2]))
    check('2d 安装顺序为 [A, B] 且最大并发度恒为 1', JSON.stringify(res.calls) === '["A","B"]' && res.maxConcurrent === 1, `calls=${JSON.stringify(res.calls)} max=${res.maxConcurrent}`)
    check('2e 队列清空后状态复位', JSON.stringify(res.trace[3].slice(1)) === '[null,null]' && Object.keys(q.states()).length === 0, JSON.stringify(res.trace[3]))
    check('2f onStateChange 有发射且最后回到空表', stateEmits.length >= 4 && Object.keys(stateEmits[stateEmits.length - 1]).length === 0)
  }

  // ---------- 3. 幂等 ----------
  {
    const q = queueModule.createPluginInstallQueue()
    const dA = deferred()
    let callsA = 0
    let callsB = 0
    q.enqueue('A', async () => {
      callsA++
      await dA.promise
    })
    const dupA = q.enqueue('A', async () => {
      callsA += 100
    })
    const acceptedB = q.enqueue('B', async () => {
      callsB++
    })
    const dupB = q.enqueue('B', async () => {
      callsB += 100
    })
    check('3a 同 id 重复入队被拒绝（返回 false）', dupA === false && dupB === false && acceptedB === true)
    check('3b 队列长度不增长（仅 B 在等待）', q.queuedCount() === 1, `queued=${q.queuedCount()}`)
    dA.resolve()
    await q.whenIdle()
    check('3c 不产生第二次调用', callsA === 1 && callsB === 1, `callsA=${callsA} callsB=${callsB}`)
  }

  // ---------- 4. 失败不阻塞 ----------
  {
    const errors = []
    const calls = []
    const q = queueModule.createPluginInstallQueue({
      onError: (id, err) => errors.push([id, String((err && err.message) || err)])
    })
    q.enqueue('A', async () => {
      calls.push('A')
      throw new Error('boom')
    })
    q.enqueue('B', async () => {
      calls.push('B')
    })
    await q.whenIdle()
    check('4a 失败后 B 仍被执行', JSON.stringify(calls) === '["A","B"]', JSON.stringify(calls))
    check('4b onError 恰好触发一次且带上 A 的错误', errors.length === 1 && errors[0][0] === 'A' && errors[0][1].includes('boom'), JSON.stringify(errors))
    check('4c 全部结束后状态复位', Object.keys(q.states()).length === 0)
  }

  // ---------- 4b. onError 自身抛错不卡死队列 ----------
  {
    const q = queueModule.createPluginInstallQueue({
      onError: () => {
        throw new Error('onError-boom')
      }
    })
    const calls = []
    q.enqueue('A', async () => {
      calls.push('A')
      throw new Error('task-boom')
    })
    q.enqueue('B', async () => {
      calls.push('B')
    })
    q.enqueue('C', async () => {
      calls.push('C')
    })
    await q.whenIdle()
    await tick()
    check('4d onError 自身抛错后队列仍执行完后续任务', JSON.stringify(calls) === '["A","B","C"]', JSON.stringify(calls))
    check(
      '4e onError 抛错后状态清空、whenIdle 正常 resolve、无 unhandledRejection',
      Object.keys(q.states()).length === 0 && q.queuedCount() === 0 && unhandledRejections.length === 0,
      `states=${JSON.stringify(q.states())} unhandled=${JSON.stringify(unhandledRejections)}`
    )
  }

  // ---------- 4c. 同批排队反馈合并：A 失败不被 B 成功静默覆盖 ----------
  {
    const { applyInstallFeedback } = queueModule
    const failed = applyInstallFeedback(
      { message: null, failures: [] },
      { success: false, text: '安装 A 失败' }
    )
    check(
      '4f 失败：展示失败并记入失败列表',
      failed.message.success === false && failed.message.text === '安装 A 失败' && failed.failures.length === 1,
      JSON.stringify(failed)
    )
    const merged = applyInstallFeedback(failed, { success: true, text: '已安装 B' })
    check(
      '4g 紧随的成功合并展示失败信息',
      merged.message.success === true && merged.message.text === '已安装 B；✗ 安装 A 失败',
      JSON.stringify(merged)
    )
    const mergedAgain = applyInstallFeedback(merged, { success: true, text: '已安装 C' })
    check(
      '4h 失败列表保留至成功提示被消费（后续成功仍带出）',
      mergedAgain.message.text === '已安装 C；✗ 安装 A 失败',
      JSON.stringify(mergedAgain)
    )
    const dedup = applyInstallFeedback(failed, { success: false, text: '安装 A 失败' })
    check('4i 同一失败文案不重复累积', dedup.failures.length === 1, JSON.stringify(dedup.failures))
    const clean = applyInstallFeedback({ message: null, failures: [] }, { success: true, text: '已安装 D' })
    check(
      '4j 无遗留失败时文案不变',
      clean.message.success === true && clean.message.text === '已安装 D' && clean.failures.length === 0,
      JSON.stringify(clean)
    )
  }

  // ---------- 5. 变异自证 ----------
  {
    // 5a 去掉 await：并发度断言必须变红
    const mutA = queueSrc.replace('await item.task()', 'item.task()')
    check('5a-0 变异 1 生效（去掉 await）', mutA !== queueSrc)
    const mutAFile = join(work, 'queue-mut-no-await.ts')
    writeFileSync(mutAFile, mutA)
    const mutQueueA = bundleTs(mutAFile, join(work, 'queue-mut-a.cjs'))
    const qA = mutQueueA.createPluginInstallQueue()
    const resA = await runConcurrencyScenario(qA)
    check('5a 变异后最大并发度 > 1（证明 2d 断言有效）', resA.maxConcurrent > 1, `max=${resA.maxConcurrent}`)

    // 5b 入队改成「泵忙就 early-return」：B 被吞掉，2b/2d 断言必须变红
    const mutB = queueSrc.replace(
      'if (Object.prototype.hasOwnProperty.call(states, id)) return false',
      'if (pumping) return false'
    )
    check('5b-0 变异 2 生效（入队 early-return）', mutB !== queueSrc)
    const mutBFile = join(work, 'queue-mut-early-return.ts')
    writeFileSync(mutBFile, mutB)
    const mutQueueB = bundleTs(mutBFile, join(work, 'queue-mut-b.cjs'))
    const qB = mutQueueB.createPluginInstallQueue()
    const resB = await runConcurrencyScenario(qB)
    check(
      '5b 变异后 B 入队被吞（证明 2b/2d 断言有效）',
      resB.acceptedB === false && JSON.stringify(resB.calls) === '["A"]',
      `acceptedB=${resB.acceptedB} calls=${JSON.stringify(resB.calls)}`
    )
  }

  // ---------- 6. 主进程写锁（stub-electron） ----------
  {
    const stubPath = join(work, 'stub-electron.cjs')
    writeFileSync(
      stubPath,
      `const { mkdtempSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const userData = mkdtempSync(join(tmpdir(), 'mir-plugin-queue-ud-'))
const noop = () => {}
const app = {
  getName: () => 'mir-selftest',
  getVersion: () => '0.0.0-selftest',
  getAppPath: () => process.cwd(),
  getPath: (n) => (n === 'userData' ? userData : join(userData, n)),
  on: noop,
  whenReady: () => Promise.resolve()
}
module.exports = {
  app,
  BrowserWindow: class {
    static getFocusedWindow() { return null }
    static getAllWindows() { return [] }
  },
  ipcMain: { handle: noop, on: noop, removeHandler: noop, removeAllListeners: noop },
  protocol: { handle: noop, registerSchemesAsPrivileged: noop },
  shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: noop },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showSaveDialog: async () => ({ canceled: true }),
    showMessageBox: async () => ({ response: 0 })
  },
  webContents: { getAllWebContents: () => [], fromId: () => undefined },
  net: { fetch: async () => ({ ok: false, status: 0, json: async () => ({}) }) },
  Notification: class { static isSupported() { return false } show() {} on() {} },
  session: {
    defaultSession: { webRequest: { onBeforeRequest: noop } },
    fromPartition: () => ({ webRequest: { onBeforeRequest: noop }, cookies: { get: async () => [] } })
  }
}
`
    )
    const entryPath = join(work, 'lock-entry.ts')
    writeFileSync(
      entryPath,
      `export { withPluginStateLock } from ${JSON.stringify(join(root, 'src/main/plugins.ts'))}\nexport { getStore } from ${JSON.stringify(join(root, 'src/main/store.ts'))}\n`
    )
    const outFile = join(work, 'lock-bundle.cjs')
    const { withPluginStateLock, getStore } = bundleTs(entryPath, outFile, [
      `--alias:electron=${stubPath}`,
      `--alias:@shared=${join(root, 'src/shared')}`
    ])
    const store = getStore()

    async function simulate(useLock) {
      store.set('plugins', {})
      const order = []
      const write = (id, delay) => {
        const apply = () =>
          new Promise((resolvePromise) => {
            const state = store.get('plugins') ?? {}
            order.push(`start-${id}`)
            setTimeout(() => {
              state[id] = { enabled: true }
              store.set('plugins', state)
              order.push(`end-${id}`)
              resolvePromise()
            }, delay)
          })
        return useLock ? withPluginStateLock(apply) : apply()
      }
      await Promise.all([write('plugin-a', 40), write('plugin-b', 5)])
      return { state: store.get('plugins') ?? {}, order }
    }

    const locked = await simulate(true)
    check(
      '6a 加锁后并发读-改-写不丢条目（a、b 都在）',
      Boolean(locked.state['plugin-a'] && locked.state['plugin-b']),
      JSON.stringify(locked.state)
    )
    check(
      '6b 加锁后临界区严格串行（a 先拿到锁并跑完，b 才开始）',
      JSON.stringify(locked.order) === '["start-plugin-a","end-plugin-a","start-plugin-b","end-plugin-b"]',
      JSON.stringify(locked.order)
    )
    const unlocked = await simulate(false)
    check(
      '6c 对照：不加锁必然丢条目（证明 6a 断言有效）',
      !unlocked.state['plugin-b'] && Boolean(unlocked.state['plugin-a']),
      JSON.stringify(unlocked.state)
    )
    let threw = false
    try {
      await withPluginStateLock(() => {
        throw new Error('expected')
      })
    } catch {
      threw = true
    }
    let after = false
    await withPluginStateLock(() => {
      after = true
    })
    check('6d 临界区抛错后锁仍可用', threw && after)
  }
}

main()
  .catch((err) => {
    failed++
    console.error('  FAIL  未捕获异常:', err && err.stack ? err.stack : err)
  })
  .finally(() => {
    try {
      rmSync(work, { recursive: true, force: true })
    } catch {}
    console.log(`\nplugin-install-queue-selftest: ${passed} passed, ${failed} failed`)
    process.exit(failed > 0 ? 1 : 0)
  })

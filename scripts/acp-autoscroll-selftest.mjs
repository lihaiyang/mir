#!/usr/bin/env node
/**
 * acp-autoscroll:selftest — 「流式输出不再抢占用户滚动」回归自测。
 *
 * 两层，全部在纯 Node 里跑，不启动 Electron（不抢焦点、不碰用户正在运行的实例）：
 *   1. 纯函数层（esbuild 打包 src/renderer/src/utils/chatAutoScroll.ts）：
 *      - userWheelUp / userTouchDrag 立即脱离跟随（autoFollow=false, showJump=true），不设阈值；
 *      - autoFollow=false 时 contentGrow 不产生滚动动作；
 *      - 程序化写入（programmaticWrite）之后的 scroll 事件是自触发，**不改变** autoFollow
 *        （「写完 scrollTop 又把自己判成用户在底部」的自锁回归用例）；
 *      - 只有「距底 <= REATTACH_PX 且没有继续远离底部」的用户 scroll 才恢复 autoFollow=true；
 *      - 用户刚上滚 10px（wheel 已脱离）时那条 scroll 事件不得把跟随吸附回来；
 *      - userPointerDrag 只在窗口内抑制跟随，不改 autoFollow；
 *      - userIntentUntil 窗口内 contentGrow 不滚，过期后恢复；
 *      - expandingHistory 期间 contentGrow 不滚；
 *      - sessionSwitch / sendOwnMessage / clickJumpLatest 复位 autoFollow=true、showJump=false
 *        并要求调用方滚一次（action='scroll'）；
 *      - 未读清零口径 isStickToBottom 仍是旧阈值（距底 < 80px）。
 *   2. 源码守卫层（读 AcpChatTab.vue）：
 *      - 存在 wheel / touchmove / pointerdown 的 passive 监听（addEventListener('wheel', ...）；
 *      - 存在程序化写入标记（markProgrammaticWrite → programmaticWrite 事件）；
 *      - 所有跟随路径走 maybeFollow()，**不存在** `if (stick.value) scrollToBottom()` /
 *        `if (!expandingHistory && stick.value) scrollToBottom()` 这类无条件跟随写法；
 *      - 不再保留旧的 80px 吸底常量 STICK_THRESHOLD_PX。
 *
 * 运行：node scripts/acp-autoscroll-selftest.mjs（或 npm run acp-autoscroll:selftest）
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-acp-autoscroll-selftest-'))
const require = createRequire(import.meta.url)
const esbuild = join(root, 'node_modules/.bin/esbuild')

let passed = 0
let failed = 0

function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (err) {
    failed++
    console.error(`  FAIL  ${name} -> ${err?.message || err}`)
  }
}

function bundle(entry, outFile) {
  execFileSync(
    esbuild,
    [join(root, entry), '--bundle', '--platform=node', '--format=cjs', `--outfile=${outFile}`],
    { cwd: root, stdio: 'pipe' }
  )
  return require(outFile)
}

function main() {
  const mod = bundle(
    'src/renderer/src/utils/chatAutoScroll.ts',
    join(work, 'chatAutoScroll.cjs')
  )
  const {
    REATTACH_PX,
    PROGRAMMATIC_WINDOW_MS,
    USER_INTENT_WINDOW_MS,
    STICK_UNREAD_PX,
    createAutoScrollState,
    reduceAutoScroll,
    shouldAutoFollow,
    isStickToBottom,
    isScrollable
  } = mod

  /** 小工具：连续派发事件，返回最后一次的状态与动作 */
  const run = (events, initial) => {
    let state = initial ?? createAutoScrollState()
    let action = 'none'
    for (const evt of events) {
      const t = reduceAutoScroll(state, evt)
      state = t.state
      action = t.action
    }
    return { state, action }
  }

  console.log('\n[1] 常量口径')
  check('REATTACH_PX 在 24~48 之间', () => {
    assert.equal(typeof REATTACH_PX, 'number')
    assert.ok(REATTACH_PX >= 24 && REATTACH_PX <= 48, `REATTACH_PX=${REATTACH_PX}`)
  })
  check('未读清零阈值仍是旧的 80px（不回归）', () => {
    assert.equal(STICK_UNREAD_PX, 80)
  })
  check('初始状态：跟随中、不显示回到底部按钮', () => {
    const s = createAutoScrollState()
    assert.equal(s.autoFollow, true)
    assert.equal(s.showJump, false)
    assert.equal(s.programmaticUntil, 0)
    assert.equal(s.userIntentUntil, 0)
  })

  console.log('\n[2] 用户上滚意图立即脱离（不设阈值）')
  check('userWheelUp → autoFollow=false、showJump=true、进入用户意图窗口', () => {
    const { state, action } = run([{ type: 'userWheelUp', now: 1000 }])
    assert.equal(state.autoFollow, false)
    assert.equal(state.showJump, true)
    assert.equal(action, 'none')
    assert.equal(state.userIntentUntil, 1000 + USER_INTENT_WINDOW_MS)
  })
  check('userTouchDrag → 同样立即脱离', () => {
    const { state } = run([{ type: 'userTouchDrag', now: 1000 }])
    assert.equal(state.autoFollow, false)
    assert.equal(state.showJump, true)
  })
  check('userWheelUp 后哪怕只滚 10px，紧随其后的 scroll 也不得把它吸附回来', () => {
    const { state } = run([
      { type: 'userWheelUp', now: 1000 },
      { type: 'scroll', now: 1001, distance: 10 }
    ])
    assert.equal(state.autoFollow, false, '10px 的上滚不能被 REATTACH_PX 吸附回来')
    assert.equal(state.showJump, true)
  })

  console.log('\n[3] 脱离后流式内容增长不产生滚动动作')
  check('autoFollow=false 时 contentGrow → action=none（不碰 scrollTop）', () => {
    const { state, action } = run([
      { type: 'userWheelUp', now: 1000 },
      { type: 'scroll', now: 1001, distance: 300 },
      { type: 'contentGrow', now: 2000 }
    ])
    assert.equal(state.autoFollow, false)
    assert.equal(action, 'none')
  })
  check('autoFollow=false 时即使过了用户意图窗口也不跟随', () => {
    const { action } = run([
      { type: 'userWheelUp', now: 1000 },
      { type: 'scroll', now: 1001, distance: 300 },
      { type: 'contentGrow', now: 99_999 }
    ])
    assert.equal(action, 'none')
  })
  check('autoFollow=true 且不在窗口内时 contentGrow → action=scroll', () => {
    const { action } = run([{ type: 'contentGrow', now: 500 }])
    assert.equal(action, 'scroll')
  })
  check('用户意图窗口内 contentGrow 不滚（即使 autoFollow 仍为 true）', () => {
    const state = createAutoScrollState()
    const { action } = run([{ type: 'contentGrow', now: 1000 }], {
      ...state,
      userIntentUntil: 1600
    })
    assert.equal(action, 'none')
  })
  check('expandingHistory 期间 contentGrow 不滚', () => {
    const { action } = run([{ type: 'contentGrow', now: 500, expandingHistory: true }])
    assert.equal(action, 'none')
  })
  check('userPointerDrag 只压住窗口内的跟随，不永久脱离', () => {
    const s0 = createAutoScrollState()
    const t = reduceAutoScroll(s0, { type: 'userPointerDrag', now: 1000 })
    assert.equal(t.state.autoFollow, true, '选字/按下不应永久脱离')
    assert.equal(t.state.showJump, false)
    assert.equal(shouldAutoFollow(t.state, 1200, false), false, '窗口内抑制')
    assert.equal(shouldAutoFollow(t.state, 1000 + USER_INTENT_WINDOW_MS + 1, false), true, '窗口过期恢复')
  })

  console.log('\n[4] 程序化写入自触发 scroll 不得改变跟随状态（自锁回归）')
  check('programmaticWrite 之后的 scroll（窗口内）被忽略', () => {
    const { state } = run([
      { type: 'programmaticWrite', now: 1000, toBottom: true },
      { type: 'scroll', now: 1000 + 16, distance: 0 }
    ])
    assert.equal(state.autoFollow, true, '程序化 scroll 不能把 autoFollow 改掉')
    assert.equal(state.showJump, false)
    assert.equal(state.programmaticUntil, 1000 + PROGRAMMATIC_WINDOW_MS)
  })
  check('程序化窗口内 scroll 也不得把已脱离的用户吸附回来', () => {
    // 用户已脱离 → 我们不会去写 scrollTop；但历史锚定补偿写入（toBottom=false）仍会发生，
    // 它自触发的 scroll 必须被忽略，不能顺手把 autoFollow 置回 true。
    const detached = {
      ...createAutoScrollState(),
      autoFollow: false,
      showJump: true,
      distanceToBottom: 420
    }
    const { state } = run(
      [
        { type: 'programmaticWrite', now: 2000, toBottom: false },
        { type: 'scroll', now: 2016, distance: 0 }
      ],
      detached
    )
    assert.equal(state.autoFollow, false)
    assert.equal(state.showJump, true)
  })
  check('程序化窗口过期后的真实 scroll 正常生效', () => {
    const { state } = run([
      { type: 'programmaticWrite', now: 1000, toBottom: true },
      { type: 'scroll', now: 1000 + PROGRAMMATIC_WINDOW_MS + 1, distance: 400 }
    ])
    assert.equal(state.autoFollow, false)
    assert.equal(state.showJump, true)
    assert.equal(state.distanceToBottom, 400)
  })
  check('程序化窗口内的 scroll 仍记下真实距底距离（未读清零口径不误判为「在看底部」）', () => {
    // 用户滚轮刚脱离，紧接着的 scroll 事件若正好落在程序化窗口内：
    // autoFollow 不变，但 distanceToBottom 必须更新 → isStickToBottom=false
    const { state } = run([
      { type: 'programmaticWrite', now: 1000, toBottom: true },
      { type: 'userWheelUp', now: 1005 },
      { type: 'scroll', now: 1020, distance: 420 }
    ])
    assert.equal(state.autoFollow, false)
    assert.equal(state.distanceToBottom, 420)
    assert.equal(isStickToBottom(state), false, '滚走了就不能再算「在看底部」')
  })

  console.log('\n[5] 重新吸附只看用户自己的 scroll 且必须够近')
  check(`距底 <= REATTACH_PX（${REATTACH_PX}px）的用户 scroll 恢复 autoFollow=true`, () => {
    const detached = {
      ...createAutoScrollState(),
      autoFollow: false,
      showJump: true,
      distanceToBottom: 500
    }
    const { state } = run([{ type: 'scroll', now: 5000, distance: REATTACH_PX }], detached)
    assert.equal(state.autoFollow, true)
    assert.equal(state.showJump, false)
    assert.equal(state.userIntentUntil, 0, '吸附回来要清掉用户意图窗口')
  })
  check('距底 > REATTACH_PX 的用户 scroll 保持脱离', () => {
    const detached = {
      ...createAutoScrollState(),
      autoFollow: false,
      showJump: true,
      distanceToBottom: 500
    }
    const { state } = run([{ type: 'scroll', now: 5000, distance: REATTACH_PX + 1 }], detached)
    assert.equal(state.autoFollow, false)
    assert.equal(state.showJump, true)
  })
  check('距底 0 且此前也是 0（一直在底部）时保持跟随', () => {
    const { state } = run([{ type: 'scroll', now: 5000, distance: 0 }])
    assert.equal(state.autoFollow, true)
    assert.equal(state.showJump, false)
  })

  console.log('\n[6] 复位事件（切会话 / 自己发消息 / 点回到底部）')
  for (const type of ['sessionSwitch', 'sendOwnMessage', 'clickJumpLatest']) {
    check(`${type} → autoFollow=true、showJump=false、action=scroll`, () => {
      const detached = {
        ...createAutoScrollState(),
        autoFollow: false,
        showJump: true,
        userIntentUntil: 99_999,
        distanceToBottom: 600
      }
      const { state, action } = run([{ type, now: 7000 }], detached)
      assert.equal(state.autoFollow, true)
      assert.equal(state.showJump, false)
      assert.equal(action, 'scroll')
      assert.equal(state.distanceToBottom, 0)
      assert.equal(state.userIntentUntil, 0)
    })
  }

  console.log('\n[7] 未读清零口径（isStickToBottom）不回归')
  check('距底 79px 仍算「在看底部」，80px 不算（与旧 stick 一致）', () => {
    assert.equal(isStickToBottom({ ...createAutoScrollState(), distanceToBottom: 79 }), true)
    assert.equal(isStickToBottom({ ...createAutoScrollState(), distanceToBottom: 80 }), false)
  })
  check('滚到底部后 isStickToBottom=true；滚到中段为 false', () => {
    const atBottom = run([{ type: 'scroll', now: 5000, distance: 10 }]).state
    assert.equal(isStickToBottom(atBottom), true)
    const mid = run([
      { type: 'scroll', now: 5000, distance: 10 },
      { type: 'scroll', now: 5100, distance: 300 }
    ]).state
    assert.equal(isStickToBottom(mid), false)
  })
  check('程序化滚到底（toBottom）后距底距离归零', () => {
    const { state } = run([{ type: 'programmaticWrite', now: 1000, toBottom: true }])
    assert.equal(state.distanceToBottom, 0)
    assert.equal(isStickToBottom(state), true)
  })

  console.log('\n[8] AcpChatTab.vue 源码守卫')
  const src = readFileSync(
    join(root, 'src/renderer/src/components/center/AcpChatTab.vue'),
    'utf8'
  )
  check("存在 wheel 的 passive 监听（addEventListener('wheel'", () => {
    assert.ok(/addEventListener\('wheel',\s*onListWheel,\s*\{\s*passive:\s*true\s*\}\)/.test(src))
  })
  check("存在 touchmove / pointerdown 的 passive 监听", () => {
    assert.ok(/addEventListener\('touchmove',\s*onListTouchMove,\s*\{\s*passive:\s*true\s*\}\)/.test(src))
    assert.ok(
      /addEventListener\('pointerdown',\s*onListPointerDown,\s*\{\s*passive:\s*true\s*\}\)/.test(src)
    )
  })
  check('用户意图监听绝不用 passive:false / preventDefault', () => {
    assert.ok(!/passive:\s*false/.test(src))
    assert.ok(!/onListWheel[\s\S]{0,200}?preventDefault/.test(src))
  })
  check('存在程序化写入标记逻辑（markProgrammaticWrite → programmaticWrite 事件）', () => {
    assert.ok(/function markProgrammaticWrite\(/.test(src))
    assert.ok(/type:\s*'programmaticWrite'/.test(src))
    assert.ok(/markProgrammaticWrite\(true\)\s*\n\s*el\.scrollTop = el\.scrollHeight/.test(src))
  })
  check('scrollToBottom 写入前先判 autoFollow 并置程序化窗口', () => {
    assert.ok(/if \(!el \|\| !scrollState\.value\.autoFollow\) return/.test(src))
    assert.ok(!/if \(!el \|\| !stick\.value\) return/.test(src))
  })
  check('onScroll 走 dispatchScroll（程序化窗口内会被忽略），不再直接改 stick', () => {
    assert.ok(/dispatchScroll\(\{\s*type:\s*'scroll',\s*now:\s*nowMs\(\),\s*distance\s*\}\)/.test(src))
    assert.ok(!/stick\.value\s*=/.test(src))
    assert.ok(!/showJump\.value\s*=/.test(src))
  })
  check('跟随路径统一走 maybeFollow()，不存在无条件 scrollToBottom 跟随写法', () => {
    assert.ok(/function maybeFollow\(/.test(src))
    assert.ok(!/if \(stick\.value\) scrollToBottom\(/.test(src))
    assert.ok(!/if \(!expandingHistory && stick\.value\) scrollToBottom\(/.test(src))
    assert.ok(/watch\(scrollSignal,\s*\(\)\s*=>\s*\{\s*maybeFollow\(\)\s*\}\)/.test(src))
  })
  check('followContentGrowth 的 rAF 回调里重新读一次条件（shouldAutoFollow）', () => {
    const fn = src.match(/function followContentGrowth\(\): void \{[\s\S]*?\n\}/)
    assert.ok(fn, '找不到 followContentGrowth')
    const body = fn[0]
    assert.ok((body.match(/shouldAutoFollow\(/g) || []).length >= 2, '入口与 rAF 回调都要判')
  })
  check('不再保留旧的 80px 吸底常量 STICK_THRESHOLD_PX', () => {
    assert.ok(!/STICK_THRESHOLD_PX/.test(src))
  })
  check('未读清零仍读 stick（派生自 isStickToBottom），语义未变', () => {
    assert.ok(/const stick = computed\(\(\) => isStickToBottom\(scrollState\.value\)\)/.test(src))
    assert.ok(/isViewVisible\.value && stick\.value \? sessionId\.value/.test(src))
  })
  check('历史锚定 / 折叠补偿写入也算程序化写入', () => {
    assert.ok(
      /markProgrammaticWrite\(false\)\s*\n\s*container\.scrollTop = anchor\.top \+ delta/.test(src)
    )
    assert.ok(/markProgrammaticWrite\(false\)\s*\n\s*container\.scrollTop \+=/.test(src))
  })

  console.log('\n[9] 边界打磨（不可滚列表 / pointerup / ctrl+wheel）')
  check('isScrollable：内容不满屏（差 <= 1px）不算可滚', () => {
    assert.equal(isScrollable(400, 400), false, '内容与视口同高：不可滚')
    assert.equal(isScrollable(400, 399), false, '差 1px 容差内：不可滚')
    assert.equal(isScrollable(401, 400), false, '差 1px：不可滚')
    assert.equal(isScrollable(402, 400), true, '差 2px：可滚')
    assert.equal(isScrollable(2000, 400), true, '长列表：可滚')
  })
  check('短列表上滚不脱离：组件侧 wheel/touchmove 先判 canScrollList', () => {
    const wheelFn = src.match(/function onListWheel\([^)]*\): void \{[\s\S]*?\n\}/)
    const touchFn = src.match(/function onListTouchMove\(\): void \{[\s\S]*?\n\}/)
    assert.ok(wheelFn, '找不到 onListWheel')
    assert.ok(touchFn, '找不到 onListTouchMove')
    assert.ok(
      /if \(!canScrollList\(listEl\.value\)\) return/.test(wheelFn[0]),
      'onListWheel 必须先判 canScrollList，不可滚时忽略上滚意图'
    )
    assert.ok(
      /if \(!canScrollList\(listEl\.value\)\) return/.test(touchFn[0]),
      'onListTouchMove 必须先判 canScrollList'
    )
    assert.ok(
      /function canScrollList\(el: HTMLElement \| null\): boolean \{\s*\n\s*return !!el && isScrollable\(el\.scrollHeight, el\.clientHeight\)/.test(
        src
      ),
      'canScrollList 必须走共享的 isScrollable（纯函数可测）'
    )
  })
  check('ctrl/meta + wheel（触控板捏合缩放）不算上滚意图', () => {
    const wheelFn = src.match(/function onListWheel\([^)]*\): void \{[\s\S]*?\n\}/)
    assert.ok(wheelFn, '找不到 onListWheel')
    assert.ok(
      /if \(event\.ctrlKey \|\| event\.metaKey\) return/.test(wheelFn[0]),
      'onListWheel 必须忽略 ctrlKey / metaKey'
    )
  })
  check('pointerup / pointercancel 监听存在且为 passive', () => {
    assert.ok(/addEventListener\('pointerup',\s*onListPointerEnd,\s*\{\s*passive:\s*true\s*\}\)/.test(src))
    assert.ok(
      /addEventListener\('pointercancel',\s*onListPointerEnd,\s*\{\s*passive:\s*true\s*\}\)/.test(src)
    )
    assert.ok(/removeEventListener\('pointerup',\s*onListPointerEnd\)/.test(src))
    assert.ok(/removeEventListener\('pointercancel',\s*onListPointerEnd\)/.test(src))
    assert.ok(/type:\s*'userIntentEnd'/.test(src), '松手必须派发 userIntentEnd')
  })
  check('userIntentEnd 立即清空 userIntentUntil，且不改 autoFollow / showJump', () => {
    const s0 = createAutoScrollState()
    const pressed = reduceAutoScroll(s0, { type: 'userPointerDrag', now: 1000 }).state
    assert.equal(pressed.userIntentUntil, 1000 + USER_INTENT_WINDOW_MS)
    assert.equal(shouldAutoFollow(pressed, 1200, false), false, '按住时抑制跟随')
    const released = reduceAutoScroll(pressed, { type: 'userIntentEnd', now: 1300 }).state
    assert.equal(released.userIntentUntil, 0, '松手后窗口清零')
    assert.equal(released.autoFollow, true, '松手不改变 autoFollow')
    assert.equal(released.showJump, false)
    assert.equal(shouldAutoFollow(released, 1301, false), true, '松手后下一个 chunk 可以继续跟随')
  })
  check('已脱离（autoFollow=false）时 userIntentEnd 也不得把它吸附回来', () => {
    const detached = {
      ...createAutoScrollState(),
      autoFollow: false,
      showJump: true,
      userIntentUntil: 5000,
      distanceToBottom: 300
    }
    const { state } = run([{ type: 'userIntentEnd', now: 2000 }], detached)
    assert.equal(state.autoFollow, false)
    assert.equal(state.showJump, true)
    assert.equal(state.userIntentUntil, 0)
  })
  check('userIntentEnd 幂等（窗口已为 0 时返回同一份状态）', () => {
    const s0 = createAutoScrollState()
    const t = reduceAutoScroll(s0, { type: 'userIntentEnd', now: 1000 })
    assert.equal(t.state, s0)
    assert.equal(t.action, 'none')
  })
}

try {
  main()
} finally {
  rmSync(work, { recursive: true, force: true })
}

console.log(`\n通过 ${passed} 项，失败 ${failed} 项`)
if (failed > 0) {
  console.error('FAILED')
  process.exit(1)
}
console.log('ALL PASS')

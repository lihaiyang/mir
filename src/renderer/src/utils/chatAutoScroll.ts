/**
 * 聊天列表「自动跟随到底部」状态机（纯函数，无 Vue / DOM 依赖，便于自测）。
 *
 * 背景（用户报的 Bug）：流式输出时每个 chunk 都会把容器强制滚到底部，用户手动往上滚
 * 看历史会被不断拉回底部。根因不是「没有吸底判断」，而是判断本身被自己写坏了：
 *   1. 只有 `scroll` 事件改跟随状态，而**程序化写入** `scrollTop = scrollHeight` 也会
 *      派发 `scroll` 事件 → `distance ≈ 0` → 又把自己判成「用户在底部」，形成自锁；
 *   2. 没有任何 wheel / touch / pointer 的用户意图监听，用户上滚要靠 scroll 事件
 *      传到时才生效，而 `scrollToBottom` 的 `nextTick` 微任务写入往往先落地；
 *   3. 阈值 80px：触控板小幅上滚永远达不到阈值，每个 chunk 都把它拉回底部。
 *
 * 这里的口径是「以用户的操作为优先」：
 *   - 脱离跟随**不设阈值**：只要有上滚意图（wheel deltaY < 0 / touchmove）就立即脱离；
 *   - 重新吸附用 `REATTACH_PX`（用户自己滚回距底部 32px 以内、或点「回到底部」、自己发消息）；
 *   - 程序化写入前先置「程序化窗口」，窗口内到达的 `scroll` 事件视为自触发，**不修改**状态；
 *   - 跟随只由 `shouldAutoFollow()` 一个条件判定：跟随中 + 不在展开历史 + 用户没在操作。
 *
 * 未读清零沿用的「在底部」口径仍是旧的 80px（`STICK_UNREAD_PX`），保证行为不回归。
 */

/**
 * 用户滚回距底部这个距离以内才算「重新吸附」。
 * 脱离不设阈值（上滚意图即脱离），只有「回到离底部足够近」才重新吸附。
 */
export const REATTACH_PX = 32

/**
 * 程序化写入 `scrollTop` 之后，这段时间内的 `scroll` 事件视为自触发。
 * 浏览器要到下一次 rendering update 才派发 scroll 事件（通常 < 1 帧），120ms 足够覆盖，
 * 又不会长到吞掉用户后续的真实滚动事件（用户意图由 wheel/touch/pointer 监听独立登记）。
 */
export const PROGRAMMATIC_WINDOW_MS = 120

/** 用户滚轮/触摸/指针操作之后的抑制窗口（ms）：窗口内一律不自动跟随。 */
export const USER_INTENT_WINDOW_MS = 600

/**
 * 「未读清零」沿用的「在底部」阈值，与改造前的 `STICK_THRESHOLD_PX = 80` 完全一致。
 * 不要改它：`acpUnreadStore` 的清零判据依赖这个口径。
 */
export const STICK_UNREAD_PX = 80

export interface AutoScrollState {
  /** 是否自动跟随到底部（用户上滚意图会立刻置 false） */
  autoFollow: boolean
  /** 是否显示「回到底部」按钮 */
  showJump: boolean
  /** 程序化写入窗口的截止时间戳（ms）；`now <= programmaticUntil` 期间的 scroll 事件为自触发 */
  programmaticUntil: number
  /** 用户操作抑制窗口的截止时间戳（ms）；`now <= userIntentUntil` 期间不自动跟随 */
  userIntentUntil: number
  /** 最近一次（非程序化）scroll 事件测得的距底部距离（px），用于未读清零口径 */
  distanceToBottom: number
}

export type AutoScrollEvent =
  /** 用户向上滚轮（wheel 且 deltaY < 0）：立即脱离跟随 */
  | { type: 'userWheelUp'; now: number }
  /** 用户在列表上触摸拖动：立即脱离跟随 */
  | { type: 'userTouchDrag'; now: number }
  /** 用户按下/拖拽列表内容（选字等）：窗口内暂停跟随，不永久脱离 */
  | { type: 'userPointerDrag'; now: number }
  /** 用户松手 / 手势被取消（pointerup / pointercancel）：立即结束用户意图窗口 */
  | { type: 'userIntentEnd'; now: number }
  /** 列表 scroll 事件（程序化窗口内的会被忽略） */
  | { type: 'scroll'; now: number; distance: number }
  /** 内容可能增长（流式 chunk / 平滑展开 / loading 结束 / 视图恢复可见）：决定要不要滚 */
  | { type: 'contentGrow'; now: number; expandingHistory?: boolean }
  /** 即将写入 scrollTop：置程序化窗口（toBottom=true 时顺带把距底距离归零） */
  | { type: 'programmaticWrite'; now: number; toBottom?: boolean }
  /** 用户自己发送了新消息：重新吸附并滚一次 */
  | { type: 'sendOwnMessage'; now: number }
  /** 切换会话 / 首次挂载：重新吸附并滚一次 */
  | { type: 'sessionSwitch'; now: number }
  /** 点击「回到底部」按钮：重新吸附并滚一次 */
  | { type: 'clickJumpLatest'; now: number }

export type AutoScrollAction = 'none' | 'scroll'

export interface AutoScrollTransition {
  state: AutoScrollState
  /** 调用方是否需要滚到底部（'scroll' 时调用方仍要自己判断 autoFollow，且写入前要置程序化窗口） */
  action: AutoScrollAction
}

export function createAutoScrollState(): AutoScrollState {
  return {
    autoFollow: true,
    showJump: false,
    programmaticUntil: 0,
    userIntentUntil: 0,
    distanceToBottom: 0
  }
}

/** 当前是否处于「程序化写入」窗口内（自触发的 scroll 事件） */
export function isProgrammaticScroll(state: AutoScrollState, now: number): boolean {
  return now <= state.programmaticUntil
}

/** 当前是否处于用户操作抑制窗口内 */
export function isUserInteracting(state: AutoScrollState, now: number): boolean {
  return now <= state.userIntentUntil
}

/**
 * 列表是否真的可滚（内容高度超过视口高度）。
 * 内容不满屏 / `scrollTop = 0` 时不能把用户「上滚」当成脱离意图：
 * 否则会 autoFollow=false + showJump=true，明明已在底部却显示「回到底部」且流式不再跟随。
 */
export function isScrollable(scrollHeight: number, clientHeight: number): boolean {
  return scrollHeight - clientHeight > 1
}

/**
 * 自动跟随的**唯一**判定条件。
 * 不满足时调用方必须完全不碰 scrollTop（这正是「不抢用户滚动」的核心）。
 */
export function shouldAutoFollow(
  state: AutoScrollState,
  now: number,
  expandingHistory = false
): boolean {
  return state.autoFollow && !expandingHistory && now > state.userIntentUntil
}

/**
 * 未读清零沿用的「用户在看底部」口径：距底 < 80px（与改造前 `stick` 完全一致）。
 * 注意：它不是「是否自动跟随」的判据，只给 `acpUnreadStore` 的清零 watcher 用。
 */
export function isStickToBottom(state: AutoScrollState): boolean {
  return state.distanceToBottom < STICK_UNREAD_PX
}

function detachFollow(state: AutoScrollState, now: number): AutoScrollState {
  return {
    ...state,
    autoFollow: false,
    showJump: true,
    userIntentUntil: now + USER_INTENT_WINDOW_MS
  }
}

function resetFollow(state: AutoScrollState): AutoScrollState {
  return {
    ...state,
    autoFollow: true,
    showJump: false,
    userIntentUntil: 0,
    distanceToBottom: 0
  }
}

export function reduceAutoScroll(
  state: AutoScrollState,
  event: AutoScrollEvent
): AutoScrollTransition {
  switch (event.type) {
    case 'userWheelUp':
    case 'userTouchDrag':
      return { state: detachFollow(state, event.now), action: 'none' }

    case 'userPointerDrag': {
      // 只是按下/选字，不算「想脱离」：只压住窗口内的自动跟随，不改 autoFollow
      if (event.now <= state.userIntentUntil) return { state, action: 'none' }
      return {
        state: {
          ...state,
          userIntentUntil: Math.max(state.userIntentUntil, event.now + USER_INTENT_WINDOW_MS)
        },
        action: 'none'
      }
    }

    case 'userIntentEnd': {
      // 松手就结束窗口（长按拖选超过 600ms 也不会被下一个 chunk 打断选区）；
      // 不改 autoFollow / showJump：脱离与否只由真实滚动行为决定。
      if (state.userIntentUntil === 0) return { state, action: 'none' }
      return { state: { ...state, userIntentUntil: 0 }, action: 'none' }
    }

    case 'scroll': {
      // 程序化写入自触发的 scroll：绝不修改 autoFollow / showJump（修掉自锁）。
      // 但仍记下真实距底距离——用户滚轮后的 scroll 事件若正好落在窗口内，未读清零的
      // 「在看底部」口径（isStickToBottom）也要能正确判定为「已经滚走」。
      if (isProgrammaticScroll(state, event.now)) {
        if (state.distanceToBottom === event.distance) return { state, action: 'none' }
        return { state: { ...state, distanceToBottom: event.distance }, action: 'none' }
      }
      const near = event.distance <= REATTACH_PX
      // 重新吸附必须同时满足「够近」且「没有继续远离底部」：
      // 否则用户刚上滚 10px（wheel 已脱离）时这条 scroll 事件又会把它吸附回来。
      const towardBottom = event.distance <= state.distanceToBottom
      const reattach = near && towardBottom
      const next: AutoScrollState = {
        ...state,
        distanceToBottom: event.distance,
        autoFollow: reattach,
        showJump: !reattach,
        userIntentUntil: reattach ? 0 : state.userIntentUntil
      }
      return { state: next, action: 'none' }
    }

    case 'contentGrow': {
      const follow = shouldAutoFollow(state, event.now, event.expandingHistory === true)
      return { state, action: follow ? 'scroll' : 'none' }
    }

    case 'programmaticWrite': {
      return {
        state: {
          ...state,
          programmaticUntil: event.now + PROGRAMMATIC_WINDOW_MS,
          distanceToBottom: event.toBottom === true ? 0 : state.distanceToBottom
        },
        action: 'none'
      }
    }

    case 'sendOwnMessage':
    case 'sessionSwitch':
    case 'clickJumpLatest':
      return { state: resetFollow(state), action: 'scroll' }
  }
}

/**
 * 耗时的统一展示格式（<1s 显示毫秒，>=1s 显示 1 位小数的秒）。
 *
 * 原先内联在 AcpChatTab.vue 里，随「实时耗时」一起抽到 LiveStepDuration 小组件，
 * 单独放到 utils 以便组件与自测共用，格式保持完全一致。
 */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

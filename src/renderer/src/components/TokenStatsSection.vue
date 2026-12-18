<template>
  <UsageDashboard />
</template>

<script setup lang="ts">
/**
 * 设置页 `ai.usage`（成本与用量）的挂载壳。
 *
 * v0.3.140 起，这一页的内容整体升级为「成本与用量看板」（`UsageDashboard.vue`）：
 * - 采集改在主进程（`src/main/acp/usageLedger.ts`），覆盖渲染进程没打开过的后台会话；
 * - 聚合口径唯一来源 `src/shared/usage.ts` 的 `foldUsageRecords()`；
 * - 老组件文件保留（同名同路径），这样 `settings/modules/legacy.ts` 与
 *   `settings/registry.ts` 的搜索锚点（`id: 'ai.usage'`）都不必改。
 *
 * 旧实现（读 `acp:get-token-stats` 的 2000 条尾裁剪 JSON）仍留在主进程里，
 * 保证 `TokenStatsSection` 的历史调用方与 `acp:get-token-stats` 契约不破。
 */
import UsageDashboard from './UsageDashboard.vue'
</script>

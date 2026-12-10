<template>
  <SettingsShell @close="emit('close')" />
</template>

<script setup lang="ts">
import SettingsShell from './settings/SettingsShell.vue'

/**
 * Thin wrapper: the redesigned settings workspace lives in SettingsShell.
 *
 * The old `plugin-manager` overlay mode is gone — the plugin manager is now the
 * `extensions.plugins` / `extensions.userscripts` routes inside SettingsShell —
 * so this component takes no props and simply forwards `close`.
 */
const emit = defineEmits<{ close: [] }>()
</script>

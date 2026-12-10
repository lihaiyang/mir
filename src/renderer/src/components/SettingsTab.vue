<template>
  <div class="settings-tab-redirect">
    <Icon name="settings" :size="22" />
    <p class="settings-tab-redirect-text">{{ t('settingsV2.legacyTabHint') }}</p>
    <button type="button" class="btn-secondary" @click="openSettings()">
      {{ t('common.settings') }}
    </button>
  </div>
</template>

<script setup lang="ts">
/**
 * Legacy `settings` tab type stub.
 *
 * Settings used to be renderable as an ordinary project tab. It is now always
 * presented through the unified SettingsShell overlay, so a persisted tab of
 * this type renders a hint instead of a second shell. It deliberately does NOT
 * auto-open the overlay — a restored tab must not pop a modal on startup.
 */
import { useI18n } from 'vue-i18n'
import { openSettings } from '../composables/useGlobalActions'
import Icon from './ui/Icon.vue'

const { t } = useI18n()
</script>

<style scoped>
.settings-tab-redirect {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  height: 100%;
  color: var(--text-faint);
}

.settings-tab-redirect-text {
  font-size: var(--text-sm);
  color: var(--text-secondary);
}
</style>

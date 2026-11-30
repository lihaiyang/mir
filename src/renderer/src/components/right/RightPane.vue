<template>
  <div class="right-pane-inner">
    <div class="right-content">
      <component :is="activePanel?.component" v-if="activePanel" />
    </div>

    <!-- Icon bar: panel switcher when expanded (collapse toggle lives in TitleBar) -->
    <div v-if="settingsStore.settings.showPanelIcons" class="icon-bar expanded">
      <div
        v-for="panel in panels"
        :key="panel.id"
        class="icon-bar-btn"
        :class="{ active: layout.rightActivePanel === panel.id }"
        :title="panel.label"
        @click="onPanelClick(panel.id)"
      ><Icon :name="panel.icon" :size="18" /></div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useLayoutStore } from '../../stores/layout'
import { useSettingsStore } from '../../stores/settings'
import { getAllRightPanels, getRightPanel } from '../../plugins/registries'
import Icon from '../ui/Icon.vue'

const layout = useLayoutStore()
const settingsStore = useSettingsStore()

const panels = computed(() => getAllRightPanels().map(p => ({
  id: p.id,
  label: typeof p.label === 'function' ? p.label() : p.label,
  icon: p.icon
})))

const activePanel = computed(() => getRightPanel(layout.rightActivePanel))

function onPanelClick(id: string) {
  if (layout.rightActivePanel === id) {
    layout.rightCollapsed = true
    layout.persist()
  } else {
    layout.rightActivePanel = id
    layout.persist()
  }
}
</script>

<style scoped>
.right-pane-inner {
  display: flex;
  flex-direction: row;
  height: 100%;
  background: var(--bg-secondary);
}
.right-content {
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.icon-bar {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 10px 0 8px;
  gap: 4px;
  flex-shrink: 0;
  width: 40px;
}
.icon-bar.expanded {
  padding-right: 6px;
  padding-left: 2px;
}
.icon-bar-btn {
  width: 32px;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  border-radius: var(--radius-sm);
  font-size: var(--text-md);
  color: var(--text-secondary);
  position: relative;
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease;
}
.icon-bar-btn:hover { background: var(--bg-hover); color: var(--text-primary); }
.icon-bar-btn.active {
  background: var(--accent-soft);
  color: var(--accent-strong);
}
</style>

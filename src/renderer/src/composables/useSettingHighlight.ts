import { computed, nextTick, ref, watch, type ComputedRef, type Ref } from 'vue'
import { useUIStore } from '../stores/ui'

export interface SettingHighlightHandle {
  /** Bind to the element that should scroll into view and pulse. */
  el: Ref<HTMLElement | null>
  /** True while the pulse animation should run. */
  isHighlighted: ComputedRef<boolean>
}

/**
 * Scroll-to + pulse-highlight for any element bound to a settings registry id.
 *
 * The pulse is restarted whenever a highlight is *requested* (not only when the
 * id changes), so highlighting the same id twice within the 2.2s window still
 * replays the animation.
 *
 * Restarting a CSS animation requires the browser to actually observe the
 * `animation-name: none` state between the two class mutations. Vue's
 * `nextTick()` only yields a microtask, so both mutations would otherwise land
 * inside the same rendering update: the running animation is kept and its
 * `currentTime` keeps accumulating. Reading `offsetWidth` in between forces a
 * synchronous style recalculation, which cancels the old animation so the
 * re-added class creates a brand new one starting at 0%.
 */
export function useSettingHighlight(
  settingId: Ref<string | undefined> | (() => string | undefined)
): SettingHighlightHandle {
  const uiStore = useUIStore()
  const el = ref<HTMLElement | null>(null)
  const pulse = ref(false)

  const id = computed(() => (typeof settingId === 'function' ? settingId() : settingId.value))

  watch(
    () => [uiStore.settingsHighlightId, uiStore.settingsHighlightSeq, id.value] as const,
    async ([activeId, , currentId]) => {
      if (!currentId || activeId !== currentId) {
        pulse.value = false
        return
      }
      await nextTick()
      el.value?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      pulse.value = false
      await nextTick()
      // Forced reflow while the class is off — without it the animation is not
      // restarted (verified in Chromium: same Animation object, currentTime
      // keeps accumulating instead of resetting to 0).
      void el.value?.offsetWidth
      await nextTick()
      pulse.value = true
    },
    { immediate: true }
  )

  return { el, isHighlighted: computed(() => pulse.value) }
}

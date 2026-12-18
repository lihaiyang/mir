<template>
  <div class="browser-panel">
    <!-- Tab bar (teleported into the title bar in horizontal mode; caption in vertical mode) -->
    <Teleport :to="`#mir-browser-tabs-${projectId}`" defer>
      <div v-if="!verticalTabs" ref="tabbarRef" class="bp-tabbar" :class="{ 'is-reordering': draggingTabIdx !== null }" @wheel="onTabbarWheel">
        <div
          v-for="(tab, idx) in tabs"
          :key="tab.id"
          :ref="(el: unknown) => setTabEl(tab.id, el)"
          class="bp-tab"
          :class="{
            active: tab.id === activeTabId,
            pinned: tab.pinned,
            'pinned-divider': Boolean(tab.pinned && tabs[idx + 1] && !tabs[idx + 1].pinned),
            'is-dragging': draggingTabIdx === idx
          }"
          :style="tabDragStyle(idx)"
          :title="tab.title || tab.url || $t('browser.newTab')"
          @mousedown.left="onTabMouseDown($event, idx, tab)"
          @click="onTabClick(tab.id)"
          @mousedown.middle="tab.pinned ? undefined : browserStore.closeTab(tab.id, projectId)"
          @contextmenu.prevent="showTabMenu($event, tab)"
        >
          <span v-if="state(tab.id).isLoading" class="bp-tab-spinner" />
          <img
            v-else-if="tab.favicon"
            :src="tab.favicon"
            class="bp-tab-favicon"
            alt=""
            @error="browserStore.updateTab(tab.id, { favicon: undefined }, projectId)"
          />
          <Icon v-else name="globe" :size="13" class="bp-tab-globe" />
          <span v-if="!tab.pinned" class="bp-tab-title">{{ tab.title || tab.url || $t('browser.newTab') }}</span>
          <span v-if="browserStore.getTabUnread(tab.id) > 0" class="bp-tab-unread" :class="{ compact: tab.pinned }">{{ browserStore.getTabUnread(tab.id) > 99 ? '99+' : browserStore.getTabUnread(tab.id) }}</span>
          <button
            v-if="!tab.pinned"
            class="bp-tab-close"
            @mousedown.stop
            @click.stop="browserStore.closeTab(tab.id, projectId)"
            :aria-label="$t('tab.close')"
          ><Icon name="x" :size="12" /></button>
        </div>
        <button class="bp-new-tab" :title="$t('browser.newTab')" @click="openNewTabAndFocus" :aria-label="$t('browser.newTab')"><Icon name="plus" :size="16" /></button>
      </div>
      <div v-else class="bp-titlebar-caption">
        <template v-if="activeTab">
          <span v-if="state(activeTab.id).isLoading" class="bp-tab-spinner" />
          <img v-else-if="activeTab.favicon" :src="activeTab.favicon" class="bp-tab-favicon" alt="" />
          <Icon v-else name="globe" :size="13" class="bp-tab-globe" />
          <span class="bp-titlebar-caption-text">{{ activeTab.title || activeTab.url || $t('browser.newTab') }}</span>
        </template>
      </div>
    </Teleport>

    <!-- Floating drag ghost for browser tab -->
    <Teleport to="body">
      <div
        v-if="dragGhost"
        class="bp-tab-ghost"
        :class="{ active: dragGhost.active, pinned: dragGhost.pinned }"
        :style="{
          left: dragGhost.x + 'px',
          top: dragGhost.y + 'px',
          width: dragGhost.width + 'px'
        }"
      >
        <img v-if="dragGhost.favicon" :src="dragGhost.favicon" class="bp-tab-favicon" alt="" />
        <Icon v-else name="globe" :size="13" class="bp-tab-globe" />
        <span v-if="!dragGhost.pinned || verticalTabs" class="bp-tab-title">{{ dragGhost.title }}</span>
      </div>
    </Teleport>

    <!-- Toolbar: nav + address bar -->
    <div class="bp-toolbar">
      <button
        class="icon-btn"
        :class="{ active: verticalTabs }"
        :title="verticalTabs ? $t('browser.switchToHorizontalTabs') : $t('browser.switchToVerticalTabs')"
        :aria-label="verticalTabs ? $t('browser.switchToHorizontalTabs') : $t('browser.switchToVerticalTabs')"
        @click="toggleVerticalTabs"
      ><Icon name="columns" :size="13" /></button>
      <button class="icon-btn" :disabled="!activeState.canGoBack" @click="goBack" :title="$t('browser.back')" :aria-label="$t('browser.back')"><Icon name="chevron-left" :size="13" /></button>
      <button class="icon-btn" :disabled="!activeState.canGoForward" @click="goForward" :title="$t('browser.forward')" :aria-label="$t('browser.forward')"><Icon name="chevron-right" :size="13" /></button>
      <button
        class="icon-btn"
        @click="activeState.isLoading ? stopLoading() : reload()"
        :title="activeState.isLoading ? $t('browser.stop') : $t('browser.reload')"
       :aria-label="activeState.isLoading ? $t('browser.stop') : $t('browser.reload')"><Icon :name="activeState.isLoading ? 'x' : 'refresh'" :size="13" /></button>
      <button class="icon-btn" @click="goHome" :title="$t('browser.home')" :aria-label="$t('browser.home')"><Icon name="home" :size="13" /></button>
      <div class="bp-addr-wrap">
        <input
          ref="addrInput"
          v-model="addrBar"
          class="bp-url-input"
          :placeholder="$t('browser.placeholder')"
          @focus="onAddrFocus"
          @blur="onAddrBlur"
          @input="onAddrInput"
          @keydown="onAddrKeydown"
        />
        <div
          v-if="addrDropdownOpen && addrSuggestions.length > 0"
          class="bp-addr-dropdown"
          @mousedown.prevent
        >
          <div
            v-for="(item, idx) in addrSuggestions"
            :key="item.url"
            class="bp-addr-option"
            :class="{ highlighted: idx === addrHighlightIdx }"
            @mouseenter="addrHighlightIdx = idx"
            @click="selectAddrSuggestion(item)"
          >
            <img
              v-if="item.favicon"
              :src="item.favicon"
              class="bp-addr-opt-favicon"
              alt=""
              @error="($event.target as HTMLImageElement).style.display = 'none'"
            />
            <span
              v-else
              class="bp-addr-opt-badge"
              :style="{ backgroundColor: monogramColor(item.hostname || item.url) }"
            >{{ urlMonogram(item.title, item.url) }}</span>
            <div class="bp-addr-opt-main">
              <div class="bp-addr-opt-top">
                <span class="bp-addr-opt-title">{{ item.title || item.hostname }}</span>
                <Icon v-if="item.isBookmarked" name="star" :size="11" class="bp-addr-opt-star" />
              </div>
              <div class="bp-addr-opt-url">{{ item.url }}</div>
            </div>
            <div class="bp-addr-opt-meta">
              <span v-if="item.pickedCount > 0" class="bp-addr-opt-count" :title="$t('browser.frequentVisited')">
                {{ item.pickedCount }}
              </span>
              <span v-else-if="item.visitCount > 1" class="bp-addr-opt-visits">
                {{ item.visitCount }}
              </span>
            </div>
          </div>
        </div>
      </div>
      <button
        v-if="Math.round(activeState.zoomFactor * 100) !== 100"
        class="bp-zoom-pill"
        :title="$t('browser.zoomReset')"
        @click="resetZoom"
       :aria-label="$t('browser.zoomReset')">{{ Math.round(activeState.zoomFactor * 100) }}%</button>
      <button
        class="icon-btn"
        :class="{ bookmarked: isBookmarked }"
        :disabled="!canBookmarkActive"
        :title="$t('browser.bookmark')"
        @click="onBookmarkButtonClick"
       :aria-label="$t('browser.bookmark')"><Icon name="star" :size="13" /></button>
      <button
        class="icon-btn"
        :class="{ active: managerOpen }"
        :title="$t('browser.bookmarks')"
        @click="toggleManager()"
       :aria-label="$t('browser.bookmarks')"><Icon name="bookmark" :size="13" /></button>
      <button class="icon-btn" @click="openDevTools" :title="$t('browser.devTools')" :aria-label="$t('browser.devTools')"><Icon name="wrench" :size="13" /></button>
      <button
        class="icon-btn bd-trigger-btn"
        :class="{ active: browserDownloadsStore.popoverOpen, pulse: browserDownloadsStore.recentlyStarted }"
        data-download-trigger
        :title="$t('browser.downloads')"
        :aria-label="$t('browser.downloads')"
        @click="browserDownloadsStore.togglePopover()"
      >
        <Icon name="download" :size="13" />
        <span v-if="browserDownloadsStore.activeCount > 0" class="bd-trigger-badge">
          {{ browserDownloadsStore.activeCount > 99 ? '99+' : browserDownloadsStore.activeCount }}
        </span>
      </button>
      <button
        v-if="activeUserScriptCommands.length > 0"
        class="icon-btn"
        :title="t('userscripts.menuTitle')"
        @click="showUserScriptMenu"
      ><Icon name="zap" :size="13" /></button>
    </div>

    <BrowserDownloadPopover />

    <!-- Bookmark edit popover (Cmd/Ctrl+D or star click) -->
    <div v-if="popoverOpen" class="bp-bookmark-popover">
      <div class="bp-pop-title">{{ $t('browser.editBookmark') }}</div>
      <div class="bp-pop-field">
        <label>{{ $t('browser.bookmarkTitle') }}</label>
        <input ref="popoverTitleInput" v-model="popoverForm.title" @keydown.enter.prevent="savePopover" @keydown.esc.prevent="popoverOpen = false" />
      </div>
      <div class="bp-pop-field">
        <label>{{ $t('browser.bookmarkUrl') }}</label>
        <input v-model="popoverForm.url" @keydown.enter.prevent="savePopover" @keydown.esc.prevent="popoverOpen = false" />
      </div>
      <div class="bp-pop-field">
        <label>{{ $t('browser.bookmarkFolder') }}</label>
        <input
          v-model="popoverForm.folder"
          list="mir-bookmark-folders"
          :placeholder="$t('browser.bookmarkFolderPlaceholder')"
          @keydown.enter.prevent="savePopover"
          @keydown.esc.prevent="popoverOpen = false"
        />
        <datalist id="mir-bookmark-folders">
          <option v-for="f in bookmarkStore.folders" :key="f" :value="f" />
        </datalist>
      </div>
      <div class="bp-pop-actions">
        <button class="btn-secondary bp-pop-btn" @click="removePopoverBookmark">{{ $t('browser.removeBookmark') }}</button>
        <button class="btn-primary bp-pop-btn" @click="savePopover">{{ $t('common.save') }}</button>
      </div>
    </div>

    <!-- Main body: optional vertical tab sidebar + main content (bookmarks + webviews) -->
    <div class="bp-body">
      <aside
        v-if="verticalTabs"
        class="bp-vertical-tabbar"
        :class="{ 'is-reordering': draggingTabIdx !== null }"
        :style="{ width: verticalTabWidth + 'px' }"
      >
        <div class="bp-vtab-header">
          <button class="bp-vtab-new" @click="openNewTabAndFocus" :aria-label="$t('browser.newTab')">
            <Icon name="plus" :size="14" />
            <span>{{ $t('browser.newTab') }}</span>
          </button>
        </div>
        <div v-if="pinnedTabs.length > 0" class="bp-vtab-pinned-grid">
          <div
            v-for="tab in pinnedTabs"
            :key="tab.id"
            class="bp-vtab-pin-tile"
            :class="{ active: tab.id === activeTabId }"
            :title="tab.title || tab.url || $t('browser.newTab')"
            @click="onTabClick(tab.id)"
            @contextmenu.prevent="showTabMenu($event, tab)"
          >
            <span v-if="state(tab.id).isLoading" class="bp-tab-spinner" />
            <img
              v-else-if="tab.favicon"
              :src="tab.favicon"
              class="bp-tab-favicon"
              alt=""
              @error="browserStore.updateTab(tab.id, { favicon: undefined }, projectId)"
            />
            <Icon v-else name="globe" :size="14" class="bp-tab-globe" />
            <span v-if="browserStore.getTabUnread(tab.id) > 0" class="bp-tab-unread compact">{{ browserStore.getTabUnread(tab.id) > 99 ? '99+' : browserStore.getTabUnread(tab.id) }}</span>
          </div>
        </div>
        <div v-if="pinnedTabs.length > 0 && unpinnedTabs.length > 0" class="bp-vtab-divider" />
        <div class="bp-vtab-list">
          <div
            v-for="(tab, uIdx) in unpinnedTabs"
            :key="tab.id"
            :ref="(el: unknown) => setTabEl(tab.id, el)"
            class="bp-vtab"
            :class="{
              active: tab.id === activeTabId,
              'is-dragging': draggingTabIdx === pinnedTabs.length + uIdx
            }"
            :style="tabDragStyle(pinnedTabs.length + uIdx)"
            :title="tab.title || tab.url || $t('browser.newTab')"
            @mousedown.left="onTabMouseDown($event, pinnedTabs.length + uIdx, tab)"
            @click="onTabClick(tab.id)"
            @mousedown.middle="browserStore.closeTab(tab.id, projectId)"
            @contextmenu.prevent="showTabMenu($event, tab)"
          >
            <span v-if="state(tab.id).isLoading" class="bp-tab-spinner" />
            <img
              v-else-if="tab.favicon"
              :src="tab.favicon"
              class="bp-tab-favicon"
              alt=""
              @error="browserStore.updateTab(tab.id, { favicon: undefined }, projectId)"
            />
            <Icon v-else name="globe" :size="13" class="bp-tab-globe" />
            <span class="bp-tab-title">{{ tab.title || tab.url || $t('browser.newTab') }}</span>
            <span v-if="browserStore.getTabUnread(tab.id) > 0" class="bp-tab-unread">{{ browserStore.getTabUnread(tab.id) > 99 ? '99+' : browserStore.getTabUnread(tab.id) }}</span>
            <button
              class="bp-tab-close"
              @mousedown.stop
              @click.stop="browserStore.closeTab(tab.id, projectId)"
              :aria-label="$t('tab.close')"
            ><Icon name="x" :size="12" /></button>
          </div>
        </div>
        <div
          class="bp-vtab-resizer"
          :class="{ dragging: isResizingVTab }"
          @mousedown.prevent="startVTabResize"
        />
      </aside>

      <div class="bp-main">
        <!-- Bookmarks bar -->
        <div v-if="settingsStore.settings.showBookmarksBar && bookmarkStore.bookmarks.length > 0" class="bp-bookmarks-bar">
          <button
            v-for="f in bookmarkStore.folders"
            :key="'folder-' + f"
            class="bp-bookmark-item bp-bookmark-folder"
            @click="openFolderMenu($event, f)"
           :aria-label="f">
            <Icon name="folder" :size="12" />
            <span>{{ f }}</span>
          </button>
          <span
            v-for="bm in rootBookmarks"
            :key="bm.id"
            class="bp-bookmark-item"
            draggable="true"
            @dragstart="onBmDragStart($event, bm.id)"
            @dragover.prevent
            @drop.prevent="onBmDrop(bm.id)"
            @click="openBookmark(bm.url)"
            @mousedown.middle.prevent="browserStore.openTab(bm.url, projectId)"
            @contextmenu.prevent="showBmMenu($event, bm)"
          >
            <img v-if="bm.favicon" :src="bm.favicon" class="bp-bm-favicon" alt="" @error="bookmarkStore.updateBookmark(bm.id, { favicon: undefined })" />
            <Icon v-else name="globe" :size="12" class="bp-bm-globe" />
            <span>{{ bm.title }}</span>
          </span>
        </div>

        <!-- Webviews: one per tab, kept in stable DOM order so tab reordering never detaches <webview> -->
        <div class="bp-webviews">
      <div
        v-for="tab in stableWebviewTabs"
        :key="tab.id"
        class="bp-webview-slot"
        :class="{ hidden: tab.id !== activeTabId }"
      >
        <webview
          v-if="tab.url !== NEWTAB_URL && isTabWebviewMounted(tab.id)"
          :ref="(el: unknown) => setWebview(tab.id, el)"
          class="bp-webview"
          :src="getInitialSrc(tab.id)"
          allowpopups
          webpreferences="contextIsolation=yes"
          partition="persist:browser"
          @will-navigate="(e: WillNavigateEvent) => onWillNavigate(tab.id, e)"
          @did-redirect-navigation="(e: DidRedirectNavigationEvent) => onRedirectNavigation(tab.id, e)"
          @did-navigate="(e: DidNavigateEvent) => onNavigated(tab.id, e)"
          @did-navigate-in-page="(e: DidNavigateInPageEvent) => onNavigatedInPage(tab.id, e)"
          @did-start-loading="() => onStartLoading(tab.id)"
          @did-stop-loading="() => onStopLoading(tab.id)"
          @dom-ready="() => onDomReady(tab.id)"
          @did-fail-load="(e: DidFailLoadEvent) => onFailLoad(tab.id, e)"
          @render-process-gone="(e: any) => onRenderProcessGone(tab.id, e)"
          @crashed="(e: any) => onRenderProcessGone(tab.id, e)"
          @page-title-updated="(e: PageTitleUpdatedEvent) => onTitleUpdated(tab.id, e)"
          @page-favicon-updated="(e: PageFaviconUpdatedEvent) => onFaviconUpdated(tab.id, e)"
          @found-in-page="(e: FoundInPageEvent) => onFoundInPage(tab.id, e)"
          @update-target-url="(e: UpdateTargetUrlEvent) => onUpdateTargetUrl(tab.id, e)"
          @ipc-message="(e: any) => onIpcMessage(tab.id, e)"
        />
        <div
          v-if="tab.url !== NEWTAB_URL && state(tab.id).loadError"
          class="bp-error-overlay"
        >
          <div class="bp-error-card">
            <div class="bp-error-icon"><Icon name="alert-triangle" :size="24" /></div>
            <div class="bp-error-title">{{ $t('browser.loadFailedTitle') }}</div>
            <div class="bp-error-desc">
              {{ state(tab.id).loadError?.description || $t('browser.loadFailedFallback') }}
              <span v-if="state(tab.id).loadError?.code" class="bp-error-code">({{ state(tab.id).loadError?.code }})</span>
            </div>
            <div v-if="state(tab.id).loadError?.url" class="bp-error-url">{{ state(tab.id).loadError?.url }}</div>
            <div class="bp-error-actions">
              <button class="btn-primary bp-error-retry" @click="retryTabLoad(tab.id)">
                <Icon name="refresh" :size="13" />
                <span>{{ $t('browser.retryLoad') }}</span>
              </button>
            </div>
          </div>
        </div>
        <div v-if="tab.url === NEWTAB_URL" class="bp-newtab">
          <div class="bp-newtab-inner">
            <div class="bp-newtab-brand">MIR</div>
            <div class="bp-newtab-search">
              <Icon name="search" :size="16" class="bp-newtab-search-icon" />
              <input
                v-model="startPageQuery"
                class="bp-newtab-input"
                :placeholder="$t('browser.startPagePlaceholder')"
                @keydown.enter="submitStartPageSearch(tab.id)"
              />
            </div>

            <template v-if="frequentlyVisitedList.length > 0">
              <div class="bp-newtab-section-head">
                <span>{{ $t('browser.frequentVisited') }}</span>
              </div>
              <div class="bp-frequent-grid">
                <div
                  v-for="site in frequentlyVisitedList"
                  :key="site.url"
                  class="bp-freq-card"
                  :title="`${site.title}\n${site.url}`"
                  @click="openFrequentSite(site.url, tab.id)"
                  @mousedown.middle.prevent="openFrequentSiteInNewTab(site.url)"
                >
                  <button
                    class="bp-freq-remove"
                    :title="$t('browser.removeFromFrequent')"
                    :aria-label="$t('browser.removeFromFrequent')"
                    @click.stop="hideFrequentSite(site.url)"
                  ><Icon name="x" :size="11" /></button>
                  <div class="bp-freq-icon">
                    <img
                      v-if="site.favicon"
                      :src="site.favicon"
                      class="bp-dial-favicon"
                      alt=""
                      @error="onFrequentFaviconError(site.url)"
                    />
                    <span
                      v-else
                      class="bp-freq-badge"
                      :style="{ backgroundColor: monogramColor(extractHostname(site.url)) }"
                    >{{ urlMonogram(site.title, site.url) }}</span>
                  </div>
                  <div class="bp-freq-title">{{ site.title || extractHostname(site.url) }}</div>
                  <div class="bp-freq-host">{{ extractHostname(site.url) }}</div>
                </div>
              </div>
            </template>

            <div class="bp-newtab-section-head">
              <span>{{ $t('browser.bookmarks') }}</span>
            </div>
            <div class="bp-speed-dial">
              <div
                v-for="bm in bookmarkStore.bookmarks"
                :key="bm.id"
                class="bp-dial-item"
                @click="openBookmark(bm.url, tab.id)"
                @mousedown.middle.prevent="openBookmarkInNewTab(bm.url)"
                @contextmenu.prevent="showBmMenu($event, bm)"
              >
                <div class="bp-dial-icon">
                  <img v-if="bm.favicon" :src="bm.favicon" class="bp-dial-favicon" alt="" @error="bookmarkStore.updateBookmark(bm.id, { favicon: undefined })" />
                  <span v-else class="bp-dial-letter">{{ bookmarkMonogram(bm) }}</span>
                </div>
                <span class="bp-dial-title">{{ bm.title }}</span>
              </div>
              <div class="bp-dial-item bp-dial-add" @click="openManagerForAdd">
                <div class="bp-dial-icon"><Icon name="plus" :size="18" /></div>
                <span class="bp-dial-title">{{ $t('browser.addBookmark') }}</span>
              </div>
            </div>
            <button class="bp-newtab-settings-link" @click="openSettings('browser')" :aria-label="$t('browser.customizeHomepage')">
              <Icon name="settings" :size="12" />
              <span>{{ $t('browser.customizeHomepage') }}</span>
            </button>
          </div>
        </div>
      </div>

      <!-- Bookmarks Manager Drawer -->
      <div v-if="managerOpen" class="bp-bookmarks-drawer">
        <div class="bp-drawer-head">
          <span class="bp-drawer-title">{{ $t('browser.bookmarks') }}</span>
          <div class="bp-drawer-actions">
            <button class="btn-secondary bp-drawer-add-btn" @click="startNewBookmarkForm" :aria-label="$t('browser.addBookmark')">
              <Icon name="plus" :size="12" /> {{ $t('browser.addBookmark') }}
            </button>
            <button class="icon-btn" @click="managerOpen = false" :aria-label="$t('common.close')"><Icon name="x" :size="13" /></button>
          </div>
        </div>

        <div class="bp-drawer-filter">
          <input
            v-model="bmSearchQuery"
            class="bp-drawer-search"
            :placeholder="$t('browser.searchBookmarks')"
          />
          <div v-if="bookmarkStore.folders.length > 0" class="bp-drawer-folders">
            <button
              class="bp-folder-pill"
              :class="{ active: bmFolderFilter === '' }"
              @click="bmFolderFilter = ''"
            >{{ $t('browser.allBookmarks') }}</button>
            <button
              v-for="f in bookmarkStore.folders"
              :key="f"
              class="bp-folder-pill"
              :class="{ active: bmFolderFilter === f }"
              @click="bmFolderFilter = f"
            >{{ f }}</button>
          </div>
        </div>

        <div v-if="bmFormOpen" class="bp-drawer-form">
          <input v-model="bmForm.title" :placeholder="$t('browser.bookmarkTitle')" />
          <input v-model="bmForm.url" :placeholder="$t('browser.bookmarkUrl')" />
          <input v-model="bmForm.folder" list="mir-bookmark-folders" :placeholder="$t('browser.bookmarkFolderPlaceholder')" />
          <div class="bp-drawer-form-actions">
            <button class="btn-secondary bp-pop-btn" @click="bmFormOpen = false">{{ $t('common.cancel') }}</button>
            <button class="btn-primary bp-pop-btn" @click="saveManagerForm">{{ $t('common.save') }}</button>
          </div>
        </div>

        <div class="bp-drawer-list">
          <div v-if="filteredBookmarks.length === 0" class="bp-drawer-empty">
            {{ $t('browser.noBookmarks') }}
          </div>
          <div
            v-for="bm in filteredBookmarks"
            :key="bm.id"
            class="bp-drawer-item"
            @click="openBookmark(bm.url)"
            @mousedown.middle.prevent="browserStore.openTab(bm.url, projectId)"
          >
            <img v-if="bm.favicon" :src="bm.favicon" class="bp-bm-favicon" alt="" />
            <Icon v-else name="globe" :size="13" class="bp-bm-globe" />
            <div class="bp-drawer-item-info">
              <div class="bp-drawer-item-title">{{ bm.title }}</div>
              <div class="bp-drawer-item-url">{{ bm.url }}</div>
            </div>
            <span v-if="bm.folder" class="bp-drawer-item-folder">{{ bm.folder }}</span>
            <div class="bp-drawer-item-btns" @click.stop>
              <button class="icon-btn" :title="$t('browser.openInNewTab')" @click="browserStore.openTab(bm.url, projectId)" :aria-label="$t('browser.openInNewTab')"><Icon name="external-link" :size="12" /></button>
              <button class="icon-btn" :title="$t('browser.editBookmark')" @click="startEditBookmarkForm(bm)" :aria-label="$t('browser.editBookmark')"><Icon name="edit" :size="12" /></button>
              <button class="icon-btn" :title="$t('browser.removeBookmark')" @click="bookmarkStore.removeBookmark(bm.id)" :aria-label="$t('browser.removeBookmark')"><Icon name="trash" :size="12" /></button>
            </div>
          </div>
        </div>
      </div>

      <!-- In-page find bar (Cmd/Ctrl+F) -->
      <div v-if="findOpen" class="bp-find-bar">
        <input
          ref="findInput"
          v-model="findQuery"
          class="bp-find-input"
          :placeholder="$t('browser.findInPage')"
          @input="runFind(true, false)"
          @keydown.enter.prevent="runFind(!$event.shiftKey, true)"
          @keydown.esc.prevent="closeFind"
        />
        <span class="bp-find-count">
          <template v-if="findQuery">{{ findTotal > 0 ? `${findActive}/${findTotal}` : $t('browser.findNoMatch') }}</template>
        </span>
        <button class="icon-btn" @click="runFind(false, true)" :aria-label="$t('browser.findPrev')"><Icon name="chevron-left" :size="13" /></button>
        <button class="icon-btn" @click="runFind(true, true)" :aria-label="$t('browser.findNext')"><Icon name="chevron-right" :size="13" /></button>
        <button class="icon-btn" @click="closeFind" :aria-label="$t('common.close')"><Icon name="x" :size="13" /></button>
      </div>

      <!-- Hover link preview pill -->
      <div v-if="hoverUrl" class="bp-hover-url">{{ hoverUrl }}</div>

        <div v-if="tabs.length === 0" class="bp-empty">
          <div class="empty-icon"><Icon name="globe" :size="28" /></div>
          <p>{{ $t('browser.noTabs') }}</p>
          <button class="btn-primary" @click="openNewTabAndFocus" :aria-label="$t('browser.newTab')"><Icon name="plus" :size="13" /> {{ $t('browser.newTab') }}</button>
        </div>
      </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, watchEffect, reactive, nextTick, onMounted, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { useBrowserStore, browserReloadBus, browserActionBus, PINNED_BROWSER_PROJECT_ID, NEWTAB_URL, type BrowserTabState } from '../../stores/browser'
import { useWebPageStore, parseUnreadCount } from '../../stores/webPages'
import { useProjectStore } from '../../stores/projects'
import { useRemoteStore } from '../../stores/remote'
import { useBookmarkStore, type BookmarkItem } from '../../stores/bookmarks'
import { useBrowserHistoryStore, extractHostname, type BrowserSuggestionItem } from '../../stores/browserHistory'
import { useSettingsStore } from '../../stores/settings'
import { useBrowserDownloadsStore } from '../../stores/browserDownloads'
import BrowserDownloadPopover from './BrowserDownloadPopover.vue'
import { openSettings, openPluginManager } from '../../composables/useGlobalActions'
import { getActiveGlobalViewId } from '../../plugins/registries'
import type {
  WebviewTag,
  WillNavigateEvent,
  DidRedirectNavigationEvent,
  DidNavigateEvent,
  DidNavigateInPageEvent,
  DidFailLoadEvent,
  PageTitleUpdatedEvent,
  PageFaviconUpdatedEvent,
  FoundInPageEvent,
  UpdateTargetUrlEvent
} from 'electron'
import Icon from '../ui/Icon.vue'
import { injectSlimScrollbar } from '../../utils/webviewScrollbar'
import { useContextMenu } from '../../composables/useContextMenu'
import {
  createWebviewThrottleScope,
  isWebviewElementVisible,
  useWebviewVisibilityEpoch,
  webviewGuestWebContentsId
} from '../../utils/webviewThrottle'
import { hostOfUrl } from '@shared/webviewThrottle'
import {
  USERSCRIPT_HOST_CHANNEL,
  type UserScriptHostMessage,
  type UserScriptMenuCommand
} from '@shared/userscripts'

const props = withDefaults(defineProps<{ projectId?: string }>(), {
  projectId: PINNED_BROWSER_PROJECT_ID
})

const { t } = useI18n()
const browserStore = useBrowserStore()
const webPageStore = useWebPageStore()
const projectStore = useProjectStore()
const remoteStore = useRemoteStore()
const bookmarkStore = useBookmarkStore()
const browserHistoryStore = useBrowserHistoryStore()
const settingsStore = useSettingsStore()
const browserDownloadsStore = useBrowserDownloadsStore()

const browserProject = computed(() => browserStore.getProject(props.projectId))
const tabs = computed(() => browserStore.getTabs(props.projectId))
const pinnedTabs = computed(() => tabs.value.filter(t => t.pinned))
const unpinnedTabs = computed(() => tabs.value.filter(t => !t.pinned))
const verticalTabs = computed(() =>
  browserProject.value?.verticalTabs ?? Boolean(settingsStore.settings.browserVerticalTabs)
)
const verticalTabWidth = ref(
  browserProject.value?.verticalTabWidth ?? (settingsStore.settings.browserVerticalTabWidth || 200)
)
watch(
  () => browserProject.value?.verticalTabWidth ?? settingsStore.settings.browserVerticalTabWidth,
  (w) => {
    if (typeof w === 'number' && w >= 140 && w <= 420 && !isResizingVTab.value) {
      verticalTabWidth.value = w
    }
  }
)

function toggleVerticalTabs() {
  browserStore.setVerticalTabs(!verticalTabs.value, props.projectId)
}

const isResizingVTab = ref(false)
function startVTabResize(e: MouseEvent) {
  const startX = e.clientX
  const startW = verticalTabWidth.value
  isResizingVTab.value = true
  document.body.classList.add('mir-resizing')
  document.body.style.cursor = 'col-resize'

  const onMove = (ev: MouseEvent) => {
    const next = Math.max(140, Math.min(420, startW + (ev.clientX - startX)))
    verticalTabWidth.value = next
  }
  const onUp = () => {
    window.removeEventListener('mousemove', onMove)
    window.removeEventListener('mouseup', onUp)
    window.removeEventListener('blur', onUp)
    document.body.classList.remove('mir-resizing')
    document.body.style.cursor = ''
    isResizingVTab.value = false
    browserStore.setVerticalTabWidth(verticalTabWidth.value, props.projectId)
  }
  window.addEventListener('mousemove', onMove)
  window.addEventListener('mouseup', onUp)
  window.addEventListener('blur', onUp)
}

// Keep <webview> DOM order append-only so dragging/reordering tabs never
// detaches and re-attaches a <webview> element (which destroys its WebContents).
const webviewOrder = ref<string[]>([])
watch(() => tabs.value.map(t => t.id), (ids) => {
  const present = new Set(ids)
  const next = webviewOrder.value.filter(id => present.has(id))
  for (const id of ids) {
    if (!next.includes(id)) next.push(id)
  }
  webviewOrder.value = next
}, { immediate: true })

const stableWebviewTabs = computed(() => {
  const byId = new Map(tabs.value.map(t => [t.id, t]))
  return webviewOrder.value
    .map(id => byId.get(id))
    .filter((t): t is BrowserTabState => Boolean(t))
})

/** 每个标签页各自维护脚本菜单项（页面切换会重新注册） */
const userScriptCommandsByTab = reactive<Record<string, UserScriptMenuCommand[]>>({})
const { show: showMenu } = useContextMenu()
const activeTabId = computed(() => browserStore.getActiveTabId(props.projectId))
const activeTab = computed(() => tabs.value.find(t => t.id === activeTabId.value) ?? null)

// Staggered background webview mounting: active tab mounts immediately,
// background tabs mount one-by-one (pinned first, then most recent, capped at 8)
// to avoid spawning 10+ Chromium guest processes simultaneously at startup.
const TAB_PREWARM_INITIAL_DELAY_MS = 1200
const TAB_PREWARM_INTERVAL_MS = 400
const TAB_PREWARM_MAX = 8

const mountedTabIds = ref<Set<string>>(new Set())
const recentTabIds = ref<string[]>([])
let tabPrewarmTimer: ReturnType<typeof setTimeout> | null = null
let tabPrewarmStarted = false

function isTabWebviewMounted(tabId: string): boolean {
  return tabId === activeTabId.value || mountedTabIds.value.has(tabId)
}

function mountTabWebview(tabId: string) {
  if (!tabId) return
  if (mountedTabIds.value.has(tabId)) return
  const next = new Set(mountedTabIds.value)
  next.add(tabId)
  mountedTabIds.value = next
}

function recordRecentTab(tabId: string | null) {
  if (!tabId) return
  const next = [tabId, ...recentTabIds.value.filter(id => id !== tabId)].slice(0, 32)
  recentTabIds.value = next
}

function getTabPrewarmCandidates(): BrowserTabState[] {
  const realTabs = tabs.value.filter(t => t.url && t.url !== NEWTAB_URL)
  const pinned = realTabs.filter(t => t.pinned)
  const unpinned = realTabs.filter(t => !t.pinned)
  const recentOrder = new Map(recentTabIds.value.map((id, idx) => [id, idx]))
  const sortedUnpinned = [...unpinned].sort((a, b) => {
    const ra = recentOrder.has(a.id) ? recentOrder.get(a.id)! : Number.MAX_SAFE_INTEGER
    const rb = recentOrder.has(b.id) ? recentOrder.get(b.id)! : Number.MAX_SAFE_INTEGER
    if (ra !== rb) return ra - rb
    // Fallback: tabs later in the list are typically more recently opened
    return unpinned.indexOf(b) - unpinned.indexOf(a)
  })
  return [...pinned, ...sortedUnpinned].slice(0, TAB_PREWARM_MAX)
}

function clearTabPrewarmTimer() {
  if (tabPrewarmTimer) {
    clearTimeout(tabPrewarmTimer)
    tabPrewarmTimer = null
  }
}

function scheduleTabPrewarm(delayMs: number) {
  if (tabPrewarmTimer) return
  tabPrewarmTimer = setTimeout(() => {
    tabPrewarmTimer = null
    tabPrewarmStarted = true
    const candidates = getTabPrewarmCandidates()
    const nextTab = candidates.find(t => !mountedTabIds.value.has(t.id))
    if (!nextTab) return
    mountTabWebview(nextTab.id)
    const hasMore = candidates.some(t => !mountedTabIds.value.has(t.id))
    if (hasMore) {
      scheduleTabPrewarm(TAB_PREWARM_INTERVAL_MS)
    }
  }, delayMs)
}

watch(activeTabId, (id) => {
  if (id) {
    recordRecentTab(id)
    // Immediate cut-in mount when user switches to any un-prewarmed tab
    mountTabWebview(id)
  }
}, { immediate: true })

// Webview registry: tabId → webview element
const webviews = reactive<Record<string, WebviewTag | null>>({})
function setWebview(id: string, el: unknown) {
  if (el) {
    webviews[id] = el as WebviewTag
    const st = state(id)
    if (!st.mountedAt) st.mountedAt = Date.now()
  } else {
    delete webviews[id]
  }
}

// Frozen per-tab initial src. Unlike BrowserTab, we must NOT bind :src to the
// live `tab.url` — updating tab.url on every navigation would change :src and
// make the webview re-navigate, causing redirects to bounce back and forth.
const initialSrcs = reactive<Record<string, string>>({})
function getInitialSrc(id: string): string {
  if (!initialSrcs[id]) {
    initialSrcs[id] = tabs.value.find(t => t.id === id)?.url ?? ''
  }
  return initialSrcs[id]
}

// Transient per-tab state (not persisted)
interface TabRuntimeState {
  canGoBack: boolean
  canGoForward: boolean
  isLoading: boolean
  zoomFactor: number
  domReadyOnce: boolean
  didStartLoadingOnce: boolean
  hasCommittedNonBlankNav: boolean
  mountedAt: number
  crashed: boolean
  crashRecoveryCount: number
  networkRetryCount: number
  loadError: { code: number; description: string; url: string } | null
}
const MAX_CRASH_RECOVERIES = 2
const CRASH_FOREGROUND_RELOAD_DELAY_MS = 300
const NETWORK_RETRY_DELAYS_MS = [3000, 10000]
const STUCK_MOUNT_TIMEOUT_MS = 8000

const crashReloadTimers = new Map<string, ReturnType<typeof setTimeout>>()
const networkRetryTimers = new Map<string, ReturnType<typeof setTimeout>>()

function clearCrashReloadTimer(id: string) {
  const timer = crashReloadTimers.get(id)
  if (timer) {
    clearTimeout(timer)
    crashReloadTimers.delete(id)
  }
}

function clearNetworkRetryTimer(id: string) {
  const timer = networkRetryTimers.get(id)
  if (timer) {
    clearTimeout(timer)
    networkRetryTimers.delete(id)
  }
}

function clearAllTabTimers(id: string) {
  clearCrashReloadTimer(id)
  clearNetworkRetryTimer(id)
}

function isTabVisibleInForeground(id: string): boolean {
  return (
    browserStore.activeProjectId === props.projectId &&
    activeTabId.value === id &&
    !getActiveGlobalViewId() &&
    !remoteStore.active
  )
}

const tabState = reactive<Record<string, TabRuntimeState>>({})
function state(id: string): TabRuntimeState {
  if (!tabState[id]) {
    tabState[id] = {
      canGoBack: false,
      canGoForward: false,
      isLoading: false,
      zoomFactor: 1,
      domReadyOnce: false,
      didStartLoadingOnce: false,
      hasCommittedNonBlankNav: false,
      mountedAt: 0,
      crashed: false,
      crashRecoveryCount: 0,
      networkRetryCount: 0,
      loadError: null
    }
  }
  return tabState[id]
}

// ── webview 节流上报（可见性 × 标签「不休眠」）────────────────────────────────
// 绝对不在这里卸载 / 关闭 webview：只上报事实，由主进程调 setBackgroundThrottling。
// NOTE: 这两块必须放在 `tabState` / `state()` 声明之后（flush:'post' 的 watchEffect
// 在 setup() 里也会立即跑一次，引用还没初始化的 const 会直接 TDZ 报错）。
const throttleScope = createWebviewThrottleScope()
const visibilityEpoch = useWebviewVisibilityEpoch()

function syncWebviewThrottle(): void {
  throttleScope.sync(
    tabs.value.map(tab => ({
      webContentsId: webviewGuestWebContentsId(webviews[tab.id]),
      source: 'panel' as const,
      tabId: tab.id,
      host: hostOfUrl(tab.url),
      visible: isWebviewElementVisible(webviews[tab.id]),
      keepAwake: tab.keepAwake === true
    }))
  )
}

// flush: 'post' —— 必须等 Vue 把 class（browser-panel-hidden / bp-webview-slot.hidden）
// 落到 DOM 之后再量 checkVisibility()，否则读到的还是上一帧的可见性。
watchEffect(() => {
  // 依赖：标签集合 / 每个标签的 url 与「不休眠」/ webview 注册表 / guest 是否已 dom-ready
  //（dom-ready 之前 getWebContentsId() 取不到 id，必须等它翻 true 再上报一次）/ 可见性 epoch
  for (const tab of tabs.value) {
    void tab.id
    void tab.url
    void tab.keepAwake
    void webviews[tab.id]
    void tabState[tab.id]?.domReadyOnce
  }
  void visibilityEpoch.value
  syncWebviewThrottle()
}, { flush: 'post' })

onUnmounted(() => {
  throttleScope.dispose()
})


// Tabs currently mid server-redirect: their `did-navigate` must NOT overwrite the
// intended (pre-redirect) URL — otherwise SSO/host wrappers like
// sso.example.com/task-new?hostdomain=… would hijack the address bar.
// NOTE: declared above the `immediate: true` bookkeeping watcher below — that
// watcher runs during setup(), so a later `const` would hit the TDZ
// ("Cannot access 'redirecting' before initialization") and abort both the
// pruning pass and the tab-prewarm scheduling that follows it.
const redirecting = new Set<string>()

// Prune per-tab bookkeeping when browser tabs close, so long panel lifetimes
// don't accumulate entries for dead tab ids. Also trigger staggered prewarm
// for newly added background tabs.
watch(() => tabs.value.map(t => `${t.id}:${t.pinned ? 1 : 0}:${t.url === NEWTAB_URL ? 0 : 1}`).join(','), () => {
  const alive = new Set(tabs.value.map(t => t.id))
  for (const id of Object.keys(initialSrcs)) {
    if (!alive.has(id)) delete initialSrcs[id]
  }
  for (const id of Object.keys(tabState)) {
    if (!alive.has(id)) {
      clearAllTabTimers(id)
      delete tabState[id]
    }
  }
  for (const id of Array.from(redirecting)) {
    if (!alive.has(id)) redirecting.delete(id)
  }
  let pruned = false
  const nextMounted = new Set<string>()
  for (const id of mountedTabIds.value) {
    if (alive.has(id)) nextMounted.add(id)
    else pruned = true
  }
  if (pruned) mountedTabIds.value = nextMounted
  const nextRecent = recentTabIds.value.filter(id => alive.has(id))
  if (nextRecent.length !== recentTabIds.value.length) {
    recentTabIds.value = nextRecent
  }

  const candidates = getTabPrewarmCandidates()
  if (candidates.some(t => !mountedTabIds.value.has(t.id))) {
    scheduleTabPrewarm(
      tabPrewarmStarted ? TAB_PREWARM_INTERVAL_MS : TAB_PREWARM_INITIAL_DELAY_MS
    )
  }
}, { immediate: true })
const activeState = computed(() => activeTab.value ? state(activeTab.value.id) : { canGoBack: false, canGoForward: false, isLoading: false, zoomFactor: 1 })

const addrInput = ref<HTMLInputElement | null>(null)
const addrBar = ref('')
const startPageQuery = ref('')
const addrFocused = ref(false)
const addrDropdownOpen = ref(false)
const addrHighlightIdx = ref(-1)
const addrSuggestions = computed<BrowserSuggestionItem[]>(() => {
  if (!addrDropdownOpen.value) return []
  return browserHistoryStore.getSuggestions(addrBar.value, 8)
})
const frequentlyVisitedList = computed(() => browserHistoryStore.frequentlyVisited)

watch(addrSuggestions, (list) => {
  if (list.length === 0) {
    addrHighlightIdx.value = -1
  } else if (addrHighlightIdx.value >= list.length) {
    addrHighlightIdx.value = list.length - 1
  }
})

function onAddrFocus(e: FocusEvent) {
  addrFocused.value = true
  addrDropdownOpen.value = true
  addrHighlightIdx.value = -1
  ;(e.target as HTMLInputElement).select()
}

function onAddrBlur() {
  addrFocused.value = false
  addrDropdownOpen.value = false
  addrHighlightIdx.value = -1
}

function onAddrInput() {
  addrDropdownOpen.value = true
  addrHighlightIdx.value = -1
}

function selectAddrSuggestion(item: BrowserSuggestionItem) {
  addrDropdownOpen.value = false
  addrHighlightIdx.value = -1
  addrBar.value = item.url
  browserHistoryStore.recordPicked(item.url, { title: item.title, favicon: item.favicon })
  navigateActive(item.url)
  addrInput.value?.blur()
}

function onAddrKeydown(e: KeyboardEvent) {
  const list = addrSuggestions.value
  if (e.key === 'ArrowDown') {
    if (!addrDropdownOpen.value) {
      addrDropdownOpen.value = true
    }
    if (list.length > 0) {
      e.preventDefault()
      addrHighlightIdx.value = (addrHighlightIdx.value + 1) % list.length
    }
    return
  }
  if (e.key === 'ArrowUp') {
    if (addrDropdownOpen.value && list.length > 0) {
      e.preventDefault()
      addrHighlightIdx.value = addrHighlightIdx.value <= 0 ? list.length - 1 : addrHighlightIdx.value - 1
    }
    return
  }
  if (e.key === 'Escape') {
    if (addrDropdownOpen.value) {
      e.preventDefault()
      addrDropdownOpen.value = false
      addrHighlightIdx.value = -1
    }
    return
  }
  if (e.key === 'Enter') {
    e.preventDefault()
    if (addrDropdownOpen.value && addrHighlightIdx.value >= 0 && addrHighlightIdx.value < list.length) {
      selectAddrSuggestion(list[addrHighlightIdx.value])
    } else {
      navigateTo()
    }
  }
}

watch(() => activeTab.value?.url, (u) => {
  addrBar.value = u && u !== NEWTAB_URL ? u : ''
}, { immediate: true })
function ensureTabLoadedOnActivate(tabId: string) {
  const tab = tabs.value.find(t => t.id === tabId)
  if (!tab || !tab.url || tab.url === NEWTAB_URL) return
  const wv = webviews[tabId]
  if (!wv) return
  const st = state(tabId)

  if (st.crashed) {
    clearCrashReloadTimer(tabId)
    st.crashed = false
    st.loadError = null
    if (st.crashRecoveryCount < MAX_CRASH_RECOVERIES) {
      st.crashRecoveryCount += 1
    }
    retryTabLoad(tabId)
    return
  }

  if (st.loadError) {
    clearNetworkRetryTimer(tabId)
    retryTabLoad(tabId)
    return
  }

  let currentUrl = ''
  if (st.domReadyOnce) {
    try {
      currentUrl = wv.getURL() || ''
    } catch {
      currentUrl = ''
    }
  }
  const isBlankOrEmpty = !currentUrl || currentUrl === 'about:blank'
  if (st.domReadyOnce && isBlankOrEmpty && !st.isLoading) {
    retryTabLoad(tabId)
    return
  }

  // Only fall back to loadURL if mounted for > 8s without ever starting or reaching dom-ready.
  // Never interrupt a freshly mounted webview that is still attaching.
  if (
    !st.domReadyOnce &&
    !st.didStartLoadingOnce &&
    !st.isLoading &&
    st.mountedAt > 0 &&
    Date.now() - st.mountedAt > STUCK_MOUNT_TIMEOUT_MS
  ) {
    try {
      const liveUrl = wv.getURL?.() || ''
      if (!liveUrl || liveUrl === 'about:blank') {
        void wv.loadURL?.(normalizeUrl(tab.url))?.catch(() => {})
      }
    } catch {
      // Guest not attached yet; onDomReady will verify.
    }
  }
}

watch(
  [
    activeTabId,
    () => browserStore.activeProjectId === props.projectId,
    () => !getActiveGlobalViewId(),
    () => !remoteStore.active
  ],
  ([tabId, isPanelActive, noGlobalView, noRemote]) => {
    hoverUrl.value = ''
    popoverOpen.value = false
    if (findOpen.value) closeFind()
    if (isPanelActive && noGlobalView && noRemote && tabId) {
      ensureTabLoadedOnActivate(tabId)
    }
  },
  { flush: 'post' }
)

// Bookmarks
const canBookmarkActive = computed(() => {
  const u = activeTab.value?.url
  return !!u && u !== NEWTAB_URL
})
const isBookmarked = computed(() => {
  const u = activeTab.value?.url
  return !!u && u !== NEWTAB_URL && bookmarkStore.isBookmarked(u)
})
const rootBookmarks = computed(() => bookmarkStore.bookmarks.filter(b => !b.folder))

function handleWindowOnline() {
  for (const tab of tabs.value) {
    if (!tab.url || tab.url === NEWTAB_URL) continue
    if (!webviews[tab.id]) continue
    const st = state(tab.id)
    if (st.loadError || st.crashed) {
      st.networkRetryCount = 0
      clearNetworkRetryTimer(tab.id)
      retryTabLoad(tab.id)
    }
  }
}

let unsubDownloadCreated: (() => void) | null = null

function handleDownloadCreatedForTabCleanup(item: { url: string; fromWebContentsId?: number }) {
  if (!item.fromWebContentsId) return
  for (const tab of tabs.value) {
    const wv = webviews[tab.id]
    if (!wv) continue
    let wcId: number | undefined
    try {
      wcId = wv.getWebContentsId?.()
    } catch {
      wcId = undefined
    }
    if (wcId !== item.fromWebContentsId) continue
    const st = state(tab.id)
    const createdRecently = st.mountedAt > 0 && Date.now() - st.mountedAt <= 4000
    const titleEmptyOrMatchesUrl = !tab.title || tab.title === item.url || tab.title === tab.url
    if (createdRecently && !st.hasCommittedNonBlankNav && titleEmptyOrMatchesUrl && tabs.value.length > 1) {
      browserStore.closeTab(tab.id, props.projectId)
    }
    break
  }
}

onMounted(async () => {
  window.addEventListener('online', handleWindowOnline)
  unsubDownloadCreated = browserDownloadsStore.onDownloadCreated(handleDownloadCreatedForTabCleanup)
  await bookmarkStore.load()
  await browserHistoryStore.load()
})

// Bookmark edit popover (star click / Cmd+D)
const popoverOpen = ref(false)
const popoverTitleInput = ref<HTMLInputElement | null>(null)
const popoverForm = reactive<{ id: string; title: string; url: string; folder: string }>({
  id: '',
  title: '',
  url: '',
  folder: ''
})

function onBookmarkButtonClick() {
  const tab = activeTab.value
  if (!tab || !tab.url || tab.url === NEWTAB_URL) return
  if (popoverOpen.value) {
    popoverOpen.value = false
    return
  }
  const existing = bookmarkStore.findByUrl(tab.url)
  const item = existing ?? bookmarkStore.addBookmark({
    title: tab.title || tab.url,
    url: tab.url,
    favicon: tab.favicon
  })
  popoverForm.id = item.id
  popoverForm.title = item.title
  popoverForm.url = item.url
  popoverForm.folder = item.folder || ''
  popoverOpen.value = true
  void nextTick(() => {
    popoverTitleInput.value?.focus()
    popoverTitleInput.value?.select()
  })
}

function savePopover() {
  if (!popoverForm.id) return
  bookmarkStore.updateBookmark(popoverForm.id, {
    title: popoverForm.title,
    url: popoverForm.url,
    folder: popoverForm.folder
  })
  popoverOpen.value = false
}

function removePopoverBookmark() {
  if (popoverForm.id) bookmarkStore.removeBookmark(popoverForm.id)
  popoverOpen.value = false
}

// Bookmarks Manager Drawer
const managerOpen = ref(false)
const bmSearchQuery = ref('')
const bmFolderFilter = ref('')
const bmFormOpen = ref(false)
const bmForm = reactive<{ id: string; title: string; url: string; folder: string }>({
  id: '',
  title: '',
  url: '',
  folder: ''
})

const filteredBookmarks = computed(() => {
  const q = bmSearchQuery.value.trim().toLowerCase()
  return bookmarkStore.bookmarks.filter(b => {
    if (bmFolderFilter.value && (b.folder || '') !== bmFolderFilter.value) return false
    if (!q) return true
    return (
      b.title.toLowerCase().includes(q) ||
      b.url.toLowerCase().includes(q) ||
      (b.folder || '').toLowerCase().includes(q)
    )
  })
})

function toggleManager() {
  managerOpen.value = !managerOpen.value
  if (!managerOpen.value) bmFormOpen.value = false
}

function openManagerForAdd() {
  managerOpen.value = true
  startNewBookmarkForm()
}

function startNewBookmarkForm() {
  const tab = activeTab.value
  bmForm.id = ''
  bmForm.title = tab && tab.url !== NEWTAB_URL ? (tab.title || '') : ''
  bmForm.url = tab && tab.url !== NEWTAB_URL ? tab.url : ''
  bmForm.folder = bmFolderFilter.value || ''
  bmFormOpen.value = true
}

function startEditBookmarkForm(bm: BookmarkItem) {
  managerOpen.value = true
  bmForm.id = bm.id
  bmForm.title = bm.title
  bmForm.url = bm.url
  bmForm.folder = bm.folder || ''
  bmFormOpen.value = true
}

function saveManagerForm() {
  const rawUrl = bmForm.url.trim()
  if (!rawUrl) return
  const normalized = normalizeUrl(rawUrl)
  if (bmForm.id) {
    bookmarkStore.updateBookmark(bmForm.id, {
      title: bmForm.title,
      url: normalized,
      folder: bmForm.folder
    })
  } else {
    bookmarkStore.addBookmark({
      title: bmForm.title,
      url: normalized,
      folder: bmForm.folder
    })
  }
  bmFormOpen.value = false
}

// Drag-to-reorder bookmarks on bar
let dragBmId: string | null = null
function onBmDragStart(e: DragEvent, id: string) {
  dragBmId = id
  if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
}
function onBmDrop(targetId: string) {
  if (dragBmId && dragBmId !== targetId) {
    bookmarkStore.reorderBookmarks(dragBmId, targetId)
  }
  dragBmId = null
}

function openBookmark(url: string, targetTabId?: string) {
  browserHistoryStore.recordPicked(url)
  if (settingsStore.settings.openBookmarksInNewTab) {
    browserStore.openTab(url, props.projectId)
  } else if (targetTabId) {
    navigate(targetTabId, url)
  } else {
    navigateActive(url)
  }
}

function openBookmarkInNewTab(url: string) {
  browserHistoryStore.recordPicked(url)
  browserStore.openTab(url, props.projectId)
}

function openFrequentSite(url: string, targetTabId?: string) {
  const entry = frequentlyVisitedList.value.find(e => e.url === url)
  browserHistoryStore.recordPicked(url, { title: entry?.title, favicon: entry?.favicon })
  if (targetTabId) {
    navigate(targetTabId, url)
  } else {
    navigateActive(url)
  }
}

function openFrequentSiteInNewTab(url: string) {
  const entry = frequentlyVisitedList.value.find(e => e.url === url)
  browserHistoryStore.recordPicked(url, { title: entry?.title, favicon: entry?.favicon })
  browserStore.openTab(url, props.projectId)
}

function hideFrequentSite(url: string) {
  browserHistoryStore.hideFromHome(url)
}

function onFrequentFaviconError(url: string) {
  browserHistoryStore.updateMetadata(url, { favicon: '' })
}

function openFolderMenu(e: MouseEvent, folder: string) {
  const items = bookmarkStore.bookmarks
    .filter(b => b.folder === folder)
    .map(b => ({
      label: b.title,
      action: () => openBookmark(b.url)
    }))
  if (items.length > 0) showMenu(e, items)
}

function showBmMenu(e: MouseEvent, bm: BookmarkItem) {
  showMenu(e, [
    { label: t('common.open'), action: () => navigateActive(bm.url) },
    { label: t('browser.openInNewTab'), action: () => browserStore.openTab(bm.url, props.projectId) },
    { label: t('browser.editBookmark'), action: () => startEditBookmarkForm(bm) },
    { label: t('contextMenu.copyUrl'), action: () => navigator.clipboard.writeText(bm.url) },
    { separator: true },
    { label: t('browser.removeBookmark'), danger: true, action: () => {
      bookmarkStore.removeBookmark(bm.id)
    }}
  ])
}

function bookmarkMonogram(bm: BookmarkItem): string {
  const s = (bm.title || bm.url || '?').trim()
  return s.charAt(0).toUpperCase()
}

const BADGE_PALETTE = [
  '#4f6ef7', '#0ea5e9', '#10b981', '#f59e0b',
  '#ef4444', '#8b5cf6', '#ec4899', '#14b8a6'
]

function monogramColor(seed: string): string {
  let hash = 0
  for (let i = 0; i < seed.length; i++) {
    hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0
  }
  return BADGE_PALETTE[Math.abs(hash) % BADGE_PALETTE.length]
}

function urlMonogram(title: string | undefined, url: string): string {
  const host = extractHostname(url)
  const src = (title && title !== url ? title : host || url).trim()
  return (src.charAt(0) || '?').toUpperCase()
}

function submitStartPageSearch(tabId: string) {
  const q = startPageQuery.value.trim()
  if (!q) return
  startPageQuery.value = ''
  const resolved = normalizeUrl(q)
  browserHistoryStore.recordPicked(resolved)
  navigate(tabId, resolved)
}

// Pointer-based drag-to-reorder tabs (works smoothly inside frameless titlebar
// and over <webview> guests via body.mir-dragging)
const tabbarRef = ref<HTMLElement | null>(null)
const tabEls = new Map<string, HTMLElement>()
function setTabEl(id: string, el: unknown) {
  if (el instanceof HTMLElement) tabEls.set(id, el)
  else tabEls.delete(id)
}

const draggingTabIdx = ref<number | null>(null)
const dragTargetIdx = ref<number | null>(null)
const dragStride = ref(0)
const dragAxis = ref<'x' | 'y'>('x')
const dragGhost = ref<{
  title: string
  favicon?: string
  active: boolean
  pinned: boolean
  x: number
  y: number
  width: number
} | null>(null)

let pendingDrag: {
  idx: number
  tab: BrowserTabState
  axis: 'x' | 'y'
  startX: number
  startY: number
  offsetX: number
  offsetY: number
  left: number
  top: number
  width: number
  stride: number
  slotCenters: number[]
  minSlotIdx: number
  maxSlotIdx: number
  minCoord: number
  maxCoord: number
  moved: boolean
} | null = null
let suppressNextTabClick = false

function onTabbarWheel(e: WheelEvent) {
  if (!tabbarRef.value) return
  if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
    tabbarRef.value.scrollLeft += e.deltaY
  }
}

watch(
  [activeTabId, () => tabs.value.length, verticalTabs],
  async ([id, , isVertical]) => {
    if (isVertical || !id) return
    await nextTick()
    const el = tabEls.get(id)
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  },
  { flush: 'post' }
)

function tabDragStyle(idx: number): Record<string, string> | undefined {
  const from = draggingTabIdx.value
  const to = dragTargetIdx.value
  if (from === null || to === null) return undefined
  if (idx === from) return { opacity: '0', pointerEvents: 'none' }
  const stride = dragStride.value
  const fn = dragAxis.value === 'y' ? 'translateY' : 'translateX'
  if (from < to && idx > from && idx <= to) {
    return { transform: `${fn}(${-stride}px)` }
  }
  if (from > to && idx >= to && idx < from) {
    return { transform: `${fn}(${stride}px)` }
  }
  return { transform: `${fn}(0px)` }
}

function computeTargetSlot(ghostCenter: number, slotCenters: number[], minIdx: number, maxIdx: number): number {
  let best = minIdx
  let bestDist = Infinity
  for (let i = minIdx; i <= maxIdx && i < slotCenters.length; i++) {
    const d = Math.abs(ghostCenter - slotCenters[i])
    if (d < bestDist) {
      bestDist = d
      best = i
    }
  }
  return best
}

function onTabMouseDown(e: MouseEvent, idx: number, tab: BrowserTabState) {
  if (e.button !== 0) return
  const target = e.target as HTMLElement | null
  if (target?.closest('.bp-tab-close') || target?.closest('.bp-vtab-pin')) return
  const axis: 'x' | 'y' = verticalTabs.value ? 'y' : 'x'
  const el = tabEls.get(tab.id)
  const rect = el?.getBoundingClientRect()
  const slotRects = tabs.value.map(t => tabEls.get(t.id)?.getBoundingClientRect())
  const pinnedCount = tabs.value.filter(t => t.pinned).length
  const minSlotIdx = tab.pinned ? 0 : pinnedCount
  const maxSlotIdx = tab.pinned ? Math.max(0, pinnedCount - 1) : Math.max(0, tabs.value.length - 1)

  if (axis === 'y') {
    const slotCenters = slotRects.map((r, i) => (r ? r.top + r.height / 2 : i * 32))
    const firstTop = slotRects[minSlotIdx]?.top ?? (rect?.top ?? 0)
    const lastRect = slotRects[maxSlotIdx]
    const height = rect ? rect.height : 30
    const maxY = lastRect ? lastRect.bottom - height : firstTop + 400
    pendingDrag = {
      idx,
      tab,
      axis,
      startX: e.clientX,
      startY: e.clientY,
      offsetX: rect ? e.clientX - rect.left : 60,
      offsetY: rect ? e.clientY - rect.top : 15,
      left: rect ? rect.left : 8,
      top: rect ? rect.top : 4,
      width: rect ? rect.width : verticalTabWidth.value - 16,
      stride: height + 2,
      slotCenters,
      minSlotIdx,
      maxSlotIdx,
      minCoord: firstTop - 4,
      maxCoord: maxY + 4,
      moved: false
    }
  } else {
    const slotCenters = slotRects.map((r, i) => (r ? r.left + r.width / 2 : i * 140))
    const firstLeft = slotRects[minSlotIdx]?.left ?? (rect?.left ?? 0)
    const lastRect = slotRects[maxSlotIdx]
    const width = rect ? rect.width : 140
    const maxX = lastRect ? lastRect.right - width : firstLeft + 400
    pendingDrag = {
      idx,
      tab,
      axis,
      startX: e.clientX,
      startY: e.clientY,
      offsetX: rect ? e.clientX - rect.left : 60,
      offsetY: rect ? e.clientY - rect.top : 15,
      left: rect ? rect.left : 0,
      top: rect ? rect.top : 4,
      width,
      stride: width + 4,
      slotCenters,
      minSlotIdx,
      maxSlotIdx,
      minCoord: firstLeft - 8,
      maxCoord: maxX + 8,
      moved: false
    }
  }
  window.addEventListener('mousemove', onTabPointerMove)
  window.addEventListener('mouseup', onTabPointerUp)
  window.addEventListener('keydown', onTabDragKeyDown)
  window.addEventListener('blur', cleanupTabDrag)
}

function onTabDragKeyDown(e: KeyboardEvent) {
  if (e.key === 'Escape' && pendingDrag?.moved) {
    e.preventDefault()
    e.stopPropagation()
    cleanupTabDrag()
  }
}

function onTabPointerMove(e: MouseEvent) {
  if (!pendingDrag) return
  const dx = e.clientX - pendingDrag.startX
  const dy = e.clientY - pendingDrag.startY
  if (!pendingDrag.moved) {
    if (Math.hypot(dx, dy) < 5) return
    pendingDrag.moved = true
    dragAxis.value = pendingDrag.axis
    draggingTabIdx.value = pendingDrag.idx
    dragTargetIdx.value = pendingDrag.idx
    dragStride.value = pendingDrag.stride
    document.body.classList.add('mir-dragging')
    document.body.style.cursor = 'grabbing'
  }
  if (pendingDrag.axis === 'y') {
    const rawY = e.clientY - pendingDrag.offsetY
    const clampedY = Math.max(pendingDrag.minCoord, Math.min(pendingDrag.maxCoord, rawY))
    const height = pendingDrag.stride - 2
    dragGhost.value = {
      title: pendingDrag.tab.title || pendingDrag.tab.url || t('browser.newTab'),
      favicon: pendingDrag.tab.favicon,
      active: pendingDrag.tab.id === activeTabId.value,
      pinned: Boolean(pendingDrag.tab.pinned),
      x: pendingDrag.left,
      y: clampedY,
      width: pendingDrag.width
    }
    dragTargetIdx.value = computeTargetSlot(
      clampedY + height / 2,
      pendingDrag.slotCenters,
      pendingDrag.minSlotIdx,
      pendingDrag.maxSlotIdx
    )
  } else {
    const rawX = e.clientX - pendingDrag.offsetX
    const clampedX = Math.max(pendingDrag.minCoord, Math.min(pendingDrag.maxCoord, rawX))
    dragGhost.value = {
      title: pendingDrag.tab.title || pendingDrag.tab.url || t('browser.newTab'),
      favicon: pendingDrag.tab.favicon,
      active: pendingDrag.tab.id === activeTabId.value,
      pinned: Boolean(pendingDrag.tab.pinned),
      x: clampedX,
      y: pendingDrag.top,
      width: pendingDrag.width
    }
    dragTargetIdx.value = computeTargetSlot(
      clampedX + pendingDrag.width / 2,
      pendingDrag.slotCenters,
      pendingDrag.minSlotIdx,
      pendingDrag.maxSlotIdx
    )
  }
}

function cleanupTabDrag() {
  window.removeEventListener('mousemove', onTabPointerMove)
  window.removeEventListener('mouseup', onTabPointerUp)
  window.removeEventListener('keydown', onTabDragKeyDown)
  window.removeEventListener('blur', cleanupTabDrag)
  document.body.classList.remove('mir-dragging')
  document.body.style.cursor = ''
  pendingDrag = null
  draggingTabIdx.value = null
  dragTargetIdx.value = null
  dragStride.value = 0
  dragGhost.value = null
}

function onTabPointerUp() {
  if (!pendingDrag) return
  const wasMoved = pendingDrag.moved
  const fromIdx = pendingDrag.idx
  const toIdx = dragTargetIdx.value
  cleanupTabDrag()
  if (wasMoved) {
    suppressNextTabClick = true
    setTimeout(() => { suppressNextTabClick = false }, 0)
    if (toIdx !== null && toIdx !== fromIdx) {
      browserStore.reorderTabs(fromIdx, toIdx, props.projectId)
    }
  }
}

function onTabClick(tabId: string) {
  if (suppressNextTabClick) return
  browserStore.setActiveTab(tabId, props.projectId)
}

function showTabMenu(e: MouseEvent, tab: BrowserTabState) {
  showMenu(e, [
    { label: tab.pinned ? t('browser.unpinTab') : t('browser.pinTab'), action: () => browserStore.togglePinTab(tab.id, props.projectId) },
    // 「不休眠」：勾选 = 该标签的 webview 后台也不节流（全速）；未勾选（默认）= 隐藏/失焦时
    // 恢复正常后台节流。勾选态用菜单项的 ✓ 体现（轻量纯文字，不加角标）。
    {
      label: t('browser.keepAwake'),
      checked: tab.keepAwake === true,
      action: () => browserStore.toggleTabKeepAwake(tab.id, props.projectId)
    },
    { label: t('browser.reload'), action: () => {
      if (tab.url) webviews[tab.id]?.loadURL(tab.url)
      else webviews[tab.id]?.reload()
    }},
    { label: t('browser.duplicateTab'), action: () => browserStore.duplicateTab(tab.id, props.projectId) },
    { label: t('browser.copyUrl'), action: () => navigator.clipboard.writeText(tab.url || '') },
    { separator: true },
    { label: t('browser.closeOthers'), action: () => browserStore.closeOtherTabs(tab.id, props.projectId) },
    { label: verticalTabs.value ? t('browser.closeBelow') : t('browser.closeToRight'), action: () => browserStore.closeTabsToRight(tab.id, props.projectId) },
    { label: t('tab.close'), danger: true, action: () => browserStore.closeTab(tab.id, props.projectId) },
    { separator: true },
    { label: verticalTabs.value ? t('browser.switchToHorizontalTabs') : t('browser.switchToVerticalTabs'), action: toggleVerticalTabs }
  ])
}

function openNewTabAndFocus() {
  browserStore.openTab(undefined, props.projectId)
  void nextTick(() => addrInput.value?.focus())
}

function normalizeUrl(raw: string): string {
  let u = raw.trim()
  if (!u.startsWith('http://') && !u.startsWith('https://') && !u.startsWith('file://')) {
    if (u.includes('.') && !u.includes(' ')) u = 'https://' + u
    else u = settingsStore.settings.defaultSearchEngine + encodeURIComponent(u)
  }
  return u
}

function navigate(tabId: string, url: string) {
  const trimmed = url.trim()
  clearAllTabTimers(tabId)
  const st = state(tabId)
  st.crashed = false
  if (trimmed === NEWTAB_URL) {
    st.loadError = null
    browserStore.updateTab(tabId, { url: NEWTAB_URL, title: '' }, props.projectId)
    return
  }
  const u = normalizeUrl(url)
  st.loadError = null
  mountTabWebview(tabId)
  const curTab = tabs.value.find(t => t.id === tabId)
  // If transitioning out of the built-in Start Page, seed initialSrcs before
  // updating tab.url so the newly mounted <webview> loads `u` immediately.
  if (curTab?.url === NEWTAB_URL || !initialSrcs[tabId]) {
    initialSrcs[tabId] = u
  }
  // Record the URL the user asked for as the display/persisted URL before loading;
  // redirects will not overwrite it.
  browserStore.updateTab(tabId, { url: u }, props.projectId)
  void webviews[tabId]?.loadURL(u)?.catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err)
    if (/ERR_ABORTED|-3/.test(msg)) return
  })
}

function retryTabLoad(tabId: string) {
  clearAllTabTimers(tabId)
  const st = state(tabId)
  st.crashed = false
  st.loadError = null
  const t = tabs.value.find(tab => tab.id === tabId)
  const wv = webviews[tabId]
  let currentUrl = ''
  if (wv && st.domReadyOnce) {
    try {
      currentUrl = wv.getURL() || ''
    } catch {
      currentUrl = ''
    }
  }
  const targetUrl = (!currentUrl || currentUrl === 'about:blank')
    ? (t?.url && t.url !== NEWTAB_URL ? t.url : '')
    : (t?.url && t.url !== NEWTAB_URL ? t.url : currentUrl)
  if (targetUrl && wv) {
    void wv.loadURL(normalizeUrl(targetUrl))?.catch(() => {})
  } else {
    wv?.reload()
  }
}

function goHome() {
  if (!activeTab.value) return
  navigate(activeTab.value.id, browserStore.resolveHomeUrl())
}

function navigateTo() {
  if (!activeTab.value) return
  const raw = addrBar.value.trim()
  if (!raw) return
  addrDropdownOpen.value = false
  addrHighlightIdx.value = -1
  const resolved = normalizeUrl(raw)
  browserHistoryStore.recordPicked(resolved)
  navigate(activeTab.value.id, resolved)
  addrInput.value?.blur()
}

function navigateActive(url: string) {
  if (!activeTab.value) return
  navigate(activeTab.value.id, url)
}

function goBack() { webviews[activeTabId.value ?? '']?.goBack() }
function goForward() { webviews[activeTabId.value ?? '']?.goForward() }
function stopLoading() { webviews[activeTabId.value ?? '']?.stop() }
function reload() {
  const id = activeTabId.value
  if (!id) return
  const t = tabs.value.find(t => t.id === id)
  // Reload the intended URL (not the current redirect target) so SSO wrappers
  // re-run their redirect chain instead of breaking.
  if (t?.url) webviews[id]?.loadURL(t.url)
  else webviews[id]?.reload()
}
function hardReload() {
  const id = activeTabId.value
  if (!id) return
  webviews[id]?.reloadIgnoringCache()
}

function setZoom(next: number) {
  const id = activeTabId.value
  if (!id) return
  const clamped = Math.round(Math.max(0.25, Math.min(3.0, next)) * 100) / 100
  state(id).zoomFactor = clamped
  webviews[id]?.setZoomFactor(clamped)
}
function zoomIn() { setZoom(activeState.value.zoomFactor + 0.1) }
function zoomOut() { setZoom(activeState.value.zoomFactor - 0.1) }
function resetZoom() { setZoom(1) }

// In-page find
const findOpen = ref(false)
const findQuery = ref('')
const findActive = ref(0)
const findTotal = ref(0)
const findInput = ref<HTMLInputElement | null>(null)

function openFind() {
  findOpen.value = true
  void nextTick(() => {
    findInput.value?.focus()
    findInput.value?.select()
  })
}
function runFind(forward: boolean, findNext: boolean) {
  const id = activeTabId.value
  const wv = id ? webviews[id] : null
  if (!wv) return
  if (!findQuery.value) {
    findActive.value = 0
    findTotal.value = 0
    wv.stopFindInPage('clearSelection')
    return
  }
  wv.findInPage(findQuery.value, { forward, findNext })
}
function closeFind() {
  findOpen.value = false
  findActive.value = 0
  findTotal.value = 0
  const id = activeTabId.value
  if (id) webviews[id]?.stopFindInPage('clearSelection')
}
function onFoundInPage(id: string, e: FoundInPageEvent) {
  if (id !== activeTabId.value) return
  findActive.value = e.result.activeMatchOrdinal ?? 0
  findTotal.value = e.result.matches ?? 0
}

// Hover link preview
const hoverUrl = ref('')
function onUpdateTargetUrl(id: string, e: UpdateTargetUrlEvent) {
  if (id !== activeTabId.value) return
  hoverUrl.value = e.url || ''
}
function onIpcMessage(tabId: string, e: any) {
  if (e?.channel !== USERSCRIPT_HOST_CHANNEL) return
  const msg = e.args?.[0] as UserScriptHostMessage | undefined
  if (msg?.type === 'menu') {
    userScriptCommandsByTab[tabId] = Array.isArray(msg.commands) ? msg.commands : []
  }
}

const activeUserScriptCommands = computed(() => {
  const id = activeTabId.value
  if (!id) return [] as UserScriptMenuCommand[]
  return userScriptCommandsByTab[id] ?? []
})

function runUserScriptCommand(tabId: string, cmd: UserScriptMenuCommand) {
  const key = `${cmd.scriptId}::${cmd.id}`
  const code =
    `(function(){try{var f=window.__mirUserScriptMenu&&window.__mirUserScriptMenu[${JSON.stringify(key)}];` +
    `if(typeof f==='function')f()}catch(err){console.error('[userscript] 菜单命令执行失败',err)}})()`
  void webviews[tabId]?.executeJavaScript(code).catch(() => {})
}

function showUserScriptMenu(e: MouseEvent) {
  const tabId = activeTabId.value
  if (!tabId) return
  const items = [
    ...activeUserScriptCommands.value.map(cmd => ({
      label: `${cmd.scriptName} · ${cmd.title}`,
      action: () => runUserScriptCommand(tabId, cmd)
    })),
    {
      label: t('userscripts.manageMenuItem'),
      action: () => openPluginManager('userscripts')
    }
  ]
  showMenu(e, items)
}

function openDevTools() { webviews[activeTabId.value ?? '']?.openDevTools() }

function onStartLoading(id: string) {
  const st = state(id)
  st.didStartLoadingOnce = true
  st.isLoading = true
  // 新文档开始加载：上一页的脚本菜单作废，等本页脚本重新注册
  userScriptCommandsByTab[id] = []
}
function onStopLoading(id: string) { state(id).isLoading = false }

function onDomReady(id: string) {
  const st = state(id)
  st.domReadyOnce = true
  st.crashed = false
  st.crashRecoveryCount = 0
  st.networkRetryCount = 0
  clearAllTabTimers(id)
  injectSlimScrollbar(webviews[id])
  const tab = tabs.value.find(t => t.id === id)
  if (tab && tab.url && tab.url !== NEWTAB_URL && !st.loadError) {
    try {
      const currentUrl = webviews[id]?.getURL() || ''
      if (!currentUrl || currentUrl === 'about:blank') {
        void webviews[id]?.loadURL(normalizeUrl(tab.url))?.catch(() => {})
      }
    } catch {
      // Ignore if guest is not ready
    }
  }
}

function onRenderProcessGone(id: string, e?: any) {
  const reason = e?.details?.reason || e?.reason || 'crashed'
  if (reason === 'clean-exit') return
  const st = state(id)
  if (st.crashed) return
  st.isLoading = false
  st.crashed = true

  if (st.crashRecoveryCount >= MAX_CRASH_RECOVERIES) {
    st.loadError = {
      code: -1,
      description: `Renderer process ${reason}`,
      url: tabs.value.find(t => t.id === id)?.url || ''
    }
    return
  }

  if (isTabVisibleInForeground(id)) {
    st.crashRecoveryCount += 1
    clearCrashReloadTimer(id)
    const timer = setTimeout(() => {
      crashReloadTimers.delete(id)
      if (!state(id).crashed) return
      retryTabLoad(id)
    }, CRASH_FOREGROUND_RELOAD_DELAY_MS)
    crashReloadTimers.set(id, timer)
  }
  // If in background, keep st.crashed = true so ensureTabLoadedOnActivate() reloads seamlessly on switch-back.
}

function onFailLoad(id: string, e: DidFailLoadEvent) {
  if (!e.isMainFrame || e.errorCode === -3) return
  const st = state(id)
  st.isLoading = false
  st.loadError = {
    code: Number(e.errorCode) || 0,
    description: String(e.errorDescription || ''),
    url: String(e.validatedURL || tabs.value.find(t => t.id === id)?.url || '')
  }

  // Exponential backoff auto-retry for transient network failures in background
  if (!isTabVisibleInForeground(id) && st.networkRetryCount < NETWORK_RETRY_DELAYS_MS.length) {
    const delay = NETWORK_RETRY_DELAYS_MS[st.networkRetryCount]
    st.networkRetryCount += 1
    clearNetworkRetryTimer(id)
    const timer = setTimeout(() => {
      networkRetryTimers.delete(id)
      if (!state(id).loadError) return
      retryTabLoad(id)
    }, delay)
    networkRetryTimers.set(id, timer)
  }
}

// Link click / location.href change — this is the user-visible intended URL.
function onWillNavigate(id: string, e: WillNavigateEvent) {
  const url = e?.url
  if (url && url !== 'about:blank') {
    state(id).loadError = null
    browserStore.updateTab(id, { url }, props.projectId)
  }
}

// A server-side redirect happened; mark the tab so did-navigate keeps the URL.
function onRedirectNavigation(id: string, e: DidRedirectNavigationEvent) {
  if (e?.isMainFrame) {
    redirecting.add(id)
    state(id).loadError = null
  }
}

function onNavigated(id: string, e: DidNavigateEvent) {
  const url = e?.url
  const st = state(id)
  if (url && url !== 'about:blank') {
    st.hasCommittedNonBlankNav = true
    st.crashed = false
    st.crashRecoveryCount = 0
    st.networkRetryCount = 0
    clearAllTabTimers(id)
    st.loadError = null
    if (redirecting.has(id)) {
      redirecting.delete(id)
      // Intended URL already recorded (via navigate/will-navigate); do not
      // overwrite it with the redirect target.
      const intended = tabs.value.find(t => t.id === id)?.url || url
      browserHistoryStore.recordVisit(intended, { tabId: id })
    } else {
      browserStore.updateTab(id, { url }, props.projectId)
      browserHistoryStore.recordVisit(url, { tabId: id })
    }
  }
  st.canGoBack = webviews[id]?.canGoBack() ?? false
  st.canGoForward = webviews[id]?.canGoForward() ?? false
}

// In-page navigation (hash change / history.pushState) — keep address bar in sync.
function onNavigatedInPage(id: string, e: DidNavigateInPageEvent) {
  const url = e?.url
  if (url && url !== 'about:blank' && e?.isMainFrame) {
    state(id).loadError = null
    browserStore.updateTab(id, { url }, props.projectId)
    browserHistoryStore.recordVisit(url, { tabId: id })
  }
}

function onTitleUpdated(id: string, e: PageTitleUpdatedEvent) {
  const title = e?.title
  if (!title) return
  browserStore.updateTab(id, { title }, props.projectId)
  const tab = tabs.value.find(t => t.id === id)
  if (tab?.url && tab.url !== NEWTAB_URL) {
    browserHistoryStore.updateMetadata(tab.url, { title })
  }
  const parsed = parseUnreadCount(title)
  if (parsed !== null && parsed > 0) {
    browserStore.setTabUnread(id, parsed)
  } else if (browserStore.getTabUnread(id) > 0) {
    browserStore.clearTabUnread(id)
  }
}

function onFaviconUpdated(id: string, e: PageFaviconUpdatedEvent) {
  const favicon = e?.favicons?.[0]
  if (favicon) {
    browserStore.updateTab(id, { favicon }, props.projectId)
    const tab = tabs.value.find(t => t.id === id)
    if (tab?.url && tab.url !== NEWTAB_URL) {
      browserHistoryStore.updateMetadata(tab.url, { favicon })
    }
  }
}

// Ctrl/Cmd+R / F5 → reload the active tab only (signal from main process).
watch(() => browserReloadBus.nonce, () => {
  if (browserStore.activeProjectId === props.projectId) reload()
})

// Standard browser shortcut bus (dispatched by App.vue)
watch(() => browserActionBus.nonce, () => {
  if (browserStore.activeProjectId !== props.projectId) return
  switch (browserActionBus.action) {
    case 'reload': reload(); break
    case 'hard-reload': hardReload(); break
    case 'focus-address': void nextTick(() => { addrInput.value?.focus(); addrInput.value?.select() }); break
    case 'back': goBack(); break
    case 'forward': goForward(); break
    case 'find': openFind(); break
    case 'bookmark': onBookmarkButtonClick(); break
    case 'zoom-in': zoomIn(); break
    case 'zoom-out': zoomOut(); break
    case 'zoom-reset': resetZoom(); break
  }
})

onUnmounted(() => {
  window.removeEventListener('online', handleWindowOnline)
  if (unsubDownloadCreated) {
    unsubDownloadCreated()
    unsubDownloadCreated = null
  }
  clearTabPrewarmTimer()
  for (const timer of crashReloadTimers.values()) clearTimeout(timer)
  crashReloadTimers.clear()
  for (const timer of networkRetryTimers.values()) clearTimeout(timer)
  networkRetryTimers.clear()
  cleanupTabDrag()
  for (const id of Object.keys(webviews)) delete webviews[id]
})
</script>

<style scoped>
.browser-panel {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-primary);
}
.bp-tabbar {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 0 10px;
  width: 100%;
  min-width: 0;
  height: 100%;
  background: transparent;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
  flex-shrink: 1;
  -webkit-app-region: drag;
}
.bp-tabbar::-webkit-scrollbar {
  display: none;
}
/* Same sizing/alignment as project TabBar tabs */
.bp-tab {
  position: relative;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 0 10px;
  height: 30px;
  margin: 4px 0;
  min-width: 100px;
  font-size: var(--text-sm);
  line-height: var(--leading-sm);
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  max-width: 200px;
  white-space: nowrap;
  flex-shrink: 0;
  user-select: none;
  -webkit-app-region: no-drag;
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease, border-color var(--transition-fast) ease, opacity var(--transition-fast) ease, transform var(--transition-fast) ease;
}
.bp-tab:hover { background: var(--bg-hover); color: var(--text-primary); }
.bp-tabbar.is-reordering .bp-tab {
  transition: transform 160ms cubic-bezier(0.2, 0, 0, 1);
}
.bp-tab.active {
  background: var(--bg-primary);
  color: var(--text-primary);
  font-weight: 500;
  border-color: var(--border-hairline);
  box-shadow: var(--shadow-1);
}
.bp-tab.pinned {
  min-width: 34px;
  max-width: 34px;
  padding: 0;
  justify-content: center;
}
.bp-tab.pinned.pinned-divider {
  margin-right: 6px;
}
.bp-tab.pinned.pinned-divider::after {
  content: '';
  position: absolute;
  right: -6px;
  top: 7px;
  bottom: 7px;
  width: 1px;
  background: var(--border-subtle);
  pointer-events: none;
}
.bp-titlebar-caption {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  width: 100%;
  height: 100%;
  padding: 0 12px;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  min-width: 0;
  pointer-events: none;
  user-select: none;
  -webkit-app-region: drag;
}
.bp-titlebar-caption-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 480px;
}
.bp-tab-favicon {
  width: 14px;
  height: 14px;
  border-radius: 3px;
  flex-shrink: 0;
  object-fit: contain;
}
.bp-tab-globe {
  color: var(--text-faint);
  flex-shrink: 0;
}
.bp-tab.active .bp-tab-globe { color: var(--accent-strong); }
.bp-tab-spinner {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  border: 2px solid var(--border-strong);
  border-top-color: var(--accent);
  animation: bp-spin 0.7s linear infinite;
  flex-shrink: 0;
}
.bp-tab.active .bp-tab-spinner {
  border-color: var(--border-strong);
  border-top-color: var(--accent-strong);
}
@keyframes bp-spin {
  to { transform: rotate(360deg); }
}
.bp-tab-title {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.bp-tab-unread {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 15px;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--text-warning);
  color: #fff;
  font-size: 10px;
  font-weight: 600;
  line-height: 1;
  flex-shrink: 0;
}
.bp-tab-unread.compact {
  position: absolute;
  top: 2px;
  right: 2px;
  min-width: 13px;
  height: 13px;
  padding: 0 3px;
  font-size: 9px;
}
.bp-tab-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: var(--radius-xs);
  color: var(--text-faint);
  cursor: pointer;
  opacity: 0;
  -webkit-app-region: no-drag;
  transition: opacity var(--transition-fast) ease, background var(--transition-fast) ease, color var(--transition-fast) ease;
}
.bp-tab:hover .bp-tab-close,
.bp-tab.active .bp-tab-close { opacity: 1; }
.bp-tab.active .bp-tab-close { color: var(--text-secondary); opacity: 0.8; }
.bp-tab.active .bp-tab-close:hover { background: var(--bg-hover); color: var(--text-danger); opacity: 1; }
.bp-tab-close:hover { background: var(--bg-hover); color: var(--text-danger); }
.bp-new-tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
  cursor: pointer;
  flex-shrink: 0;
  -webkit-app-region: no-drag;
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease;
}
.bp-new-tab:hover { background: var(--bg-hover); color: var(--text-primary); }
.bp-toolbar {
  display: flex;
  align-items: center;
  gap: 4px;
  height: 40px;
  padding: 0 10px;
  background: var(--bg-primary);
  border-bottom: 1px solid var(--border-hairline);
  flex-shrink: 0;
}
.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
  cursor: pointer;
  flex-shrink: 0;
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease;
}
.icon-btn:hover { background: var(--bg-hover); color: var(--text-primary); }
.icon-btn:disabled { opacity: 0.35; cursor: default; }
.icon-btn:disabled:hover { background: none; }
.bp-addr-wrap {
  position: relative;
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
}
.bp-url-input {
  width: 100%;
  min-width: 0;
  height: 28px;
  font-size: var(--text-sm);
  padding: 0 12px;
  background: var(--bg-tertiary);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-pill);
  color: var(--text-primary);
  outline: none;
  transition: border-color var(--transition-fast) ease, background var(--transition-fast) ease, box-shadow var(--transition-fast) ease;
}
.bp-url-input:focus {
  background: var(--bg-secondary);
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
}
.bp-addr-dropdown {
  position: absolute;
  top: calc(100% + 5px);
  left: 0;
  right: 0;
  z-index: 40;
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-panel);
  padding: 4px;
  max-height: 360px;
  overflow-y: auto;
}
.bp-addr-option {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 6px 9px;
  border-radius: var(--radius-sm);
  cursor: pointer;
  transition: background var(--transition-fast) ease;
}
.bp-addr-option:hover,
.bp-addr-option.highlighted {
  background: var(--bg-hover);
}
.bp-addr-option.highlighted {
  box-shadow: inset 2px 0 0 var(--accent);
}
.bp-addr-opt-favicon {
  width: 16px;
  height: 16px;
  border-radius: 3px;
  flex-shrink: 0;
  object-fit: contain;
}
.bp-addr-opt-badge {
  width: 18px;
  height: 18px;
  border-radius: 4px;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: #fff;
  font-size: 10px;
  font-weight: 600;
}
.bp-addr-opt-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.bp-addr-opt-top {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}
.bp-addr-opt-title {
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bp-addr-opt-star {
  color: var(--text-warning);
  flex-shrink: 0;
}
.bp-addr-opt-url {
  font-size: var(--text-2xs);
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bp-addr-opt-meta {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.bp-addr-opt-count,
.bp-addr-opt-visits {
  font-size: var(--text-3xs);
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  font-variant-numeric: tabular-nums;
}
.bp-addr-opt-count {
  background: var(--accent-soft);
  color: var(--text-accent);
  font-weight: 600;
}
.bp-addr-opt-visits {
  background: var(--bg-tertiary);
  color: var(--text-faint);
}
.bp-zoom-pill {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-accent);
  background: var(--accent-soft);
  border: 1px solid transparent;
  border-radius: var(--radius-pill);
  padding: 1px 8px;
  flex-shrink: 0;
}
.bp-zoom-pill:hover { background: var(--bg-hover); color: var(--text-primary); }
.bookmarked { color: var(--text-warning); }
.icon-btn.active { background: var(--accent-soft); color: var(--text-accent); }
.bp-bookmarks-bar {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 10px;
  background: var(--bg-primary);
  border-bottom: 1px solid var(--border-hairline);
  overflow-x: auto;
  flex-shrink: 0;
}
.bp-bookmark-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  font-size: var(--text-xs);
  cursor: pointer;
  border-radius: var(--radius-xs);
  white-space: nowrap;
  color: var(--text-secondary);
  max-width: 160px;
}
.bp-bookmark-item span {
  overflow: hidden;
  text-overflow: ellipsis;
}
.bp-bookmark-item:hover { background: var(--bg-hover); color: var(--text-primary); }
.bp-bookmark-folder {
  background: var(--bg-secondary);
  border: 1px solid var(--border-subtle);
  font-weight: 500;
}
.bp-bm-favicon {
  width: 13px;
  height: 13px;
  border-radius: 2px;
  flex-shrink: 0;
  object-fit: contain;
}
.bp-bm-globe { color: var(--text-faint); flex-shrink: 0; }

.bd-trigger-btn {
  position: relative;
}
.bd-trigger-btn.pulse {
  color: var(--accent-strong, var(--accent-color));
}
.bd-trigger-badge {
  position: absolute;
  top: -2px;
  right: -3px;
  min-width: 14px;
  height: 14px;
  padding: 0 3px;
  border-radius: 999px;
  background: var(--accent-strong, var(--accent-color));
  color: #fff;
  font-size: 9px;
  font-weight: 600;
  line-height: 14px;
  text-align: center;
  pointer-events: none;
}

/* Bookmark Edit Popover */
.bp-bookmark-popover {
  position: absolute;
  top: calc(var(--titlebar-height) + 6px);
  right: 14px;
  z-index: 30;
  width: 290px;
  padding: 14px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-panel);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.bp-pop-title {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-primary);
}
.bp-pop-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.bp-pop-field label {
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
.bp-pop-field input {
  font-size: var(--text-sm);
  padding: 5px 8px;
}
.bp-pop-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 2px;
}
.bp-pop-btn {
  padding: 5px 12px;
  font-size: var(--text-xs);
}

/* Built-in Start Page (mir://newtab) */
.bp-newtab {
  width: 100%;
  height: 100%;
  overflow-y: auto;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 32px 24px;
  background: var(--bg-primary);
}
.bp-newtab-inner {
  width: 100%;
  max-width: 680px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 24px;
}
.bp-newtab-brand {
  font-size: calc(var(--base-font-size) * 2);
  font-weight: 700;
  letter-spacing: 0.12em;
  color: var(--text-primary);
  opacity: 0.9;
}
.bp-newtab-search {
  width: 100%;
  max-width: 520px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 4px 14px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-pill);
  box-shadow: var(--shadow-1);
}
.bp-newtab-search:focus-within {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
}
.bp-newtab-search-icon { color: var(--text-faint); flex-shrink: 0; }
.bp-newtab-input {
  flex: 1;
  border: none;
  background: transparent;
  padding: 8px 4px;
  font-size: var(--text-md);
  box-shadow: none;
}
.bp-newtab-input:focus { border: none; box-shadow: none; background: transparent; }
.bp-newtab-section-head {
  width: 100%;
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-faint);
  text-transform: uppercase;
  letter-spacing: 0.06em;
}
.bp-frequent-grid {
  width: 100%;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(120px, 1fr));
  gap: 10px;
}
.bp-freq-card {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 12px 10px 10px;
  border-radius: var(--radius-md);
  background: var(--bg-secondary);
  border: 1px solid var(--border-hairline);
  cursor: pointer;
  transition: background var(--transition-fast) ease, border-color var(--transition-fast) ease, transform var(--transition-fast) ease, box-shadow var(--transition-fast) ease;
}
.bp-freq-card:hover {
  background: var(--bg-hover);
  border-color: var(--border-color);
  transform: translateY(-1px);
  box-shadow: var(--shadow-1);
}
.bp-freq-remove {
  position: absolute;
  top: 5px;
  right: 5px;
  width: 18px;
  height: 18px;
  border-radius: var(--radius-xs);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-faint);
  opacity: 0;
  cursor: pointer;
  transition: opacity var(--transition-fast) ease, background var(--transition-fast) ease, color var(--transition-fast) ease;
}
.bp-freq-card:hover .bp-freq-remove {
  opacity: 1;
}
.bp-freq-remove:hover {
  background: var(--bg-tertiary);
  color: var(--text-danger);
}
.bp-freq-icon {
  width: 38px;
  height: 38px;
  border-radius: var(--radius-md);
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  display: flex;
  align-items: center;
  justify-content: center;
}
.bp-freq-badge {
  width: 24px;
  height: 24px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: #fff;
  font-size: var(--text-sm);
  font-weight: 600;
}
.bp-freq-title {
  width: 100%;
  text-align: center;
  font-size: var(--text-xs);
  font-weight: 500;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bp-freq-host {
  width: 100%;
  text-align: center;
  font-size: var(--text-3xs);
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bp-speed-dial {
  width: 100%;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(96px, 1fr));
  gap: 12px;
}
.bp-dial-item {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 12px 8px;
  border-radius: var(--radius-md);
  cursor: pointer;
  transition: background var(--transition-fast) ease, transform var(--transition-fast) ease;
}
.bp-dial-item:hover {
  background: var(--bg-hover);
  transform: translateY(-1px);
}
.bp-dial-icon {
  width: 44px;
  height: 44px;
  border-radius: var(--radius-md);
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  box-shadow: var(--shadow-1);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-secondary);
}
.bp-dial-favicon {
  width: 22px;
  height: 22px;
  border-radius: 4px;
  object-fit: contain;
}
.bp-dial-letter {
  font-size: var(--text-lg);
  font-weight: 600;
  color: var(--text-accent);
}
.bp-dial-title {
  width: 100%;
  text-align: center;
  font-size: var(--text-xs);
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bp-dial-add .bp-dial-icon {
  border-style: dashed;
  background: transparent;
  box-shadow: none;
}
.bp-newtab-settings-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 12px;
  font-size: var(--text-xs);
  color: var(--text-faint);
  border-radius: var(--radius-pill);
}
.bp-newtab-settings-link:hover {
  color: var(--text-primary);
  background: var(--bg-hover);
}

/* Bookmarks Manager Drawer */
.bp-bookmarks-drawer {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  width: 330px;
  max-width: 90%;
  z-index: 25;
  background: var(--bg-secondary);
  border-left: 1px solid var(--border-color);
  box-shadow: var(--shadow-2);
  display: flex;
  flex-direction: column;
}
.bp-drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border-hairline);
}
.bp-drawer-title {
  font-size: var(--text-sm);
  font-weight: 600;
}
.bp-drawer-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}
.bp-drawer-add-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 9px;
  font-size: var(--text-xs);
}
.bp-drawer-filter {
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  border-bottom: 1px solid var(--border-hairline);
}
.bp-drawer-search {
  width: 100%;
  font-size: var(--text-sm);
  padding: 5px 10px;
}
.bp-drawer-folders {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.bp-folder-pill {
  font-size: var(--text-xs);
  padding: 2px 8px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--border-subtle);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
}
.bp-folder-pill.active {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--text-accent);
}
.bp-drawer-form {
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  background: var(--bg-tertiary);
  border-bottom: 1px solid var(--border-hairline);
}
.bp-drawer-form input {
  font-size: var(--text-sm);
  padding: 5px 8px;
}
.bp-drawer-form-actions {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
  margin-top: 2px;
}
.bp-drawer-list {
  flex: 1;
  overflow-y: auto;
  padding: 6px;
}
.bp-drawer-empty {
  padding: 24px 12px;
  text-align: center;
  font-size: var(--text-xs);
  color: var(--text-faint);
}
.bp-drawer-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 8px;
  border-radius: var(--radius-xs);
  cursor: pointer;
}
.bp-drawer-item:hover { background: var(--bg-hover); }
.bp-drawer-item-info {
  flex: 1;
  min-width: 0;
}
.bp-drawer-item-title {
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bp-drawer-item-url {
  font-size: var(--text-2xs);
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bp-drawer-item-folder {
  font-size: var(--text-3xs);
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  flex-shrink: 0;
}
.bp-drawer-item-btns {
  display: flex;
  align-items: center;
  gap: 2px;
  opacity: 0;
}
.bp-drawer-item:hover .bp-drawer-item-btns { opacity: 1; }
.bp-find-bar {
  position: absolute;
  top: 10px;
  right: 16px;
  z-index: 20;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px 8px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-panel);
}
.bp-find-input {
  width: 200px;
  font-size: var(--text-sm);
  padding: 4px 8px;
}
.bp-find-count {
  font-size: var(--text-xs);
  color: var(--text-faint);
  min-width: 48px;
  text-align: center;
}
.bp-hover-url {
  position: absolute;
  left: 8px;
  bottom: 6px;
  z-index: 15;
  max-width: 60vw;
  padding: 3px 8px;
  border-radius: var(--radius-xs);
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  box-shadow: var(--shadow-1);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  pointer-events: none;
}
.bp-body {
  display: flex;
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
}
.bp-vertical-tabbar {
  position: relative;
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  background: var(--bg-secondary);
  border-right: 1px solid var(--border-hairline);
  min-height: 0;
  user-select: none;
}
.bp-vtab-header {
  padding: 8px 8px 6px;
  flex-shrink: 0;
}
.bp-vtab-pinned-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 2px 8px 6px;
  flex-shrink: 0;
}
.bp-vtab-pin-tile {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  flex-shrink: 0;
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease, border-color var(--transition-fast) ease;
}
.bp-vtab-pin-tile:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.bp-vtab-pin-tile.active {
  background: var(--bg-primary);
  color: var(--text-primary);
  border-color: var(--border-hairline);
  box-shadow: var(--shadow-1);
}
.bp-vtab-new {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  height: 30px;
  padding: 0 10px;
  border-radius: var(--radius-sm);
  border: 1px dashed var(--border-subtle);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  cursor: pointer;
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease, border-color var(--transition-fast) ease;
}
.bp-vtab-new:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
  border-color: var(--border-color);
}
.bp-vtab-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 2px 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.bp-vtab-divider {
  height: 1px;
  margin: 4px 4px;
  background: var(--border-hairline);
  flex-shrink: 0;
}
.bp-vtab {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 30px;
  padding: 0 8px;
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  line-height: var(--leading-sm);
  white-space: nowrap;
  overflow: hidden;
  cursor: pointer;
  flex-shrink: 0;
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease, border-color var(--transition-fast) ease, opacity var(--transition-fast) ease, transform var(--transition-fast) ease;
}
.bp-vertical-tabbar.is-reordering .bp-vtab {
  transition: transform 160ms cubic-bezier(0.2, 0, 0, 1);
}
.bp-vtab:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.bp-vtab.active {
  background: var(--bg-primary);
  color: var(--text-primary);
  font-weight: 500;
  border-color: var(--border-hairline);
  box-shadow: var(--shadow-1);
}
.bp-vtab:hover .bp-tab-close,
.bp-vtab.active .bp-tab-close { opacity: 1; }
.bp-vtab.active .bp-tab-close { color: var(--text-secondary); opacity: 0.8; }
.bp-vtab.active .bp-tab-close:hover { background: var(--bg-hover); color: var(--text-danger); opacity: 1; }
.bp-vtab-pin {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: var(--radius-xs);
  color: var(--text-faint);
  cursor: pointer;
  flex-shrink: 0;
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease;
}
.bp-vtab:hover .bp-vtab-pin,
.bp-vtab.active .bp-vtab-pin { color: var(--accent-strong); }
.bp-vtab-pin:hover { background: var(--bg-hover); color: var(--text-primary); }
.bp-vtab-resizer {
  position: absolute;
  top: 0;
  right: -2px;
  bottom: 0;
  width: 4px;
  cursor: col-resize;
  z-index: 10;
  transition: background var(--transition-fast) ease;
}
.bp-vtab-resizer:hover,
.bp-vtab-resizer.dragging {
  background: var(--accent-strong);
}
.bp-main {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
}
.bp-webviews {
  position: relative;
  flex: 1;
  min-height: 0;
}
.bp-webview-slot {
  position: absolute;
  inset: 0;
  visibility: visible;
  pointer-events: auto;
  z-index: 2;
  /* Same class of gap as the standalone slot below: while the active tab's
     guest is between documents, its surface is empty and the hidden sibling
     slots used to show through. Paint-only property — never changes webview
     geometry. */
  background: var(--bg-primary);
}
.bp-webview-slot.hidden {
  visibility: hidden;
  pointer-events: none;
  z-index: 0;
}
.bp-webview { width: 100%; height: 100%; }
.bp-error-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: var(--bg-primary);
  z-index: 5;
}
.bp-error-card {
  max-width: 420px;
  width: 100%;
  padding: 24px;
  border-radius: var(--radius-lg);
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  box-shadow: var(--shadow-2);
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 10px;
}
.bp-error-icon {
  color: var(--text-warning);
  display: flex;
  align-items: center;
  justify-content: center;
}
.bp-error-title {
  font-size: var(--text-md);
  font-weight: 600;
  color: var(--text-primary);
}
.bp-error-desc {
  font-size: var(--text-sm);
  color: var(--text-secondary);
  word-break: break-word;
}
.bp-error-code {
  color: var(--text-faint);
  margin-left: 4px;
}
.bp-error-url {
  max-width: 100%;
  font-size: var(--text-xs);
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bp-error-actions {
  margin-top: 6px;
}
.bp-error-retry {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.bp-empty {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  color: var(--text-secondary);
}
</style>

<style>
.bp-tab-ghost {
  position: fixed;
  z-index: 9500;
  display: flex;
  align-items: center;
  gap: 7px;
  height: 30px;
  padding: 0 10px;
  border-radius: var(--radius-sm);
  background: var(--bg-elevated);
  border: 1px solid var(--accent);
  color: var(--text-primary);
  font-size: var(--text-sm);
  line-height: var(--leading-sm);
  box-shadow: var(--shadow-2);
  pointer-events: none;
  user-select: none;
  opacity: 0.96;
  transform: scale(1.03);
}
.bp-tab-ghost.active {
  background: var(--bg-primary);
  color: var(--text-primary);
  font-weight: 500;
}
.bp-tab-ghost.pinned {
  justify-content: center;
  padding: 0 8px;
}
.bp-tab-ghost .bp-tab-favicon {
  width: 14px;
  height: 14px;
  border-radius: 3px;
  flex-shrink: 0;
  object-fit: contain;
}
.bp-tab-ghost .bp-tab-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>

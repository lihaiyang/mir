<template>
  <div class="plugin-manager">
    <!-- Header -->
    <div class="pm-header">
      <div class="pm-header-left">
        <span class="pm-title">{{ t('plugins.title') }}</span>
        <div class="pm-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            class="pm-tab-btn"
            :class="{ active: activeTab === 'installed' }"
            :aria-selected="activeTab === 'installed'"
            @click="activeTab = 'installed'"
          >
            <span>{{ t('plugins.tabInstalled') }}</span>
            <span class="pm-tab-count">{{ plugins.length }}</span>
          </button>
          <button
            type="button"
            role="tab"
            class="pm-tab-btn"
            :class="{ active: activeTab === 'market' }"
            :aria-selected="activeTab === 'market'"
            @click="switchToMarket"
          >
            <span>{{ t('plugins.tabMarket') }}</span>
            <span v-if="marketEntries.length > 0" class="pm-tab-count">{{ marketEntries.length }}</span>
          </button>
        </div>
      </div>

      <div class="pm-header-actions">
        <button class="pm-btn" @click="openFolder" :disabled="!pluginsDir" :title="t('plugins.openFolder')" :aria-label="t('plugins.openFolder')">
          <Icon name="folder-open" :size="13" /> {{ t('plugins.openFolder') }}
        </button>
        <button class="pm-btn" @click="showGitModal = true" :aria-label="t('plugins.installFromGit')">
          <Icon name="git-branch" :size="13" /> {{ t('plugins.installFromGit') }}
        </button>
        <button class="pm-btn pm-btn-primary" @click="installFromDir" :aria-label="t('plugins.installFromFolder')">
          <Icon name="folder-plus" :size="13" /> {{ t('plugins.installFromFolder') }}
        </button>
        <div class="pm-view-bar" role="group" :aria-label="t('plugins.view.label')">
          <button
            type="button"
            class="pm-view-btn"
            :class="{ active: viewMode === 'card' }"
            :aria-pressed="viewMode === 'card'"
            @click="setPluginsViewMode('card')"
          >{{ t('plugins.view.card') }}</button>
          <button
            type="button"
            class="pm-view-btn"
            :class="{ active: viewMode === 'list' }"
            :aria-pressed="viewMode === 'list'"
            @click="setPluginsViewMode('list')"
          >{{ t('plugins.view.list') }}</button>
        </div>
        <button
          class="pm-btn"
          @click="activeTab === 'market' ? loadMarket(true) : reload()"
          :disabled="marketLoading"
          :title="t('common.refresh')"
          :aria-label="t('common.refresh')"
        >
          <Icon name="refresh" :size="13" />
        </button>
      </div>
    </div>

    <!-- Git install modal -->
    <div v-if="showGitModal" class="pm-modal-overlay" @click.self="showGitModal = false">
      <div class="pm-modal">
        <div class="pm-modal-title"><Icon name="git-branch" :size="15" /> {{ t('plugins.installFromGit') }}</div>
        <div v-if="gitTargetPluginName" class="pm-modal-hint">
          {{ t('plugins.market.gitCustomHint', { name: gitTargetPluginName }) }}
        </div>
        <div class="pm-modal-field">
          <label>{{ t('plugins.gitUrl') }}</label>
          <input
            v-model="gitUrl"
            class="pm-input"
            :placeholder="t('plugins.gitUrlPlaceholder')"
            @keydown.enter="installFromGit"
          />
        </div>
        <div class="pm-modal-field-row">
          <div class="pm-modal-field pm-modal-field-half">
            <label>{{ t('plugins.branch') }}</label>
            <input
              v-model="gitBranch"
              class="pm-input"
              :placeholder="t('plugins.branchPlaceholder')"
              @keydown.enter="installFromGit"
            />
          </div>
          <div class="pm-modal-field pm-modal-field-half">
            <label>{{ t('plugins.subPath') }}</label>
            <input
              v-model="gitSubPath"
              class="pm-input"
              :placeholder="t('plugins.subPathPlaceholder')"
              @keydown.enter="installFromGit"
            />
          </div>
        </div>
        <div v-if="gitInstalling" class="pm-modal-status">{{ t('plugins.scanning') }}</div>
        <div class="pm-modal-actions">
          <button class="pm-btn" @click="closeGitModal" :disabled="gitInstalling">{{ t('common.cancel') }}</button>
          <button
            class="pm-btn pm-btn-primary"
            :disabled="!gitUrl.trim() || gitInstalling"
            @click="installFromGit"
          >{{ gitInstallButtonLabel }}</button>
        </div>
      </div>
    </div>

    <!-- Install / operation feedback -->
    <div v-if="installMsg" :class="['pm-msg', installMsg.success ? 'ok' : 'fail']">
      {{ installMsg.success ? '✓ ' : '✗ ' }}{{ installMsg.text }}
    </div>
    <div v-if="queuedInstallCount > 0" class="pm-queue-hint">
      {{ t('plugins.market.queueRemaining', { count: queuedInstallCount }) }}
    </div>

    <!-- TAB 1: Installed Plugins -->
    <template v-if="activeTab === 'installed'">
      <div class="pm-hint">
        {{ t('plugins.dropHint') }} <code>{{ pluginsDir }}</code>
      </div>

      <div v-if="plugins.length === 0" class="pm-empty">
        {{ t('plugins.noPlugins') }}
      </div>
      <div v-if="plugins.length > 0" class="pm-grid" :class="viewMode === 'list' ? 'is-list' : 'is-card'">
        <div
          v-for="p in plugins"
          :key="p.manifest.id"
          class="pm-card-wrap"
          :class="{ 'is-expanded': expandedPluginVersions[p.manifest.id] }"
        >
          <div class="pm-card" :class="{ disabled: !p.enabled }">
            <div
              v-if="p.themes && p.themes.length > 0"
              class="pm-theme-thumb"
              :style="{
                background: p.themes[0].preview.bgSunken,
                borderColor: p.themes[0].preview.border
              }"
            >
              <div
                class="pm-theme-thumb-sidebar"
                :style="{
                  background: p.themes[0].preview.bgSecondary,
                  borderRightColor: p.themes[0].preview.border
                }"
              >
                <span class="pm-tp-dot" :style="{ background: p.themes[0].preview.accent }" />
                <span class="pm-tp-bar short" :style="{ background: p.themes[0].preview.text }" />
                <span class="pm-tp-bar" :style="{ background: p.themes[0].preview.text }" />
              </div>
              <div class="pm-theme-thumb-editor" :style="{ background: p.themes[0].preview.bgPrimary }">
                <span class="pm-tp-code" :style="{ background: p.themes[0].preview.syntax[0], width: '62%' }" />
                <span class="pm-tp-code" :style="{ background: p.themes[0].preview.syntax[1], width: '80%' }" />
                <span class="pm-tp-code" :style="{ background: p.themes[0].preview.syntax[2], width: '48%' }" />
              </div>
            </div>
            <div class="pm-card-info">
              <div class="pm-card-name">
                {{ p.manifest.name }}
                <span class="pm-card-version">v{{ p.manifest.version }}</span>
                <span v-if="isInstalledThemePlugin(p)" class="pm-cap-badge">
                  {{ t('plugins.themeBadge') }}
                </span>
                <span v-if="isInstalledThemeActive(p)" class="pm-status-badge installed">
                  {{ t('plugins.themeInUse') }}
                </span>
              </div>
              <div class="pm-card-id">
                <span>{{ p.manifest.id }}</span>
                <span v-if="p.source" class="pm-card-source"> · {{ formatPluginSource(p.source) }}</span>
              </div>
              <div v-if="installedUpgradeEntry(p)" class="pm-card-upgrade-hint">
                {{ t('plugins.installed.upgradeBadge', { version: installedUpgradeEntry(p)?.version ?? '' }) }}
              </div>
              <div v-if="p.manifest.description" class="pm-card-desc">{{ p.manifest.description }}</div>
              <div v-if="p.manifest.author" class="pm-card-author">by {{ p.manifest.author }}</div>
            </div>
            <div class="pm-card-actions">
              <button
                v-if="installedUpgradeEntry(p)"
                class="pm-btn pm-btn-sm pm-btn-primary"
                :disabled="Boolean(installStates[p.manifest.id])"
                :title="t('plugins.installed.upgradeTo', { version: installedUpgradeEntry(p)?.version ?? '' })"
                @click="upgradeInstalledPlugin(p, installedUpgradeEntry(p))"
              >{{ installedUpgradeButtonLabel(p) }}</button>
              <button
                v-if="p.enabled && p.themes && p.themes.length > 0"
                class="pm-btn pm-btn-sm"
                :class="{ 'pm-btn-primary': !isInstalledThemeActive(p) }"
                :disabled="isInstalledThemeActive(p)"
                @click="applyInstalledPluginTheme(p)"
              >
                {{ isInstalledThemeActive(p) ? t('plugins.themeInUse') : t('plugins.applyTheme') }}
              </button>
              <button
                class="pm-btn pm-btn-sm"
                :class="{ 'pm-btn-primary': !p.enabled }"
                @click="toggleEnabled(p)"
              >{{ p.enabled ? t('plugins.disable') : t('plugins.enable') }}</button>
              <button
                class="pm-btn pm-btn-sm"
                @click="togglePluginVersions(p.manifest.id)"
              >{{ expandedPluginVersions[p.manifest.id] ? t('plugins.versions.hide') : t('plugins.versions.show', { count: p.versionCount ?? 0 }) }}</button>
              <button
                v-if="p.enabled"
                class="pm-btn pm-btn-sm"
                :disabled="Boolean(reloadStates[p.manifest.id])"
                @click="reloadOne(p)"
              >{{ reloadStates[p.manifest.id] ? t('plugins.reloadOne.busy') : t('plugins.reloadOne.label') }}</button>
              <button
                class="pm-btn pm-btn-sm pm-btn-danger"
                @click="uninstall(p)"
              >{{ t('plugins.uninstall') }}</button>
            </div>
          </div>

          <div v-if="expandedPluginVersions[p.manifest.id]" class="pm-versions-drawer">
            <div class="pm-versions-head">
              <span class="pm-versions-title">{{ t('plugins.versions.title', { name: p.manifest.name }) }}</span>
              <span class="pm-versions-current">{{ t('plugins.versions.current', { version: p.manifest.version }) }}</span>
            </div>
            <div v-if="loadingPluginVersions[p.manifest.id]" class="pm-versions-empty">{{ t('common.loading') }}</div>
            <div v-else-if="(pluginVersionsMap[p.manifest.id] ?? []).length === 0" class="pm-versions-empty">
              {{ t('plugins.versions.empty') }}
            </div>
            <div v-else class="pm-versions-list">
              <div
                v-for="ver in pluginVersionsMap[p.manifest.id]"
                :key="ver.versionKey"
                class="pm-version-row"
              >
                <div class="pm-version-meta">
                  <span class="pm-version-tag">v{{ ver.version }}</span>
                  <span class="pm-version-time">{{ formatIsoTime(ver.archivedAt) }}</span>
                  <span v-if="ver.reason" class="pm-version-reason">{{ formatPluginReason(ver.reason) }}</span>
                  <span v-if="ver.source" class="pm-version-source">{{ formatPluginSource(ver.source) }}</span>
                </div>
                <div class="pm-version-actions">
                  <button
                    class="pm-btn pm-btn-sm pm-btn-primary"
                    :disabled="switchingVersionKey === ver.versionKey"
                    @click="switchPluginToVersion(p.manifest.id, ver)"
                  >{{ switchingVersionKey === ver.versionKey ? t('plugins.versions.switching') : t('plugins.versions.switch') }}</button>
                  <button
                    class="pm-btn pm-btn-sm pm-btn-danger"
                    :disabled="switchingVersionKey === ver.versionKey"
                    @click="removePluginVersion(p.manifest.id, ver)"
                  >{{ t('common.delete') }}</button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </template>

    <!-- TAB 2: Plugin Market -->
    <template v-else-if="activeTab === 'market'">
      <!-- Market source bar -->
      <div class="pm-market-source-bar">
        <div class="pm-market-source-summary">
          <span class="pm-market-source-label">{{ t('plugins.market.sourceLabel') }}</span>
          <span class="pm-market-source-active" :title="activeSourceSummary">
            {{ activeSourceSummary }}
          </span>
        </div>
        <div class="pm-market-source-actions">
          <button class="pm-btn pm-btn-sm" @click="toggleSourceEditor">
            <Icon name="settings" :size="12" /> {{ showSourceEditor ? t('common.collapse') : t('plugins.market.manageSources') }}
          </button>
          <button class="pm-btn pm-btn-sm" @click="resetMarketSources" :disabled="marketLoading">
            <Icon name="rotate" :size="12" /> {{ t('plugins.market.resetDefault') }}
          </button>
          <button class="pm-btn pm-btn-sm" @click="loadMarket(true)" :disabled="marketLoading">
            <Icon name="refresh" :size="12" /> {{ marketLoading ? t('common.loading') : t('plugins.market.refreshIndex') }}
          </button>
        </div>
      </div>

      <!-- Source manager drawer -->
      <div v-if="showSourceEditor" class="pm-source-panel">
        <div class="pm-source-list">
          <div v-for="src in sourceDrafts" :key="src.id" class="pm-source-row">
            <label class="pm-source-toggle" :title="src.enabled ? t('plugins.enable') : t('plugins.disable')">
              <input type="checkbox" v-model="src.enabled" />
            </label>
            <input
              v-model="src.name"
              class="pm-input pm-source-name-input"
              :placeholder="t('plugins.market.sourceNamePlaceholder')"
            />
            <input
              v-model="src.url"
              class="pm-input pm-source-url-input"
              :placeholder="t('plugins.market.sourceUrlPlaceholder')"
            />
            <span v-if="src.builtin" class="pm-badge-muted">{{ t('plugins.market.builtinTag') }}</span>
            <button
              v-else
              class="pm-btn pm-btn-sm pm-btn-danger"
              @click="removeSourceRow(src.id)"
              :title="t('common.delete')"
            >
              <Icon name="trash" :size="12" />
            </button>
          </div>
        </div>

        <div class="pm-source-add">
          <input
            v-model="newSourceName"
            class="pm-input pm-source-name-input"
            :placeholder="t('plugins.market.newSourceNamePlaceholder')"
            @keydown.enter="addSourceRow"
          />
          <input
            v-model="newSourceUrl"
            class="pm-input pm-source-url-input"
            :placeholder="t('plugins.market.newSourceUrlPlaceholder')"
            @keydown.enter="addSourceRow"
          />
          <button class="pm-btn pm-btn-sm" @click="addSourceRow" :disabled="!newSourceUrl.trim()">
            <Icon name="plus" :size="12" /> {{ t('common.add') }}
          </button>
        </div>

        <div class="pm-source-footer">
          <span class="pm-source-hint">{{ t('plugins.market.sourceHint') }}</span>
          <div class="pm-source-footer-actions">
            <button class="pm-btn pm-btn-sm pm-btn-primary" @click="saveSourceDrafts">
              {{ t('common.save') }}
            </button>
          </div>
        </div>
      </div>

      <!-- Quick install from Git HTTP URL -->
      <div class="pm-git-quick-bar">
        <div class="pm-git-quick-title">
          <Icon name="git-branch" :size="13" />
          <span>{{ t('plugins.market.quickGitLabel') }}</span>
        </div>
        <div class="pm-git-quick-inputs">
          <input
            v-model="quickGitUrl"
            class="pm-input pm-git-quick-url"
            :placeholder="t('plugins.market.quickGitPlaceholder')"
            :disabled="quickGitInstalling"
            @keydown.enter="installFromQuickGit"
          />
          <input
            v-model="quickGitBranch"
            class="pm-input pm-git-quick-branch"
            :placeholder="t('plugins.branchPlaceholder')"
            :disabled="quickGitInstalling"
            @keydown.enter="installFromQuickGit"
          />
          <input
            v-model="quickGitSubPath"
            class="pm-input pm-git-quick-subpath"
            :placeholder="t('plugins.market.quickGitSubPathPlaceholder')"
            :disabled="quickGitInstalling"
            @keydown.enter="installFromQuickGit"
          />
          <button
            class="pm-btn pm-btn-sm pm-btn-primary"
            :disabled="!quickGitUrl.trim() || quickGitInstalling"
            @click="installFromQuickGit"
          >
            {{ quickGitButtonLabel }}
          </button>
        </div>
      </div>

      <!-- Source errors -->
      <div v-if="sourceErrors.length > 0" class="pm-source-errors">
        <div v-for="err in sourceErrors" :key="err.sourceId" class="pm-source-error-item">
          <Icon name="alert-triangle" :size="13" />
          <span class="pm-source-error-text">{{ err.sourceName }}: {{ err.error }}</span>
          <button
            class="pm-btn pm-btn-sm"
            :disabled="marketLoading"
            @click="loadMarket(true)"
          >
            {{ t('common.retry') }}
          </button>
        </div>
      </div>

      <!-- Category pills + Search & Tag Filters -->
      <div class="pm-market-toolbar">
        <div class="pm-category-pills" role="tablist" :aria-label="t('plugins.market.categoryLabel')">
          <button
            type="button"
            role="tab"
            class="pm-cat-pill"
            :class="{ active: marketCategory === 'all' }"
            :aria-selected="marketCategory === 'all'"
            @click="marketCategory = 'all'"
          >
            {{ t('plugins.market.categoryAll') }}
            <span class="pm-cat-count">{{ marketEntries.length }}</span>
          </button>
          <button
            type="button"
            role="tab"
            class="pm-cat-pill"
            :class="{ active: marketCategory === 'plugin' }"
            :aria-selected="marketCategory === 'plugin'"
            @click="marketCategory = 'plugin'"
          >
            {{ t('plugins.market.categoryPlugins') }}
            <span class="pm-cat-count">{{ marketPluginCount }}</span>
          </button>
          <button
            type="button"
            role="tab"
            class="pm-cat-pill"
            :class="{ active: marketCategory === 'theme' }"
            :aria-selected="marketCategory === 'theme'"
            @click="marketCategory = 'theme'"
          >
            {{ t('plugins.market.categoryThemes') }}
            <span class="pm-cat-count">{{ marketThemeCount }}</span>
          </button>
        </div>

        <div class="pm-search-box">
          <Icon name="search" :size="13" />
          <input
            v-model="marketQuery"
            class="pm-search-input"
            :placeholder="t('plugins.market.searchPlaceholder')"
          />
          <button v-if="marketQuery" class="pm-search-clear" @click="marketQuery = ''" :aria-label="t('common.close')">
            <Icon name="x" :size="12" />
          </button>
        </div>

        <div v-if="availableTags.length > 0" class="pm-tag-filters">
          <button
            type="button"
            class="pm-filter-pill"
            :class="{ active: selectedTag === '' }"
            @click="selectedTag = ''"
          >
            {{ t('plugins.market.allTags') }}
          </button>
          <button
            v-for="tag in availableTags"
            :key="tag"
            type="button"
            class="pm-filter-pill"
            :class="{ active: selectedTag === tag }"
            @click="selectedTag = selectedTag === tag ? '' : tag"
          >
            {{ tag }}
          </button>
        </div>
      </div>

      <!-- Market list -->
      <div v-if="marketLoading && marketEntries.length === 0" class="pm-empty">
        {{ t('common.loading') }}
      </div>
      <div v-else-if="filteredMarketEntries.length === 0" class="pm-empty">
        <div>{{ sourceErrors.length > 0 && marketEntries.length === 0 ? t('plugins.market.fetchFailed') : t('plugins.market.empty') }}</div>
        <button
          v-if="sourceErrors.length > 0 && marketEntries.length === 0"
          class="pm-btn pm-btn-sm pm-market-retry-btn"
          :disabled="marketLoading"
          @click="loadMarket(true)"
        >
          <Icon name="refresh" :size="12" /> {{ t('common.retry') }}
        </button>
      </div>

      <div v-else class="pm-grid" :class="viewMode === 'list' ? 'is-list' : 'is-card'">
        <div
          v-for="entry in filteredMarketEntries"
          :key="entry.id"
          class="pm-card"
        >
          <div
            v-if="entry.themePreview"
            class="pm-theme-thumb"
            :style="{
              background: entry.themePreview.bgSunken,
              borderColor: entry.themePreview.border
            }"
          >
            <div
              class="pm-theme-thumb-sidebar"
              :style="{
                background: entry.themePreview.bgSecondary,
                borderRightColor: entry.themePreview.border
              }"
            >
              <span class="pm-tp-dot" :style="{ background: entry.themePreview.accent }" />
              <span class="pm-tp-bar short" :style="{ background: entry.themePreview.text }" />
              <span class="pm-tp-bar" :style="{ background: entry.themePreview.text }" />
            </div>
            <div class="pm-theme-thumb-editor" :style="{ background: entry.themePreview.bgPrimary }">
              <span class="pm-tp-code" :style="{ background: entry.themePreview.syntax[0], width: '62%' }" />
              <span class="pm-tp-code" :style="{ background: entry.themePreview.syntax[1], width: '80%' }" />
              <span class="pm-tp-code" :style="{ background: entry.themePreview.syntax[2], width: '48%' }" />
            </div>
          </div>

          <div class="pm-card-info">
            <div class="pm-card-name">
              <span>{{ entry.name }}</span>
              <span class="pm-card-version">v{{ entry.version }}</span>
              <span v-if="entry.intranetOnly" class="pm-status-badge intranet">
                {{ t('plugins.market.intranetTag') }}
              </span>
              <span v-if="isMarketThemeActive(entry)" class="pm-status-badge installed">
                {{ t('plugins.themeInUse') }}
              </span>
              <span v-else-if="entry.installed && !entry.updateAvailable" class="pm-status-badge installed">
                {{ t('plugins.market.installed') }}
              </span>
              <span v-else-if="entry.updateAvailable" class="pm-status-badge update">
                {{ t('plugins.market.updateBadge', { version: entry.installedVersion }) }}
              </span>
            </div>
            <div class="pm-card-id">
              <span>{{ entry.id }}</span>
              <span v-if="entry.sourceName" class="pm-card-source"> · {{ entry.sourceName }}</span>
            </div>
            <div v-if="entry.description" class="pm-card-desc">{{ entry.description }}</div>
            <div class="pm-card-meta-row">
              <span v-if="entry.author" class="pm-card-author">by {{ entry.author }}</span>
              <a
                v-if="entry.homepage"
                href="#"
                class="pm-card-link"
                @click.prevent="openHomepage(entry.homepage)"
              >
                <Icon name="external-link" :size="11" /> {{ t('plugins.market.homepage') }}
              </a>
            </div>
            <div v-if="(entry.capabilities && entry.capabilities.length) || (entry.tags && entry.tags.length)" class="pm-card-badges">
              <span v-for="cap in entry.capabilities ?? []" :key="'cap-' + cap" class="pm-cap-badge">
                {{ capabilityLabel(cap) }}
              </span>
              <span v-for="tag in entry.tags ?? []" :key="'tag-' + tag" class="pm-tag-badge">
                #{{ tag }}
              </span>
            </div>
          </div>

          <div class="pm-card-actions">
            <template v-if="entry.intranetOnly && !entry.installed">
              <button
                class="pm-btn pm-btn-sm pm-btn-primary"
                @click="openCustomGitForEntry(entry)"
              >
                {{ t('plugins.market.installWithCustomUrl') }}
              </button>
              <button
                class="pm-btn pm-btn-sm"
                :disabled="isEntryInstallBusy(entry.id)"
                @click="installMarketPlugin(entry)"
              >
                {{ entryInstallLabel(entry, 'install') }}
              </button>
            </template>
            <button
              v-else-if="!entry.installed"
              class="pm-btn pm-btn-sm pm-btn-primary"
              :disabled="isEntryInstallBusy(entry.id)"
              @click="installMarketPlugin(entry)"
            >
              {{ entryInstallLabel(entry, 'install') }}
            </button>
            <template v-else-if="isMarketThemeEntry(entry)">
              <button
                class="pm-btn pm-btn-sm"
                :class="{ 'pm-btn-primary': !isMarketThemeActive(entry) }"
                :disabled="isMarketThemeActive(entry)"
                @click="applyMarketTheme(entry)"
              >
                {{ isMarketThemeActive(entry) ? t('plugins.themeInUse') : t('plugins.applyTheme') }}
              </button>
              <button
                v-if="entry.updateAvailable"
                class="pm-btn pm-btn-sm"
                :disabled="isEntryInstallBusy(entry.id)"
                @click="installMarketPlugin(entry)"
              >
                {{ entryInstallLabel(entry, 'update') }}
              </button>
              <button
                class="pm-btn pm-btn-sm pm-btn-danger"
                @click="uninstallMarketTheme(entry)"
              >
                {{ t('plugins.uninstall') }}
              </button>
            </template>
            <template v-else-if="entry.updateAvailable">
              <button
                class="pm-btn pm-btn-sm pm-btn-primary"
                :disabled="isEntryInstallBusy(entry.id)"
                @click="installMarketPlugin(entry)"
              >
                {{ entryInstallLabel(entry, 'update') }}
              </button>
              <button
                v-if="entry.intranetOnly"
                class="pm-btn pm-btn-sm"
                @click="openCustomGitForEntry(entry)"
              >
                {{ t('plugins.market.installWithCustomUrl') }}
              </button>
            </template>
            <template v-else>
              <button
                class="pm-btn pm-btn-sm"
                @click="activeTab = 'installed'"
              >
                {{ t('plugins.market.manageInstalled') }}
              </button>
              <button
                v-if="entry.intranetOnly"
                class="pm-btn pm-btn-sm"
                @click="openCustomGitForEntry(entry)"
              >
                {{ t('plugins.market.installWithCustomUrl') }}
              </button>
              <button
                v-else
                class="pm-btn pm-btn-sm"
                :disabled="isEntryInstallBusy(entry.id)"
                @click="installMarketPlugin(entry)"
              >
                {{ entryInstallLabel(entry, 'reinstall') }}
              </button>
            </template>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type {
  LoadedPluginTheme,
  PluginCapability,
  PluginInstallSourceInfo,
  PluginManifest,
  PluginMarketEntry,
  PluginMarketSource,
  PluginMarketSourceResult,
  PluginVersionEntry
} from '@shared/plugins'
import { isPluginUpgradeAvailable } from '@shared/pluginUpgrade'
import type { PluginManagerTab, PluginMarketCategory } from '../stores/ui'
import { useSettingsStore } from '../stores/settings'
import { getPluginThemesByPluginId } from '../themes/registry'
import { toPlainObject } from '../utils'
import { createPluginInstallQueue, applyInstallFeedback, type PluginInstallState } from '../utils/pluginInstallQueue'
import Icon from './ui/Icon.vue'

const props = withDefaults(defineProps<{
  initialTab?: PluginManagerTab
  initialMarketCategory?: PluginMarketCategory
}>(), {
  initialTab: 'installed',
  initialMarketCategory: 'all'
})

const { t } = useI18n()
const settingsStore = useSettingsStore()

interface PluginEntry {
  manifest: PluginManifest
  enabled: boolean
  source?: PluginInstallSourceInfo
  versionCount?: number
  themes?: LoadedPluginTheme[]
}

const expandedPluginVersions = ref<Record<string, boolean>>({})
const loadingPluginVersions = ref<Record<string, boolean>>({})
const pluginVersionsMap = ref<Record<string, PluginVersionEntry[]>>({})
const switchingVersionKey = ref<string | null>(null)

const activeTab = ref<PluginManagerTab>(normalizeTab(props.initialTab))

// 视图模式（卡片 / 列表）：默认卡片，用户选择持久化到 localStorage（仓内约定 key 前缀 mir:）。
type PluginsViewMode = 'card' | 'list'
const PLUGINS_VIEW_STORAGE_KEY = 'mir:plugin-manager-view'
const viewMode = ref<PluginsViewMode>(readPluginsViewMode())

function readPluginsViewMode(): PluginsViewMode {
  try {
    const saved = window.localStorage.getItem(PLUGINS_VIEW_STORAGE_KEY)
    if (saved === 'card' || saved === 'list') return saved
  } catch {
    // localStorage 不可用（隐私模式 / 无权限）时回落默认卡片视图
  }
  return 'card'
}

function setPluginsViewMode(mode: PluginsViewMode) {
  viewMode.value = mode
  try {
    window.localStorage.setItem(PLUGINS_VIEW_STORAGE_KEY, mode)
  } catch {
    // 持久化失败不影响本次切换
  }
}
const plugins = ref<PluginEntry[]>([])
const pluginsDir = ref('')
const installMsg = ref<{ success: boolean; text: string } | null>(null)
// 尚未在成功提示里带出的失败文案（队列中 A 失败后被 B 成功覆盖前的暂存）。
const retainedFeedbackFailures = ref<string[]>([])
let feedbackTimer: ReturnType<typeof setTimeout> | null = null
const showGitModal = ref(false)
const gitUrl = ref('')
const gitBranch = ref('')
const gitSubPath = ref('')
const gitTargetPluginName = ref('')
// 该 Git 弹窗提交的任务在队列里的 key（未提交时为 null）
const gitInstallKey = ref<string | null>(null)

// Quick Git HTTP install bar inside market tab
const quickGitUrl = ref('')
const quickGitBranch = ref('')
const quickGitSubPath = ref('')
const quickGitInstallKey = ref<string | null>(null)

// 插件安装队列（FIFO，并发度恒为 1）：市场 / Git / 目录三个入口共用，per-plugin 状态 queued | installing。
const installStates = ref<Record<string, PluginInstallState>>({})
const installQueue = createPluginInstallQueue({
  onStateChange: (states) => {
    installStates.value = states
  },
  onError: (_id, err: any) => {
    showFeedback(false, err?.message ? String(err.message) : String(err || 'Installation failed'))
  }
})

const queuedInstallCount = computed(
  () => Object.values(installStates.value).filter((s) => s === 'queued').length
)

const gitInstallState = computed<PluginInstallState | null>(() =>
  gitInstallKey.value ? installStates.value[gitInstallKey.value] ?? null : null
)
const gitInstalling = computed(() => gitInstallState.value !== null)
const gitInstallButtonLabel = computed(() => {
  if (gitInstallState.value === 'queued') return t('plugins.market.queued')
  if (gitInstallState.value === 'installing') return t('plugins.market.installing')
  return t('plugins.installFromGit')
})

const quickGitInstallState = computed<PluginInstallState | null>(() =>
  quickGitInstallKey.value ? installStates.value[quickGitInstallKey.value] ?? null : null
)
const quickGitInstalling = computed(() => quickGitInstallState.value !== null)
const quickGitButtonLabel = computed(() => {
  if (quickGitInstallState.value === 'queued') return t('plugins.market.queued')
  if (quickGitInstallState.value === 'installing') return t('plugins.market.installing')
  return t('plugins.market.quickGitInstall')
})

// Market state
const marketLoading = ref(false)
const marketLoaded = ref(false)
const marketEntries = ref<PluginMarketEntry[]>([])
const marketSources = ref<PluginMarketSource[]>([])
const sourceResults = ref<PluginMarketSourceResult[]>([])
const sourceDrafts = ref<PluginMarketSource[]>([])
const showSourceEditor = ref(false)
const newSourceName = ref('')
const newSourceUrl = ref('')
const marketQuery = ref('')
const selectedTag = ref('')
const marketCategory = ref<PluginMarketCategory>(props.initialMarketCategory ?? 'all')

let unsubPluginChanged: (() => void) | null = null

const activeSourceSummary = computed(() => {
  const enabled = marketSources.value.filter((s) => s.enabled)
  if (enabled.length === 0) return t('plugins.market.noActiveSource')
  if (enabled.length === 1) return `${enabled[0].name} (${enabled[0].url})`
  return t('plugins.market.multipleSources', { count: enabled.length, first: enabled[0].name })
})

const sourceErrors = computed(() =>
  sourceResults.value.filter((s) => !s.ok && s.error)
)

function isMarketThemeEntry(entry: PluginMarketEntry): boolean {
  return (
    entry.kind === 'theme' ||
    Boolean(entry.capabilities?.includes('theme')) ||
    Boolean(entry.tags?.some((tag) => tag.toLowerCase() === 'theme'))
  )
}

function isInstalledThemePlugin(p: PluginEntry): boolean {
  return p.manifest.kind === 'theme' || Boolean(p.themes && p.themes.length > 0)
}

function resolveThemeForMarketEntry(entry: PluginMarketEntry): { id: string; base: 'dark' | 'light' } | null {
  const registered = getPluginThemesByPluginId(entry.id)
  if (registered.length > 0) {
    return { id: registered[0].id, base: registered[0].base }
  }
  const installed = plugins.value.find((p) => p.manifest.id === entry.id)
  if (installed?.themes && installed.themes.length > 0) {
    return { id: installed.themes[0].id, base: installed.themes[0].base }
  }
  if (entry.themeId) {
    return { id: entry.themeId, base: entry.themePreview?.base ?? 'dark' }
  }
  return null
}

function isMarketThemeActive(entry: PluginMarketEntry): boolean {
  if (!entry.installed || !isMarketThemeEntry(entry)) return false
  const resolved = resolveThemeForMarketEntry(entry)
  if (!resolved) return false
  return settingsStore.settings.themePreset === resolved.id
}

function isInstalledThemeActive(p: PluginEntry): boolean {
  if (!p.enabled || !p.themes || p.themes.length === 0) return false
  return p.themes.some((th) => th.id === settingsStore.settings.themePreset)
}

async function applyMarketTheme(entry: PluginMarketEntry) {
  const installed = plugins.value.find((p) => p.manifest.id === entry.id)
  if (installed && !installed.enabled) {
    await window.electronAPI.pluginEnable(entry.id)
    await load()
  }
  const resolved = resolveThemeForMarketEntry(entry)
  if (!resolved) return
  await settingsStore.update({ themePreset: resolved.id, theme: resolved.base })
  showFeedback(true, t('plugins.themeApplied', { name: entry.name }))
}

async function applyInstalledPluginTheme(p: PluginEntry) {
  if (!p.themes || p.themes.length === 0) return
  const target = p.themes[0]
  await settingsStore.update({ themePreset: target.id, theme: target.base })
  showFeedback(true, t('plugins.themeApplied', { name: p.manifest.name }))
}

async function uninstallMarketTheme(entry: PluginMarketEntry) {
  const installed = plugins.value.find((p) => p.manifest.id === entry.id)
  if (!installed) return
  await uninstall(installed)
}

const marketThemeCount = computed(() =>
  marketEntries.value.filter((entry) => isMarketThemeEntry(entry)).length
)

const marketPluginCount = computed(() =>
  marketEntries.value.length - marketThemeCount.value
)

const availableTags = computed(() => {
  const counts = new Map<string, number>()
  for (const entry of marketEntries.value) {
    if (marketCategory.value === 'theme' && !isMarketThemeEntry(entry)) continue
    if (marketCategory.value === 'plugin' && isMarketThemeEntry(entry)) continue
    for (const tag of entry.tags ?? []) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1)
    }
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([tag]) => tag)
})

const filteredMarketEntries = computed(() => {
  const q = marketQuery.value.trim().toLowerCase()
  const tag = selectedTag.value.trim().toLowerCase()
  return marketEntries.value.filter((entry) => {
    if (marketCategory.value === 'theme' && !isMarketThemeEntry(entry)) return false
    if (marketCategory.value === 'plugin' && isMarketThemeEntry(entry)) return false
    if (tag) {
      const hasTag = (entry.tags ?? []).some((item) => item.toLowerCase() === tag)
      if (!hasTag) return false
    }
    if (q) {
      const hay = `${entry.id} ${entry.name} ${entry.description ?? ''} ${entry.author ?? ''} ${(entry.tags ?? []).join(' ')}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
})

function capabilityLabel(cap: PluginCapability): string {
  const map: Record<PluginCapability, string> = {
    mcpServers: 'MCP',
    skills: 'Skills',
    rules: 'Rules',
    globalPanel: 'App Panel',
    rightPanel: 'Side Panel',
    tab: 'Tab',
    mainProcess: 'Main',
    theme: t('plugins.themeBadge')
  }
  return map[cap] ?? cap
}

function showFeedback(success: boolean, text: string) {
  // 同批排队安装里 A 失败不应被紧接的 B 成功静默覆盖：失败会带进后续成功提示合并展示。
  const next = applyInstallFeedback(
    { message: installMsg.value, failures: retainedFeedbackFailures.value },
    { success, text }
  )
  installMsg.value = next.message
  retainedFeedbackFailures.value = next.failures
  if (feedbackTimer) clearTimeout(feedbackTimer)
  feedbackTimer = setTimeout(() => {
    if (installMsg.value?.text === next.message?.text) {
      installMsg.value = null
      // 成功提示（含合并后的失败）已被用户看到，遗留失败列表随之清掉；失败提示过期则保留失败列表。
      if (next.message?.success) retainedFeedbackFailures.value = []
    }
  }, 5000)
}

function formatIsoTime(iso: string): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return iso
  return new Date(ts).toLocaleString()
}

function formatPluginSource(src: PluginInstallSourceInfo): string {
  if (src.type === 'git') {
    const branch = src.branch ? `#${src.branch}` : ''
    const sub = src.subPath ? ` (${src.subPath})` : ''
    return `${src.url ?? ''}${branch}${sub}`
  }
  return src.dirPath ?? ''
}

function formatPluginReason(reason: string): string {
  const map: Record<string, string> = {
    'market-upgrade': t('plugins.versions.reasonMarketUpgrade'),
    'reinstall-git': t('plugins.versions.reasonReinstallGit'),
    'reinstall-dir': t('plugins.versions.reasonReinstallDir'),
    'before-switch': t('plugins.versions.reasonBeforeSwitch')
  }
  return map[reason] ?? reason
}

async function fetchPluginVersions(pluginId: string) {
  loadingPluginVersions.value[pluginId] = true
  try {
    pluginVersionsMap.value[pluginId] = await window.electronAPI.pluginVersions(pluginId)
  } finally {
    loadingPluginVersions.value[pluginId] = false
  }
}

async function togglePluginVersions(pluginId: string) {
  const next = !expandedPluginVersions.value[pluginId]
  expandedPluginVersions.value[pluginId] = next
  if (next) {
    await fetchPluginVersions(pluginId)
  }
}

async function switchPluginToVersion(pluginId: string, ver: PluginVersionEntry) {
  if (switchingVersionKey.value) return
  switchingVersionKey.value = ver.versionKey
  try {
    const res = await window.electronAPI.pluginSwitchVersion(pluginId, ver.versionKey)
    if (res.success) {
      showFeedback(true, t('plugins.versions.switched', { id: pluginId, version: res.version ?? ver.version }))
      await Promise.all([load(), fetchPluginVersions(pluginId)])
      if (marketLoaded.value) await loadMarket(false)
    } else {
      showFeedback(false, res.error || 'Switch version failed')
    }
  } finally {
    switchingVersionKey.value = null
  }
}

async function removePluginVersion(pluginId: string, ver: PluginVersionEntry) {
  if (!confirm(t('plugins.versions.deleteConfirm', { version: ver.version }))) return
  const res = await window.electronAPI.pluginDeleteVersion(pluginId, ver.versionKey)
  if (res.success) {
    await Promise.all([load(), fetchPluginVersions(pluginId)])
  } else {
    showFeedback(false, res.error || 'Delete version failed')
  }
}

async function load() {
  plugins.value = (await window.electronAPI.pluginList()) as PluginEntry[]
  pluginsDir.value = (await window.electronAPI.pluginPluginsDir()) as string
  for (const id of Object.keys(expandedPluginVersions.value)) {
    if (expandedPluginVersions.value[id]) {
      void fetchPluginVersions(id)
    }
  }
}

async function loadSources() {
  marketSources.value = await window.electronAPI.pluginMarketSourcesGet()
  sourceDrafts.value = marketSources.value.map((s) => ({ ...s }))
}

async function loadMarket(forceRefresh = false, silent = false) {
  marketLoading.value = true
  try {
    await loadSources()
    const res = await window.electronAPI.pluginMarketList({ forceRefresh })
    // 静默模式 + 源级失败且一条条目也没拿到：listMarketPlugins 对单源失败是 catch 后正常 resolve
    // （entries 为空 + sources[].ok=false），此时直接返回，保留上一轮已加载的 marketEntries，
    // 避免已安装列表的升级提示被一次失败的后台拉取静默抹掉。
    if (silent && res.entries.length === 0 && res.sources.some((s) => !s.ok)) {
      return
    }
    marketEntries.value = res.entries
    sourceResults.value = res.sources
    marketLoaded.value = true
  } catch (err: any) {
    const msg = err?.message ? String(err.message) : String(err)
    // 静默模式（已安装 Tab 后台拉索引只为拿升级提示）：断网/源失败不弹错误、不清空已有市场条目。
    if (silent) return
    marketEntries.value = []
    sourceResults.value = [
      {
        sourceId: 'market-fetch',
        sourceName: t('plugins.tabMarket'),
        sourceUrl: '',
        ok: false,
        error: msg,
        count: 0
      }
    ]
    showFeedback(false, msg)
  } finally {
    marketLoading.value = false
  }
}

function switchToMarket() {
  activeTab.value = 'market'
  if (!marketLoaded.value) {
    void loadMarket(false)
  }
}

/**
 * 油猴脚本已迁到设置面板独立页（`extensions.userscripts`），本组件不再有 userscripts tab。
 * `PluginManagerTab` 的字面量暂时保留（ui store 由收尾工作流清理），这里把
 * 'userscripts' 静默收敛到 'installed'，避免持久化的旧 tab 值渲染出空白页。
 */
function normalizeTab(tab: PluginManagerTab | undefined): PluginManagerTab {
  return tab === 'market' ? 'market' : 'installed'
}

function applyTab(tab: PluginManagerTab) {
  if (normalizeTab(tab) === 'market') {
    switchToMarket()
  } else {
    activeTab.value = 'installed'
  }
}

function onTabSwitchEvent(e: Event) {
  const detail = (e as CustomEvent<PluginManagerTab | { tab: PluginManagerTab; category?: PluginMarketCategory }>).detail
  if (typeof detail === 'string') {
    if (detail === 'installed' || detail === 'market' || detail === 'userscripts') {
      applyTab(detail)
    }
    return
  }
  if (detail && typeof detail === 'object') {
    if (detail.category === 'all' || detail.category === 'plugin' || detail.category === 'theme') {
      marketCategory.value = detail.category
      selectedTag.value = ''
    }
    if (detail.tab === 'installed' || detail.tab === 'market' || detail.tab === 'userscripts') {
      applyTab(detail.tab)
    }
  }
}

watch(() => props.initialTab, (tab) => {
  if (tab) applyTab(tab)
})

watch(() => props.initialMarketCategory, (cat) => {
  if (cat) {
    marketCategory.value = cat
    selectedTag.value = ''
  }
})

function toggleSourceEditor() {
  showSourceEditor.value = !showSourceEditor.value
  if (showSourceEditor.value) {
    sourceDrafts.value = marketSources.value.map((s) => ({ ...s }))
  }
}

function addSourceRow() {
  const url = newSourceUrl.value.trim()
  if (!url) return
  const name = newSourceName.value.trim() || url
  sourceDrafts.value.push({
    id: `custom-${Date.now()}`,
    name,
    url,
    enabled: true
  })
  newSourceName.value = ''
  newSourceUrl.value = ''
}

function removeSourceRow(id: string) {
  sourceDrafts.value = sourceDrafts.value.filter((s) => s.id !== id)
}

async function saveSourceDrafts() {
  // If user typed something in the add inputs without clicking Add, include it conveniently
  if (newSourceUrl.value.trim()) {
    addSourceRow()
  }
  const saved = await window.electronAPI.pluginMarketSourcesSave(
    sourceDrafts.value.map((s) => ({
      id: s.id,
      name: s.name,
      url: s.url,
      enabled: s.enabled,
      ...(s.builtin ? { builtin: true } : {})
    }))
  )
  marketSources.value = saved
  sourceDrafts.value = saved.map((s) => ({ ...s }))
  showSourceEditor.value = false
  await loadMarket(true)
}

async function resetMarketSources() {
  const reset = await window.electronAPI.pluginMarketSourcesReset()
  marketSources.value = reset
  sourceDrafts.value = reset.map((s) => ({ ...s }))
  showSourceEditor.value = false
  await loadMarket(true)
}

async function installMarketPlugin(entry: PluginMarketEntry) {
  installQueue.enqueue(entry.id, async () => {
    const result = await window.electronAPI.pluginMarketInstall(toPlainObject(entry))
    if (!result.success) {
      throw new Error(result.error || 'Installation failed')
    }
    const isTheme = isMarketThemeEntry(entry)
    showFeedback(
      true,
      isTheme
        ? t('plugins.themeInstalled', { name: entry.name })
        : t('plugins.installedNotice', { id: result.pluginId ?? entry.id })
    )
    await Promise.all([load(), loadMarket(false)])
  })
}

/** 市场条目按 id 索引（同名 id 以先出现者为准，与主进程 merge 顺序一致）。 */
const marketEntryById = computed(() => {
  const map = new Map<string, PluginMarketEntry>()
  for (const entry of marketEntries.value) {
    if (!map.has(entry.id)) map.set(entry.id, entry)
  }
  return map
})

/**
 * 已安装插件对应的「可升级市场条目」；没有更新（或不该提示升级）时返回 null。
 * 判定统一走共享纯函数 `isPluginUpgradeAvailable`，不要在组件里另写版本比较。
 */
function installedUpgradeEntry(p: PluginEntry): PluginMarketEntry | null {
  const entry = marketEntryById.value.get(p.manifest.id)
  if (!entry) return null
  const builtin = (p.manifest as PluginManifest & { builtin?: boolean }).builtin === true
  return isPluginUpgradeAvailable(
    { id: p.manifest.id, version: p.manifest.version, source: p.source, builtin },
    entry
  )
    ? entry
    : null
}

/** 已安装卡片升级按钮文案（queued / updating / 升级 三态）。 */
function installedUpgradeButtonLabel(p: PluginEntry): string {
  const state = installStates.value[p.manifest.id]
  if (state === 'queued') return t('plugins.market.queued')
  if (state === 'installing') return t('plugins.market.updating')
  return t('plugins.market.update')
}

/** 从已安装列表一键升级（复用安装队列与市场安装 IPC，覆盖安装 + 归档旧版本由主进程完成）。 */
async function upgradeInstalledPlugin(p: PluginEntry, entry: PluginMarketEntry | null): Promise<void> {
  if (!entry) return
  installQueue.enqueue(p.manifest.id, async () => {
    const result = await window.electronAPI.pluginMarketInstall(toPlainObject(entry))
    if (!result.success) {
      throw new Error(result.error || 'Upgrade failed')
    }
    showFeedback(
      true,
      t('plugins.installed.upgraded', { id: result.pluginId ?? p.manifest.id, version: entry.version })
    )
    await Promise.all([load(), loadMarket(false, true)])
  })
}

/** 该市场条目是否有安装任务在排队 / 执行中（随其 disabled 与文案）。 */
function isEntryInstallBusy(id: string): boolean {
  return Boolean(installStates.value[id])
}

function entryInstallLabel(
  entry: PluginMarketEntry,
  kind: 'install' | 'update' | 'reinstall'
): string {
  const state = installStates.value[entry.id]
  if (state === 'queued') return t('plugins.market.queued')
  if (state === 'installing') {
    return kind === 'update' ? t('plugins.market.updating') : t('plugins.market.installing')
  }
  if (kind === 'update') return t('plugins.market.update')
  if (kind === 'reinstall') return t('plugins.market.reinstall')
  return t('plugins.market.install')
}

function openHomepage(url?: string) {
  if (url) window.open(url, '_blank', 'noopener')
}

async function installFromDir() {
  const dir = await window.electronAPI.openFolder()
  if (!dir) return
  installQueue.enqueue(`dir:${dir}`, async () => {
    const result = (await window.electronAPI.pluginInstall(dir)) as {
      success: boolean
      error?: string
      pluginId?: string
    }
    if (result.success) {
      showFeedback(true, t('plugins.installedNotice', { id: result.pluginId }))
    }
    await load()
    if (marketLoaded.value) await loadMarket(false)
    if (!result.success) {
      throw new Error(result.error || 'Installation failed')
    }
  })
}

async function uninstall(p: PluginEntry) {
  if (!confirm(t('plugins.uninstallConfirm', { name: p.manifest.name }))) return
  const result = (await window.electronAPI.pluginUninstall(p.manifest.id)) as {
    success: boolean
    error?: string
  }
  if (!result.success) {
    showFeedback(false, result.error || 'Uninstall failed')
  }
  await load()
  if (marketLoaded.value) await loadMarket(false)
}

async function toggleEnabled(p: PluginEntry) {
  if (p.enabled) {
    await window.electronAPI.pluginDisable(p.manifest.id)
  } else {
    await window.electronAPI.pluginEnable(p.manifest.id)
  }
  await load()
  if (marketLoaded.value) await loadMarket(false)
}

// per-plugin 热重载：不重启应用，重新读 plugin.json 并重建主进程/渲染层贡献。
const reloadStates = ref<Record<string, boolean>>({})

async function reloadOne(p: PluginEntry) {
  const id = p.manifest.id
  if (reloadStates.value[id]) return
  reloadStates.value[id] = true
  try {
    const res = await window.electronAPI.pluginReload(id)
    if (res?.success) {
      showFeedback(true, t('plugins.reloadOne.done', { id }))
    } else if (res?.rolledBack) {
      showFeedback(
        false,
        t('plugins.reloadOne.failedRolledBack', {
          version: res.rolledBackTo ?? '',
          error: res.error || 'Reload failed'
        })
      )
    } else {
      showFeedback(false, t('plugins.reloadOne.failed', { error: res?.error || 'Reload failed' }))
    }
    await load()
    if (marketLoaded.value) await loadMarket(false)
  } catch (err: any) {
    showFeedback(false, t('plugins.reloadOne.failed', { error: err?.message ? String(err.message) : String(err || 'Reload failed') }))
  } finally {
    reloadStates.value[id] = false
  }
}

function openFolder() {
  if (pluginsDir.value) {
    window.electronAPI.openPath(pluginsDir.value)
  }
}

function closeGitModal() {
  if (gitInstalling.value) return
  showGitModal.value = false
  gitTargetPluginName.value = ''
}

function openCustomGitForEntry(entry: PluginMarketEntry) {
  gitTargetPluginName.value = entry.name
  gitUrl.value = ''
  gitBranch.value = entry.branch ?? ''
  gitSubPath.value = entry.subPath ?? ''
  showGitModal.value = true
}

function installFromQuickGit() {
  const url = quickGitUrl.value.trim()
  if (!url) return
  const key = `quick-git:${url}`
  const subPath = quickGitSubPath.value.trim()
  const branch = quickGitBranch.value.trim() || undefined
  const accepted = installQueue.enqueue(key, async () => {
    const result = (await window.electronAPI.pluginInstallGit(url, subPath, branch)) as {
      success: boolean
      error?: string
      pluginId?: string
    }
    if (!result.success) {
      throw new Error(result.error || 'Installation failed')
    }
    showFeedback(true, t('plugins.installedNotice', { id: result.pluginId }))
    quickGitUrl.value = ''
    quickGitBranch.value = ''
    quickGitSubPath.value = ''
    await Promise.all([load(), loadMarket(false)])
  })
  if (accepted) quickGitInstallKey.value = key
}

function installFromGit() {
  const url = gitUrl.value.trim()
  if (!url) return
  const key = `git:${url}`
  const subPath = gitSubPath.value.trim()
  const branch = gitBranch.value.trim() || undefined
  const accepted = installQueue.enqueue(key, async () => {
    const result = (await window.electronAPI.pluginInstallGit(url, subPath, branch)) as {
      success: boolean
      error?: string
      pluginId?: string
    }
    if (!result.success) {
      throw new Error(result.error || 'Installation failed')
    }
    showFeedback(true, t('plugins.installedNotice', { id: result.pluginId }))
    showGitModal.value = false
    gitUrl.value = ''
    gitBranch.value = ''
    gitSubPath.value = ''
    gitTargetPluginName.value = ''
    await load()
    if (marketLoaded.value) await loadMarket(false)
  })
  if (accepted) gitInstallKey.value = key
}

async function reload() {
  const targets = plugins.value.filter((p) => p.enabled)
  const failures: string[] = []
  for (const p of targets) {
    try {
      const res = await window.electronAPI.pluginReload(p.manifest.id)
      if (!res?.success) failures.push(`${p.manifest.id}: ${res?.error || 'failed'}`)
    } catch (err: any) {
      failures.push(`${p.manifest.id}: ${err?.message ? String(err.message) : String(err)}`)
    }
  }
  await load()
  if (failures.length > 0) {
    showFeedback(false, t('plugins.reloadSomeFailed', { count: failures.length, detail: failures.join('; ') }))
  } else {
    showFeedback(true, t('plugins.reloaded', 'Plugins reloaded'))
  }
}

onMounted(() => {
  void load()
  void loadSources()
  if (activeTab.value === 'market') {
    void loadMarket(false)
  } else {
    // 已安装 Tab 也需要升级信息：后台静默拉一次市场索引（失败不打断用户）。
    void loadMarket(false, true)
  }
  window.addEventListener('mir-plugin-manager-tab', onTabSwitchEvent)
  unsubPluginChanged = window.electronAPI.onPluginChanged(() => {
    void load()
    if (marketLoaded.value) void loadMarket(false, activeTab.value !== 'market')
  })
})

onUnmounted(() => {
  window.removeEventListener('mir-plugin-manager-tab', onTabSwitchEvent)
  unsubPluginChanged?.()
  unsubPluginChanged = null
})
</script>

<style scoped>
.plugin-manager {
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding: 24px;
  height: 100%;
  overflow: auto;
  background: var(--bg-primary);
  color: var(--text-primary);
  font-size: var(--text-md);
}
.pm-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
}
.pm-header-left {
  display: flex;
  align-items: center;
  gap: 16px;
}
.pm-title { font-size: var(--text-xl); line-height: var(--leading-xl); font-weight: 600; }
.pm-tabs {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  background: var(--bg-secondary);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-lg);
}
.pm-tab-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 12px;
  border-radius: var(--radius-md);
  font-size: var(--text-xs);
  font-weight: 500;
  color: var(--text-secondary);
  background: transparent;
  border: none;
  cursor: pointer;
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease;
}
.pm-tab-btn:hover { color: var(--text-primary); }
.pm-tab-btn.active {
  background: var(--bg-elevated, var(--bg-tertiary));
  color: var(--text-primary);
  box-shadow: var(--shadow-1);
}
.pm-tab-count {
  padding: 0 5px;
  border-radius: 999px;
  font-size: var(--text-3xs, 10px);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
}
.pm-tab-btn.active .pm-tab-count {
  background: var(--accent-soft);
  color: var(--accent-strong);
}
.pm-header-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.pm-hint {
  font-size: var(--text-sm);
  color: var(--text-secondary);
  padding: 10px 14px;
  background: var(--bg-secondary);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  word-break: break-all;
}
.pm-hint code { color: var(--accent-strong); font-family: var(--font-mono); }
.pm-msg {
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  font-size: var(--text-sm);
}
.pm-msg.ok { background: var(--success-soft); color: var(--text-success); }
.pm-msg.fail { background: var(--danger-soft); color: var(--text-danger); }
.pm-queue-hint { font-size: var(--text-xs); color: var(--text-secondary); }
.pm-empty {
  color: var(--text-faint);
  padding: 32px;
  text-align: center;
}
.pm-card {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  padding: 18px;
  background: var(--bg-secondary);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-lg);
  gap: 16px;
}
.pm-card.disabled { opacity: 0.5; }
.pm-card-info { flex: 1; min-width: 0; }
.pm-card-name {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-weight: 600;
  font-size: var(--text-base);
  line-height: var(--leading-base);
}
.pm-card-version { font-weight: 400; font-size: var(--text-xs); color: var(--text-faint); }
.pm-card-id { font-size: var(--text-xs); color: var(--text-faint); font-family: var(--font-mono); margin-top: 2px; }
.pm-card-source { font-family: var(--font-sans, inherit); color: var(--text-faint); }
.pm-card-desc { font-size: var(--text-sm); color: var(--text-secondary); margin-top: 6px; line-height: 1.5; }
.pm-card-meta-row {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 6px;
  flex-wrap: wrap;
}
.pm-card-author { font-size: var(--text-xs); color: var(--text-faint); }
.pm-card-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: var(--text-xs);
  color: var(--accent-strong);
  text-decoration: none;
}
.pm-card-link:hover { text-decoration: underline; }
.pm-card-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.pm-cap-badge,
.pm-tag-badge {
  padding: 1px 7px;
  border-radius: 999px;
  font-size: var(--text-xs);
  border: 1px solid var(--border-subtle);
}
.pm-cap-badge {
  background: var(--accent-soft);
  color: var(--accent-strong);
  border-color: transparent;
}
.pm-tag-badge {
  background: var(--bg-tertiary);
  color: var(--text-secondary);
}
.pm-status-badge {
  padding: 1px 7px;
  border-radius: 999px;
  font-size: var(--text-xs);
  font-weight: 500;
}
.pm-status-badge.installed {
  background: var(--success-soft);
  color: var(--text-success);
}
.pm-status-badge.update {
  background: var(--warning-soft);
  color: var(--text-warning);
}
.pm-status-badge.intranet {
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  border: 1px solid var(--border-subtle);
}
.pm-card-actions { display: flex; flex-direction: column; gap: 6px; flex-shrink: 0; }
.pm-card-upgrade-hint { font-size: var(--text-xs); color: var(--text-warning); }
.pm-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 7px 14px;
  background: var(--bg-tertiary);
  color: var(--text-primary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  cursor: pointer;
  font-size: var(--text-sm);
  white-space: nowrap;
}
.pm-btn:hover:not(:disabled) { background: var(--bg-hover); }
.pm-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.pm-btn-sm { padding: 4px 10px; font-size: var(--text-xs); }
.pm-btn-primary { background: var(--text-primary); color: var(--bg-primary); border-color: transparent; font-weight: 600; }
.pm-btn-primary:hover:not(:disabled) { opacity: 0.9; background: var(--text-primary); }
.pm-btn-danger { color: var(--text-danger); }
.pm-btn-danger:hover:not(:disabled) { background: var(--danger-soft); }
.pm-restart-hint {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  background: var(--warning-soft);
  color: var(--text-warning);
  border-radius: var(--radius-sm);
  font-size: var(--text-sm);
}

/* Market source bar & drawer */
.pm-market-source-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
  background: var(--bg-secondary);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  flex-wrap: wrap;
}
.pm-market-source-summary {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
  flex-wrap: wrap;
}
.pm-market-source-label {
  font-size: var(--text-xs);
  color: var(--text-faint);
  flex-shrink: 0;
}
.pm-market-source-active {
  font-size: var(--text-xs);
  color: var(--text-secondary);
  font-family: var(--font-mono);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 480px;
}
.pm-source-error-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  background: var(--danger-soft);
  color: var(--text-danger);
  font-size: var(--text-xs);
}
.pm-source-error-text {
  flex: 1;
  min-width: 0;
  word-break: break-word;
}
.pm-market-retry-btn {
  margin-top: 10px;
}
.pm-market-source-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.pm-source-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
}
.pm-source-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.pm-source-row,
.pm-source-add {
  display: flex;
  align-items: center;
  gap: 8px;
}
.pm-source-toggle {
  display: inline-flex;
  align-items: center;
  cursor: pointer;
}
.pm-source-name-input {
  width: 170px;
  flex-shrink: 0;
}
.pm-source-url-input {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}
.pm-badge-muted {
  padding: 2px 8px;
  border-radius: 999px;
  font-size: var(--text-xs);
  background: var(--bg-tertiary);
  color: var(--text-faint);
  flex-shrink: 0;
}
.pm-source-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding-top: 4px;
  border-top: 1px solid var(--border-hairline, var(--border-subtle));
}
.pm-source-hint {
  font-size: var(--text-xs);
  color: var(--text-faint);
}
.pm-source-footer-actions {
  display: flex;
  gap: 8px;
}
.pm-source-errors {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

/* Quick Git HTTP install bar */
.pm-git-quick-bar {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  background: var(--bg-secondary);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
}
.pm-git-quick-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: var(--text-xs);
  font-weight: 500;
  color: var(--text-secondary);
}
.pm-git-quick-inputs {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.pm-git-quick-url {
  flex: 1;
  min-width: 240px;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}
.pm-git-quick-branch {
  width: 110px;
  font-size: var(--text-xs);
}
.pm-git-quick-subpath {
  width: 140px;
  font-size: var(--text-xs);
}

/* Category pills */
.pm-category-pills {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  background: var(--bg-secondary);
  border: 1px solid var(--border-subtle);
  border-radius: 999px;
}
.pm-cat-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 11px;
  border-radius: 999px;
  font-size: var(--text-xs);
  font-weight: 500;
  color: var(--text-secondary);
  background: transparent;
  border: none;
  cursor: pointer;
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease;
}
.pm-cat-pill:hover { color: var(--text-primary); }
.pm-cat-pill.active {
  background: var(--text-primary);
  color: var(--bg-primary);
}
.pm-cat-count {
  font-size: var(--text-3xs, 10px);
  opacity: 0.72;
}

/* Mini IDE theme preview thumbnail */
.pm-theme-thumb {
  width: 92px;
  height: 60px;
  flex-shrink: 0;
  display: flex;
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  overflow: hidden;
  padding: 4px;
  gap: 4px;
  align-self: center;
}
.pm-theme-thumb-sidebar {
  width: 28%;
  border-radius: 2px;
  border-right: 1px solid transparent;
  padding: 4px 3px;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.pm-tp-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}
.pm-tp-bar {
  height: 3px;
  width: 85%;
  border-radius: 2px;
  opacity: 0.32;
}
.pm-tp-bar.short {
  width: 60%;
  opacity: 0.55;
}
.pm-theme-thumb-editor {
  flex: 1;
  border-radius: 2px;
  padding: 6px 5px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 4px;
}
.pm-tp-code {
  display: block;
  height: 3px;
  border-radius: 2px;
  opacity: 0.92;
}

/* Search & Tag filters */
.pm-market-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.pm-search-box {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  min-width: 240px;
  flex: 1;
  max-width: 360px;
  color: var(--text-faint);
}
.pm-search-input {
  flex: 1;
  min-width: 0;
  background: transparent;
  border: none;
  outline: none;
  color: var(--text-primary);
  font-size: var(--text-sm);
}
.pm-search-clear {
  background: transparent;
  border: none;
  color: var(--text-faint);
  cursor: pointer;
  padding: 2px;
  display: inline-flex;
  align-items: center;
}
.pm-search-clear:hover { color: var(--text-primary); }
.pm-tag-filters {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.pm-filter-pill {
  padding: 4px 10px;
  border-radius: 999px;
  font-size: var(--text-xs);
  background: var(--bg-secondary);
  color: var(--text-secondary);
  border: 1px solid var(--border-subtle);
  cursor: pointer;
}
.pm-filter-pill:hover { color: var(--text-primary); }
.pm-filter-pill.active {
  background: var(--text-primary);
  color: var(--bg-primary);
  border-color: transparent;
}

.pm-card-wrap {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.pm-versions-drawer {
  padding: 12px 14px;
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.pm-versions-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: var(--text-xs);
}
.pm-versions-title {
  font-weight: 600;
  color: var(--text-secondary);
}
.pm-versions-current {
  color: var(--text-faint);
  font-family: var(--font-mono);
}
.pm-versions-empty {
  font-size: var(--text-xs);
  color: var(--text-faint);
  padding: 6px 0;
}
.pm-versions-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.pm-version-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  background: var(--bg-tertiary);
  border-radius: var(--radius-sm);
  flex-wrap: wrap;
}
.pm-version-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
  flex: 1;
}
.pm-version-tag {
  font-weight: 600;
  font-size: var(--text-xs);
  font-family: var(--font-mono);
  color: var(--accent-strong);
}
.pm-version-time,
.pm-version-reason,
.pm-version-source {
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
.pm-version-reason {
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--bg-secondary);
}
.pm-version-source {
  font-family: var(--font-mono);
  color: var(--text-faint);
  word-break: break-all;
}
.pm-version-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.pm-modal-overlay {
  position: fixed;
  top: 0; left: 0; right: 0; bottom: 0;
  background: var(--overlay);
  backdrop-filter: blur(6px);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1000;
}
.pm-modal {
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-xl);
  box-shadow: var(--shadow-3);
  padding: 24px;
  width: 520px;
  max-width: 90vw;
  display: flex;
  flex-direction: column;
  gap: 18px;
}
.pm-modal-title { font-size: var(--text-lg); line-height: var(--leading-lg); font-weight: 600; display: flex; align-items: center; gap: 8px; }
.pm-modal-hint {
  font-size: var(--text-xs);
  color: var(--text-secondary);
  padding: 8px 10px;
  background: var(--bg-tertiary);
  border-radius: var(--radius-sm);
}
.pm-modal-field { display: flex; flex-direction: column; gap: 4px; }
.pm-modal-field-row { display: flex; gap: 10px; }
.pm-modal-field-half { flex: 1; min-width: 0; }
.pm-modal-field label { font-size: var(--text-xs); color: var(--text-secondary); }
.pm-input {
  padding: 7px 12px;
  background: var(--bg-tertiary);
  color: var(--text-primary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  font-size: var(--text-md);
  outline: none;
}
.pm-input:focus { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft); }
.pm-modal-status { font-size: var(--text-sm); color: var(--text-secondary); }
.pm-modal-actions { display: flex; justify-content: flex-end; gap: 10px; }

/* View mode toggle (cards / list) */
.pm-view-bar { display: flex; align-items: center; gap: 2px; }
.pm-view-btn {
  border: none;
  background: none;
  cursor: pointer;
  padding: 4px 6px;
  font-size: var(--text-xs);
  color: var(--text-secondary);
  border-radius: var(--radius-sm);
}
.pm-view-btn:hover { color: var(--text-primary); }
.pm-view-btn.active { color: var(--text-accent); font-weight: 600; }

.pm-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 12px;
  min-width: 0;
}
.pm-grid.is-list {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.pm-grid.is-card .pm-card-wrap { height: 100%; min-width: 0; }
.pm-grid.is-card .pm-card {
  flex-direction: column;
  align-items: stretch;
  height: 100%;
}
.pm-grid.is-card .pm-card-actions {
  flex-direction: row;
  flex-wrap: wrap;
}
.pm-grid.is-card .pm-theme-thumb { max-width: 100%; }
.pm-grid.is-card .pm-card-desc {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
.pm-grid.is-card .pm-card-id {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.pm-grid.is-card .pm-card-name { min-width: 0; }
.pm-grid.is-card .pm-card-wrap.is-expanded { grid-column: 1 / -1; }
</style>

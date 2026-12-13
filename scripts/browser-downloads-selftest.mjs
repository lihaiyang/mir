#!/usr/bin/env node
/**
 * Browser Downloads selftest:
 * 1. resolveUniqueDownloadPath appends (1), (2) while preserving extension.
 * 2. normalizePersistedDownloads converts leftover progressing/paused to interrupted and caps at 100.
 * 3. isBlankDownloadPopup detects blank download-only popups and spares real navigated popups.
 */
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-browser-downloads-selftest-'))
const require = createRequire(import.meta.url)

const stubPath = join(work, 'stub-electron.cjs')
writeFileSync(
  stubPath,
  `module.exports = {
  app: { getPath: () => '/tmp' },
  ipcMain: { handle: () => {} },
  session: { fromPartition: () => ({ on: () => {}, downloadURL: () => {} }) },
  shell: { openPath: async () => '', showItemInFolder: () => {} }
}
`
)

const storeStubPath = join(work, 'stub-store.cjs')
writeFileSync(
  storeStubPath,
  `module.exports = { getStore: () => ({ get: () => [], set: () => {} }) }\n`
)

const bundlePath = join(work, 'browserDownloads.cjs')

try {
  await build({
    entryPoints: [join(root, 'src', 'main', 'browserDownloads.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundlePath,
    alias: {
      electron: stubPath,
      'electron-store': storeStubPath
    }
  })

  const mod = require(bundlePath)

  // 1. Unique path resolution
  const existing = new Set(['/dl/report.pdf', '/dl/report (1).pdf', '/dl/archive'])
  const existsFn = (p) => existing.has(p)

  assert.equal(mod.resolveUniqueDownloadPath('/dl', 'fresh.zip', existsFn), '/dl/fresh.zip')
  assert.equal(mod.resolveUniqueDownloadPath('/dl', 'report.pdf', existsFn), '/dl/report (2).pdf')
  assert.equal(mod.resolveUniqueDownloadPath('/dl', 'archive', existsFn), '/dl/archive (1)')
  assert.equal(mod.resolveUniqueDownloadPath('/dl', '   ', existsFn), '/dl/download')

  // 2. Persisted normalization (leftover progressing/paused -> interrupted, cap at 100)
  const rawList = [
    { id: '1', url: 'https://a.test/1.zip', filename: '1.zip', state: 'progressing', canResume: true, speedBytesPerSec: 1024 },
    { id: '2', url: 'https://a.test/2.zip', filename: '2.zip', state: 'paused', canResume: true },
    { id: '3', url: 'https://a.test/3.zip', filename: '3.zip', state: 'completed', totalBytes: 500, receivedBytes: 500 }
  ]
  for (let i = 4; i <= 110; i++) {
    rawList.push({ id: String(i), url: `https://a.test/${i}.bin`, filename: `${i}.bin`, state: 'completed' })
  }
  const normalized = mod.normalizePersistedDownloads(rawList)
  assert.equal(normalized.length, 100)
  assert.equal(normalized[0].state, 'interrupted')
  assert.equal(normalized[0].canResume, false)
  assert.equal(normalized[0].speedBytesPerSec, 0)
  assert.equal(normalized[1].state, 'interrupted')
  assert.equal(normalized[2].state, 'completed')

  // 3. Blank download popup detection
  assert.equal(mod.isBlankDownloadPopup(undefined, 'about:blank'), false)
  assert.equal(mod.isBlankDownloadPopup({ hasCommittedNavigation: false }, ''), true)
  assert.equal(mod.isBlankDownloadPopup({ hasCommittedNavigation: false }, 'about:blank'), true)
  assert.equal(mod.isBlankDownloadPopup({ hasCommittedNavigation: true }, 'about:blank'), true)
  assert.equal(mod.isBlankDownloadPopup({ hasCommittedNavigation: true }, 'https://accounts.google.com/oauth'), false)

  console.log('browser-downloads selftest passed')
} finally {
  rmSync(work, { recursive: true, force: true })
}

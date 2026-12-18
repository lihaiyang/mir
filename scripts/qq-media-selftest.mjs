#!/usr/bin/env node
/**
 * QQ 通道图片与文件收发能力自测：
 * 1. qqBot.ts: detectQqMediaType、sanitizeMediaFileName、normalizeAttachmentUrl
 * 2. gateway.ts: buildInboundAttachmentBlocks（image / file / voice / promptImages 能力降级）
 * 3. bridge.ts: 主会话 mir_remote_control 放行 status 与 send_media，且参数校验生效
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-qq-media-selftest-'))
const require = createRequire(import.meta.url)

const stubPath = join(work, 'stub-electron.cjs')
writeFileSync(
  stubPath,
  `const { mkdtempSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const userData = mkdtempSync(join(tmpdir(), 'mir-qq-media-stub-'))
const noop = () => {}
module.exports = {
  app: {
    getName: () => 'mir-selftest',
    getVersion: () => '0.0.0-selftest',
    getAppPath: () => process.cwd(),
    getPath: (n) => (n === 'userData' ? userData : join(userData, n)),
    isDefaultProtocolClient: () => false,
    setAsDefaultProtocolClient: () => true,
    on: noop,
    whenReady: () => Promise.resolve()
  },
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
  clipboard: { readText: () => '', writeText: noop },
  ipcMain: { handle: noop, on: noop, removeHandler: noop },
  shell: { openPath: async () => '', showItemInFolder: noop },
  webContents: { getAllWebContents: () => [] },
  protocol: { handle: noop, registerSchemesAsPrivileged: noop },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1, height: 1 } }) },
  net: { fetch: async () => ({ ok: false, status: 0, json: async () => ({}) }) },
  Notification: class { constructor() {} show() {} on() {} static isSupported() { return false } },
  session: {
    defaultSession: { webRequest: { onBeforeRequest: noop } },
    fromPartition: () => ({ webRequest: { onBeforeRequest: noop }, cookies: { get: async () => [] } })
  },
  Menu: { setApplicationMenu: noop, buildFromTemplate: () => ({ popup: noop }) },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
  powerMonitor: { on: noop },
  globalShortcut: { register: () => true, unregisterAll: noop }
}
`
)

function bundle(entryRel, outName) {
  const out = join(work, outName)
  execFileSync(
    join(root, 'node_modules/.bin/esbuild'),
    [
      join(root, entryRel),
      '--bundle',
      '--format=cjs',
      '--platform=node',
      '--target=node20',
      `--alias:electron=${stubPath}`,
      `--alias:@shared=${join(root, 'src/shared')}`,
      `--outfile=${out}`,
      '--log-level=warning'
    ],
    { stdio: 'inherit' }
  )
  return require(out)
}

try {
  const qqBot = bundle('src/main/remote/qqBot.ts', 'qqBot.cjs')
  const gateway = bundle('src/main/remote/gateway.ts', 'gateway.cjs')
  const bridge = bundle('src/main/assistant/bridge.ts', 'bridge.cjs')

  // 1. 媒体类型识别
  assert.equal(qqBot.detectQqMediaType('/tmp/a.png'), 'image')
  assert.equal(qqBot.detectQqMediaType('/tmp/a.JPEG'), 'image')
  assert.equal(qqBot.detectQqMediaType('/tmp/a.webp'), 'image')
  assert.equal(qqBot.detectQqMediaType('/tmp/a.bmp'), 'image')
  assert.equal(qqBot.detectQqMediaType('/tmp/a.mp4'), 'video')
  assert.equal(qqBot.detectQqMediaType('/tmp/a.mov'), 'video')
  assert.equal(qqBot.detectQqMediaType('/tmp/a.amr'), 'voice')
  assert.equal(qqBot.detectQqMediaType('/tmp/a.silk'), 'voice')
  assert.equal(qqBot.detectQqMediaType('/tmp/a.wav'), 'voice')
  assert.equal(qqBot.detectQqMediaType('/tmp/a.mp3'), 'voice')
  assert.equal(qqBot.detectQqMediaType('/tmp/report.pdf'), 'file')
  assert.equal(qqBot.detectQqMediaType('/tmp/report.pdf', 'image'), 'image')

  // 2. 路径安全清洗与协议头补全
  assert.equal(qqBot.normalizeAttachmentUrl('//cdn.example.com/a.png'), 'https://cdn.example.com/a.png')
  assert.equal(qqBot.normalizeAttachmentUrl('https://cdn.example.com/a.png'), 'https://cdn.example.com/a.png')
  assert.equal(qqBot.sanitizeMediaFileName('../../etc/passwd'), 'passwd')
  assert.equal(qqBot.sanitizeMediaFileName('a/b:c*?"<>|d.txt'), 'b_c______d.txt')
  assert.equal(qqBot.sanitizeMediaFileName('foo:bar*baz?.txt'), 'foo_bar_baz_.txt')
  assert.equal(qqBot.sanitizeMediaFileName('photo', '.png'), 'photo.png')

  // 3. 入站附件块构造（supportsPromptImages = true vs false）
  const imgAtt = {
    kind: 'image',
    name: 'screen.png',
    mimeType: 'image/png',
    localPath: '/tmp/screen.png',
    size: 2048,
    base64: 'iVBORw0KGgo='
  }
  const fileAtt = {
    kind: 'file',
    name: 'spec.pdf',
    mimeType: 'application/pdf',
    localPath: '/tmp/spec.pdf',
    size: 4096
  }
  const voiceAtt = {
    kind: 'voice',
    name: 'voice.wav',
    mimeType: 'audio/wav',
    localPath: '/tmp/voice.wav',
    size: 8192,
    asrText: '帮我看下这个报错'
  }

  const withVision = gateway.buildInboundAttachmentBlocks({
    rawText: '请分析',
    attachments: [imgAtt, fileAtt, voiceAtt],
    channel: 'qq',
    supportsPromptImages: true
  })
  assert.equal(withVision.hasAttachments, true)
  assert.equal(withVision.blocks.filter((b) => b.type === 'image').length, 1)
  assert.equal(withVision.blocks.filter((b) => b.type === 'resource_link').length, 2)
  assert.ok(withVision.blocks[0].text.includes('/tmp/screen.png'))
  assert.ok(withVision.blocks[0].text.includes('/tmp/spec.pdf'))
  assert.ok(withVision.blocks[0].text.includes('语音识别(ASR): 帮我看下这个报错'))

  const withoutVision = gateway.buildInboundAttachmentBlocks({
    rawText: '',
    attachments: [imgAtt],
    channel: 'qq',
    supportsPromptImages: false
  })
  assert.equal(withoutVision.blocks.filter((b) => b.type === 'image').length, 0)
  assert.ok(withoutVision.blocks[0].text.includes('/tmp/screen.png'))

  // 4. bridge.ts 主会话 mir_remote_control 放行 send_media 且做参数校验
  await bridge.ensureAssistantBridge()
  const server = await bridge.getMirControlMcpServer('assistant-main')
  const env = Object.fromEntries(server.env.map((e) => [e.name, e.value]))
  const base = env.MIR_CONTROL_URL
  const token = env.MIR_CONTROL_TOKEN

  const toolsRes = await fetch(`${base}/tools`, {
    headers: { 'x-mir-token': token, 'x-mir-role': 'assistant-main' }
  })
  const tools = (await toolsRes.json()).data
  const remoteTool = tools.find((t) => t.name === 'mir_remote_control')
  assert.ok(remoteTool)
  assert.deepEqual(remoteTool.inputSchema.properties.action.enum, ['status', 'send_media'])

  const missingPathRes = await fetch(`${base}/call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-mir-token': token, 'x-mir-role': 'assistant-main' },
    body: JSON.stringify({ name: 'mir_remote_control', arguments: { action: 'send_media', filePath: 'relative.png' } })
  })
  const missingPathData = (await missingPathRes.json()).data
  assert.equal(missingPathData.isError, true)
  assert.ok(!String(missingPathData.text).includes('未对 Mirai 主会话开放'))
  assert.ok(String(missingPathData.text).includes('绝对路径'))

  bridge.shutdownAssistantBridge()
  console.log('PASS  qq-media-selftest all checks passed')
} finally {
  rmSync(work, { recursive: true, force: true })
}

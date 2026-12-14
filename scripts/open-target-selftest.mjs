#!/usr/bin/env node
/**
 * openTargetPaths 自检脚本（src/renderer/src/utils/openTargetPaths.ts）。
 *
 * 覆盖回归点：
 * 1. resolveCandidatePaths：相对路径（如 `README.md` / `./src/main.ts`）按
 *    remoteCwd -> activeProject(非虚拟) -> 其余非虚拟项目 顺序去重生成候选；
 *    跳过 mir-workspace 虚拟项目；绝对路径与 `~/...` 不拼接项目目录。
 * 2. isMirInternalPath & findOwnedProjectInList：
 *    - `~/.mir/assistant-workspace/README.md` 与 `/Users/alice/.mir/assistant-workspace/foo.ts`
 *      即使用户把家目录 `~`（`/Users/alice`）加为普通项目，也不得归属到 `~` 项目；
 *    - 正常项目下的 `mir` 源码仓库（如 `/Users/alice/Documents/GitHub/mir/README.md`）
 *      必须正确归属到 `mir` 项目（不能误伤）。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = resolve(import.meta.dirname, '..')
const SOURCE = join(ROOT, 'src/renderer/src/utils/openTargetPaths.ts')
const ESBUILD = join(ROOT, 'node_modules/.bin/esbuild')

async function loadRealModule() {
  const dir = mkdtempSync(join(tmpdir(), 'mir-open-target-'))
  const out = join(dir, 'openTargetPaths.mjs')
  try {
    execFileSync(ESBUILD, [SOURCE, '--bundle', '--format=esm', '--platform=node', '--outfile=' + out], {
      cwd: ROOT,
      stdio: ['ignore', 'ignore', 'pipe']
    })
  } catch (error) {
    console.error('esbuild 打包 openTargetPaths.ts 失败：', error?.stderr?.toString?.() ?? error)
    process.exit(1)
  }
  const mod = await import(pathToFileURL(out).href)
  return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

const { mod, cleanup } = await loadRealModule()

try {
  const mirVirtualProject = {
    id: 'mir-workspace',
    name: 'Mirai Workspace',
    path: '/Users/alice/.mir/assistant-workspace',
    virtual: 'mir-workspace'
  }
  const homeProject = {
    id: 'home',
    name: '~',
    path: '/Users/alice'
  }
  const repoProject = {
    id: 'mir-repo',
    name: 'mir',
    path: '/Users/alice/Documents/GitHub/mir'
  }
  const otherProject = {
    id: 'other',
    name: 'demo',
    path: '/Users/alice/work/demo'
  }

  // 1. resolveCandidatePaths：相对路径优先级与去重、过滤虚拟项目
  const candidates = mod.resolveCandidatePaths('README.md', {
    remoteCwd: '/Users/alice/.mir/assistant-workspace',
    activeProject: mirVirtualProject,
    projects: [mirVirtualProject, repoProject, otherProject]
  })
  assert.deepEqual(candidates, [
    '/Users/alice/.mir/assistant-workspace/README.md',
    '/Users/alice/Documents/GitHub/mir/README.md',
    '/Users/alice/work/demo/README.md'
  ])

  // 2. activeProject 为普通项目时排在 remoteCwd 之后、其余项目之前，且不重复
  const candidatesWithActive = mod.resolveCandidatePaths('./docs/guide.md', {
    remoteCwd: '/Users/alice/.mir/assistant-workspace',
    activeProject: otherProject,
    projects: [mirVirtualProject, repoProject, otherProject]
  })
  assert.deepEqual(candidatesWithActive, [
    '/Users/alice/.mir/assistant-workspace/docs/guide.md',
    '/Users/alice/work/demo/docs/guide.md',
    '/Users/alice/Documents/GitHub/mir/docs/guide.md'
  ])

  // 3. 绝对路径与 ~/ 路径不做项目拼接
  assert.deepEqual(
    mod.resolveCandidatePaths('/tmp/foo.md', {
      remoteCwd: '/Users/alice/.mir/assistant-workspace',
      activeProject: repoProject,
      projects: [repoProject]
    }),
    ['/tmp/foo.md']
  )
  assert.deepEqual(
    mod.resolveCandidatePaths('~/notes/todo.md', {
      remoteCwd: '/Users/alice/.mir/assistant-workspace',
      activeProject: repoProject,
      projects: [repoProject]
    }),
    ['~/notes/todo.md']
  )

  // 4. isMirInternalPath 识别 ~/.mir/ 内部路径，不误伤 ~/Documents/GitHub/mir
  assert.equal(mod.isMirInternalPath('/Users/alice/.mir/assistant-workspace/README.md'), true)
  assert.equal(mod.isMirInternalPath('~/.mir/workspaces/foo/a.ts'), true)
  assert.equal(mod.isMirInternalPath('C:\\Users\\alice\\.mir\\assistant-workspace\\a.ts'), true)
  assert.equal(mod.isMirInternalPath('/Users/alice/Documents/GitHub/mir/README.md'), false)
  assert.equal(mod.isMirInternalPath('/Users/alice/mir-notes/README.md'), false)

  // 5. findOwnedProjectInList：~/.mir/ 内部文件不得归属给左栏的家目录 `~` 项目
  assert.equal(
    mod.findOwnedProjectInList('/Users/alice/.mir/assistant-workspace/README.md', [
      mirVirtualProject,
      homeProject,
      repoProject
    ]),
    null
  )

  // 6. 正常项目 ~/Documents/GitHub/mir/README.md 仍正确命中 mir 仓库项目（而非 ~）
  assert.equal(
    mod.findOwnedProjectInList('/Users/alice/Documents/GitHub/mir/README.md', [
      mirVirtualProject,
      homeProject,
      repoProject
    ])?.id,
    'mir-repo'
  )

  // 7. 若用户刻意把 ~/.mir/assistant-workspace 之外的普通目录或 ~/.mir 自身加为项目，仍按最长前缀
  assert.equal(
    mod.findOwnedProjectInList('/Users/alice/Desktop/a.txt', [homeProject, repoProject])?.id,
    'home'
  )

  // 8. extractContextDirPrefixes：提取目录前缀（跳过裸文件名、去重、剥离行号）
  assert.deepEqual(
    mod.extractContextDirPrefixes([
      'gateway.ts',
      'src/main/remote/telegramBot.ts:42',
      './src/main/remote/wechat.ts',
      '/Users/alice/repo/src/renderer/App.vue',
      'README.md'
    ]),
    ['src/main/remote', '/Users/alice/repo/src/renderer']
  )

  // 9. buildContextPrefixedPaths：结合上下文目录前缀生成优先候选相对路径
  assert.deepEqual(
    mod.buildContextPrefixedPaths('gateway.ts', [
      'src/main/remote/telegramBot.ts',
      'src/renderer/components/RemoteTelegramPanel.vue'
    ]),
    ['src/main/remote/gateway.ts', 'src/renderer/components/gateway.ts']
  )
  // 绝对路径或 ~/... 不再拼接上下文前缀
  assert.deepEqual(
    mod.buildContextPrefixedPaths('/tmp/gateway.ts', ['src/main/remote/telegramBot.ts']),
    []
  )
  assert.deepEqual(
    mod.buildContextPrefixedPaths('~/gateway.ts', ['src/main/remote/telegramBot.ts']),
    []
  )

  // 10. matchAndRankSearchedFiles：裸文件名/后缀精确匹配，按「上下文目录前缀 > 路径更浅 > 字典序」排序
  const repoFiles = [
    'src/main/remote/index.ts',
    'src/main/index.ts',
    'src/renderer/src/components/index.ts',
    'src/renderer/src/components/RemoteTelegramPanel.vue',
    'src/main/remote/gateway.ts',
    'src/main/other/my-index.ts' // 不应被 `index.ts` 后缀误匹配
  ]
  // 10a. 有上下文前缀 `src/main/remote/telegramBot.ts` 时，`src/main/remote/index.ts` 排第一，其次浅路径 `src/main/index.ts`
  assert.deepEqual(
    mod.matchAndRankSearchedFiles('index.ts:12', '/Users/alice/repo', repoFiles, [
      'src/main/remote/telegramBot.ts'
    ]),
    [
      '/Users/alice/repo/src/main/remote/index.ts',
      '/Users/alice/repo/src/main/index.ts',
      '/Users/alice/repo/src/renderer/src/components/index.ts'
    ]
  )
  // 10b. 无上下文时，按路径更浅 > 字典序排序
  assert.deepEqual(
    mod.matchAndRankSearchedFiles('index.ts', '/Users/alice/repo', repoFiles),
    [
      '/Users/alice/repo/src/main/index.ts',
      '/Users/alice/repo/src/main/remote/index.ts',
      '/Users/alice/repo/src/renderer/src/components/index.ts'
    ]
  )
  // 10c. 裸文件名 `RemoteTelegramPanel.vue` 精确匹配
  assert.deepEqual(
    mod.matchAndRankSearchedFiles('RemoteTelegramPanel.vue', '/Users/alice/repo', repoFiles),
    ['/Users/alice/repo/src/renderer/src/components/RemoteTelegramPanel.vue']
  )

  console.log('open-target:selftest 全部通过 (10 组断言)')
} finally {
  cleanup()
}

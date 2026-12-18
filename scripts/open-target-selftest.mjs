#!/usr/bin/env node
/**
 * openTargetPaths 自检脚本（src/renderer/src/utils/openTargetPaths.ts）。
 *
 * 覆盖回归点：
 * 1. resolveCandidatePaths（严格降级，见 docs/acp-client.md 15.13）：
 *    - **裸文件名**（`README.md` / `gateway.ts`，不含 `/`）只在**本会话范围**内解析：
 *      上下文绝对目录 -> remoteCwd；**不拿** activeProject / 其余项目当基准目录
 *      （否则在 Mirai 会话里点 `README.md` 会一路降级到 MIR 自己的 README）；
 *    - **含 `/` 的相对路径**（`src/main/foo.ts` / `./docs/guide.md`）保留全部降级：
 *      上下文项目根/目录 -> remoteCwd -> activeProject(非虚拟) -> 其余非虚拟项目；
 *    - 跳过 mir-workspace 虚拟项目；绝对路径与 `~/...` 不拼接项目目录。
 * 1b. collectResolveBaseDirs / collectResolveSearchRoots：裸文件名不跨项目（含 searchFiles 搜索根），
 *    含 `/` 的相对路径才允许跨项目全树搜索（保住历史修复：cwd=项目根时 `gateway.ts`
 *    仍能搜到 `src/main/remote/gateway.ts`）。
 * 1c. 归一化口径（`normalizeResolveTarget` / `stripLeadingDotSegments` / `isBareFileName` /
 *    `isSessionScopedPath`）：`./README.md`、`.\README.md`、`././README.md`、`README.md:12`、
 *    `./README.md:12` 都算会话内路径（只解析到会话 cwd）；`../README.md` 不算裸文件名但同样
 *    只拼会话 cwd（防止 `<activeProject>/../README.md` 跑到别的项目上层）；`src/main/foo.ts` /
 *    `docs/README.md` / `reports/02_x.pdf` 仍保留跨项目降级。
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
    execFileSync(
      ESBUILD,
      [
        SOURCE,
        '--bundle',
        '--format=esm',
        '--platform=node',
        // stores/browser.ts 与 stores/webPages.ts 会走到 @shared/*（如 webviewThrottle 的
        // normalizeKeepAwake），与其它 selftest 一致补上别名，否则 esbuild 解析失败。
        `--alias:@shared=${join(ROOT, 'src/shared')}`,
        '--outfile=' + out
      ],
      {
        cwd: ROOT,
        stdio: ['ignore', 'ignore', 'pipe']
      }
    )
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

  // 1. 裸文件名（不含 `/`）：**只**在会话 cwd 内解析，绝不拿 activeProject / 其余项目兜底。
  //    这正是用户投诉的场景：Mirai 会话（cwd=~/.mir/assistant-workspace）里点 `README.md`
  //    曾经降级到 mir 仓库的 README。
  const candidates = mod.resolveCandidatePaths('README.md', {
    remoteCwd: '/Users/alice/.mir/assistant-workspace',
    activeProject: mirVirtualProject,
    projects: [mirVirtualProject, repoProject, otherProject]
  })
  assert.deepEqual(candidates, ['/Users/alice/.mir/assistant-workspace/README.md'])

  // 1a. 即使 activeProject 是普通项目（含 README.md），裸文件名也不得拿它当基准目录。
  assert.deepEqual(
    mod.resolveCandidatePaths('README.md', {
      remoteCwd: '/Users/alice/.mir/assistant-workspace',
      activeProject: repoProject,
      projects: [mirVirtualProject, repoProject, otherProject]
    }),
    ['/Users/alice/.mir/assistant-workspace/README.md']
  )

  // 1b. 裸文件名 + 上下文绝对目录：允许（属于「本会话范围」），且排在 cwd 之前。
  assert.deepEqual(
    mod.resolveCandidatePaths('README.md', {
      remoteCwd: '/Users/alice/.mir/assistant-workspace',
      activeProject: repoProject,
      projects: [repoProject, otherProject],
      contextDirs: ['/Users/alice/work/demo/docs']
    }),
    [
      '/Users/alice/work/demo/docs/README.md',
      '/Users/alice/.mir/assistant-workspace/README.md'
    ]
  )

  // 1c. 裸文件名 + 上下文项目根（contextProjectRoots）：**不**对裸文件名生效（只对含 `/` 的相对路径生效）。
  assert.deepEqual(
    mod.resolveCandidatePaths('README.md', {
      remoteCwd: '/Users/alice/.mir/assistant-workspace',
      activeProject: mirVirtualProject,
      projects: [mirVirtualProject, repoProject],
      contextProjectRoots: ['/Users/alice/Documents/GitHub/mir']
    }),
    ['/Users/alice/.mir/assistant-workspace/README.md']
  )

  // 1d. 裸文件名没有 remoteCwd 时返回空（不再回落 activeProject / 项目列表）。
  assert.deepEqual(
    mod.resolveCandidatePaths('README.md', {
      remoteCwd: '',
      activeProject: repoProject,
      projects: [repoProject, otherProject]
    }),
    []
  )

  // 2. 含 `/` 的相对路径：保留全部降级——上下文项目根 -> remoteCwd -> activeProject -> 其余项目。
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

  // 2a. 含 `/` 的相对路径（Mirai 会话里 agent 提到的 mir 仓库路径）仍能命中 mir 项目。
  assert.deepEqual(
    mod.resolveCandidatePaths('src/main/foo.ts', {
      remoteCwd: '/Users/alice/.mir/assistant-workspace',
      activeProject: mirVirtualProject,
      projects: [mirVirtualProject, repoProject, otherProject]
    }),
    [
      '/Users/alice/.mir/assistant-workspace/src/main/foo.ts',
      '/Users/alice/Documents/GitHub/mir/src/main/foo.ts',
      '/Users/alice/work/demo/src/main/foo.ts'
    ]
  )

  // 2b. contextProjectRoots 只对含 `/` 的相对路径生效，且排在最前。
  assert.deepEqual(
    mod.resolveCandidatePaths('src/main/foo.ts', {
      remoteCwd: '/Users/alice/.mir/assistant-workspace',
      activeProject: mirVirtualProject,
      projects: [mirVirtualProject, repoProject],
      contextProjectRoots: ['/Users/alice/Documents/GitHub/mir']
    }),
    [
      '/Users/alice/Documents/GitHub/mir/src/main/foo.ts',
      '/Users/alice/.mir/assistant-workspace/src/main/foo.ts'
    ]
  )

  // 2c. isBareFileName：归一化（含剥前导 `./`）之后「不含 `/` 的相对路径」才算裸文件名。
  //     ⚠️ `./README.md` 必须算裸文件名——否则 `./` 里那个 `/` 会让它走「含目录的相对路径」的
  //     完整跨项目降级，用户投诉的 `README.md` 跳 mir 仓库会从这个写法原样复现（阻塞缺陷 1）。
  assert.equal(mod.isBareFileName('README.md'), true)
  assert.equal(mod.isBareFileName('gateway.ts:12'), true)
  assert.equal(mod.isBareFileName('./README.md'), true)
  assert.equal(mod.isBareFileName('./gateway.ts'), true)
  assert.equal(mod.isBareFileName('././README.md'), true)
  assert.equal(mod.isBareFileName('.\\README.md'), true)
  assert.equal(mod.isBareFileName('README.md:12'), true)
  assert.equal(mod.isBareFileName('./README.md:12'), true)
  // 真的带目录 / 显式父目录 / 绝对路径 / ~ 都不能被误判成裸文件名（必须保留跨项目降级）。
  assert.equal(mod.isBareFileName('src/main/foo.ts'), false)
  assert.equal(mod.isBareFileName('docs/README.md'), false)
  assert.equal(mod.isBareFileName('reports/02_x.pdf'), false)
  assert.equal(mod.isBareFileName('../README.md'), false)
  assert.equal(mod.isBareFileName('/tmp/foo.md'), false)
  assert.equal(mod.isBareFileName('~/notes/todo.md'), false)
  assert.equal(mod.isBareFileName(''), false)
  // `./` 剥完是空串 → 不算裸文件名（也不会拼出 `<cwd>/` 这种脏候选）。
  assert.equal(mod.isBareFileName('./'), false)
  assert.equal(mod.isBareFileName('././'), false)
  // 纯 `#` 只影响「有没有目录分隔符」这一判据（无分隔符 → true），但它在渲染侧/点击侧都不可达：
  // markdown.ts 的 file_ref 规则要求扩展名（`#` 不成链），markdownLink.ts 对 `href` 以 `#` 开头的
  // 锚点先走页内锚点分支、`normalizeLinkHref` 又把 `#…` 切成空串直接短路。
  assert.equal(mod.isBareFileName('#'), true)

  // 2c-2. normalizeResolveTarget / stripLeadingDotSegments：判定与拼接共用的同一口径。
  assert.equal(mod.normalizeResolveTarget('./README.md').path, 'README.md')
  assert.equal(mod.normalizeResolveTarget('././README.md').path, 'README.md')
  assert.equal(mod.normalizeResolveTarget('.\\README.md').path, 'README.md')
  assert.equal(mod.normalizeResolveTarget('./README.md:12').path, 'README.md')
  assert.equal(mod.normalizeResolveTarget('./README.md:12').line, 12)
  assert.equal(mod.normalizeResolveTarget('../README.md').path, '../README.md')
  assert.equal(mod.normalizeResolveTarget('src/main/foo.ts').path, 'src/main/foo.ts')
  assert.equal(mod.stripLeadingDotSegments('././a/b.ts'), 'a/b.ts')

  // 2c-3. isSessionScopedPath：裸文件名 与 `../` 前缀只允许会话内解析（`src/main/foo.ts` 等不在此列）。
  assert.equal(mod.isSessionScopedPath('README.md'), true)
  assert.equal(mod.isSessionScopedPath('./README.md'), true)
  assert.equal(mod.isSessionScopedPath('../README.md'), true)
  assert.equal(mod.isSessionScopedPath('src/main/foo.ts'), false)
  assert.equal(mod.isSessionScopedPath('docs/README.md'), false)
  assert.equal(mod.isSessionScopedPath('/tmp/foo.md'), false)

  // 2c-4. 阻塞缺陷 1 的最小复现：Mirai 会话下 `./README.md`（与 `.\README.md` / `././README.md`）
  //       候选**只含** <cwd>/README.md，绝不出现 mir / demo 项目的 README。
  for (const raw of ['./README.md', '.\\README.md', '././README.md', './README.md:12']) {
    assert.deepEqual(
      mod.resolveCandidatePaths(raw, {
        remoteCwd: '/Users/alice/.mir/assistant-workspace-s2',
        activeProject: repoProject,
        projects: [mirVirtualProject, repoProject, otherProject]
      }),
      ['/Users/alice/.mir/assistant-workspace-s2/README.md'],
      `./ 前缀写法必须只解析到会话 cwd：${raw}`
    )
  }
  // `../README.md` 显式指明了父目录（不算裸文件名），但同样只拼会话 cwd——否则
  // `<activeProject>/../README.md` 会跑到别的项目上层目录，换个写法复现同一投诉。
  assert.deepEqual(
    mod.resolveCandidatePaths('../README.md', {
      remoteCwd: '/Users/alice/.mir/assistant-workspace-s2',
      activeProject: repoProject,
      projects: [mirVirtualProject, repoProject, otherProject]
    }),
    ['/Users/alice/.mir/assistant-workspace-s2/../README.md']
  )
  // 真的带目录的相对路径仍保留跨项目降级（不能被 ./ 修复顺手打回）。
  assert.deepEqual(
    mod.resolveCandidatePaths('docs/README.md', {
      remoteCwd: '/Users/alice/.mir/assistant-workspace-s2',
      activeProject: repoProject,
      projects: [mirVirtualProject, repoProject, otherProject]
    }),
    [
      '/Users/alice/.mir/assistant-workspace-s2/docs/README.md',
      '/Users/alice/Documents/GitHub/mir/docs/README.md',
      '/Users/alice/work/demo/docs/README.md'
    ]
  )

  // 2d. collectResolveBaseDirs / collectResolveSearchRoots：裸文件名不跨项目，含 `/` 才允许跨项目。
  const scopeForBare = {
    remoteCwd: '/Users/alice/.mir/assistant-workspace',
    activeProject: repoProject,
    projects: [mirVirtualProject, repoProject, otherProject],
    contextProjectRoots: ['/Users/alice/Documents/GitHub/mir'],
    contextDirs: ['/Users/alice/work/demo/docs']
  }
  assert.deepEqual(mod.collectResolveBaseDirs('README.md', scopeForBare), [
    '/Users/alice/work/demo/docs',
    '/Users/alice/.mir/assistant-workspace'
  ])
  assert.deepEqual(mod.collectResolveSearchRoots('README.md', scopeForBare), [
    '/Users/alice/work/demo/docs',
    '/Users/alice/.mir/assistant-workspace'
  ])
  // `./README.md` 与 `../README.md` 同属「会话内路径」，基准目录 / 搜索根同样不跨项目。
  assert.deepEqual(mod.collectResolveBaseDirs('./README.md', scopeForBare), [
    '/Users/alice/work/demo/docs',
    '/Users/alice/.mir/assistant-workspace'
  ])
  assert.deepEqual(mod.collectResolveSearchRoots('./README.md', scopeForBare), [
    '/Users/alice/work/demo/docs',
    '/Users/alice/.mir/assistant-workspace'
  ])
  assert.deepEqual(mod.collectResolveSearchRoots('../README.md', scopeForBare), [
    '/Users/alice/work/demo/docs',
    '/Users/alice/.mir/assistant-workspace'
  ])
  // 含 `/` 的相对路径：上下文项目根 + 上下文目录 + cwd + activeProject + 其余项目（去重后）
  assert.deepEqual(mod.collectResolveBaseDirs('src/main/foo.ts', scopeForBare), [
    '/Users/alice/Documents/GitHub/mir',
    '/Users/alice/work/demo/docs',
    '/Users/alice/.mir/assistant-workspace',
    '/Users/alice/work/demo'
  ])
  assert.deepEqual(mod.collectResolveSearchRoots('src/main/foo.ts', scopeForBare), [
    '/Users/alice/Documents/GitHub/mir',
    '/Users/alice/work/demo/docs',
    '/Users/alice/.mir/assistant-workspace',
    '/Users/alice/work/demo'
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

  console.log('open-target:selftest 全部通过 (17 组断言)')
} finally {
  cleanup()
}

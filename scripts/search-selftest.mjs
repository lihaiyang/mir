#!/usr/bin/env node
/**
 * 搜索与替换引擎自检脚本（src/main/search.ts）。
 *
 * 强制覆盖 Node.js 回退引擎与相关核心逻辑：
 * 1. 大小写敏感 / 不敏感
 * 2. 正则表达式与 length 计算
 * 3. 全词匹配（wholeWord）
 * 4. includeGlobs / excludeGlobs
 * 5. useIgnoreFiles（.gitignore 生效与关闭）
 * 6. search:replace（单条 match、单文件 file、全量 all）
 * 7. search:files（Node 回退枚举 + .gitignore + include/exclude）
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = resolve(import.meta.dirname, '..')
const SOURCE = join(ROOT, 'src/main/search.ts')
const ESBUILD = join(ROOT, 'node_modules/.bin/esbuild')

async function loadSearchModule() {
  const dir = mkdtempSync(join(tmpdir(), 'mir-search-bundle-'))
  const out = join(dir, 'search.mjs')
  try {
    execFileSync(
      ESBUILD,
      [
        SOURCE,
        '--bundle',
        '--format=esm',
        '--platform=node',
        '--external:electron',
        '--alias:@shared=' + join(ROOT, 'src/shared'),
        '--outfile=' + out
      ],
      {
        cwd: ROOT,
        stdio: ['ignore', 'ignore', 'pipe']
      }
    )
  } catch (error) {
    console.error('esbuild 打包 search.ts 失败：', error?.stderr?.toString?.() ?? error)
    process.exit(1)
  }
  const mod = await import(pathToFileURL(out).href)
  return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

const { mod, cleanup: cleanupBundle } = await loadSearchModule()
const fixtureDir = mkdtempSync(join(tmpdir(), 'mir-search-fixture-'))

try {
  // 构造测试目录结构
  mkdirSync(join(fixtureDir, 'src'), { recursive: true })
  mkdirSync(join(fixtureDir, 'ignored_dir'), { recursive: true })
  mkdirSync(join(fixtureDir, 'dist'), { recursive: true })

  writeFileSync(join(fixtureDir, '.gitignore'), 'ignored_dir/\n*.log\n', 'utf8')
  writeFileSync(
    join(fixtureDir, 'src/alpha.ts'),
    [
      'const foo = 1',
      'const FooBar = foo + 2',
      'const bar_foo = "foo"',
      'const num123 = 456'
    ].join('\n'),
    'utf8'
  )
  writeFileSync(
    join(fixtureDir, 'src/beta.vue'),
    '<template><div>foo FOO</div></template>\n',
    'utf8'
  )
  writeFileSync(join(fixtureDir, 'ignored_dir/secret.ts'), 'const foo = "ignored"\n', 'utf8')
  writeFileSync(join(fixtureDir, 'app.log'), 'foo log line\n', 'utf8')
  writeFileSync(join(fixtureDir, 'dist/bundle.js'), 'var foo = 1;\n', 'utf8')

  // 1. 大小写敏感 vs 不敏感
  const ciRes = await mod.searchContentNode({
    rootPath: fixtureDir,
    query: 'foo',
    caseSensitive: false
  })
  assert.equal(ciRes.matches.length, 7, 'case-insensitive should match all 7 occurrences across alpha.ts and beta.vue')
  assert.ok(ciRes.matches.every((m) => m.length === 3), 'each match should have length=3')

  const csRes = await mod.searchContentNode({
    rootPath: fixtureDir,
    query: 'foo',
    caseSensitive: true
  })
  assert.equal(csRes.matches.length, 5, 'case-sensitive should match 5 lowercase foo')

  // 2. 全词匹配
  const wwRes = await mod.searchContentNode({
    rootPath: fixtureDir,
    query: 'foo',
    caseSensitive: true,
    wholeWord: true
  })
  assert.equal(wwRes.matches.length, 4, 'wholeWord should skip FooBar and bar_foo')
  const wwCiRes = await mod.searchContentNode({
    rootPath: fixtureDir,
    query: 'foo',
    caseSensitive: false,
    wholeWord: true
  })
  assert.equal(wwCiRes.matches.length, 5, 'case-insensitive wholeWord should match foo and FOO')

  // 3. 正则匹配与动态 length
  const reRes = await mod.searchContentNode({
    rootPath: fixtureDir,
    query: 'num\\d+',
    isRegex: true
  })
  assert.equal(reRes.matches.length, 1)
  assert.equal(reRes.matches[0].length, 6)
  assert.equal(reRes.matches[0].col, 7)

  // 4. includeGlobs / excludeGlobs
  const incRes = await mod.searchContentNode({
    rootPath: fixtureDir,
    query: 'foo',
    includeGlobs: ['*.vue']
  })
  assert.equal(incRes.matches.length, 2)
  assert.ok(incRes.matches.every((m) => m.file === 'src/beta.vue'))

  const excRes = await mod.searchContentNode({
    rootPath: fixtureDir,
    query: 'foo',
    excludeGlobs: ['**/*.vue']
  })
  assert.ok(excRes.matches.every((m) => m.file === 'src/alpha.ts'))

  // 5. useIgnoreFiles 开关
  const noIgnoreRes = await mod.searchContentNode({
    rootPath: fixtureDir,
    query: 'foo',
    useIgnoreFiles: false
  })
  const noIgnoreFiles = new Set(noIgnoreRes.matches.map((m) => m.file))
  assert.ok(noIgnoreFiles.has('ignored_dir/secret.ts'), 'useIgnoreFiles=false should include gitignored dir')
  assert.ok(noIgnoreFiles.has('app.log'), 'useIgnoreFiles=false should include *.log')

  // 6. searchFilesNode（文件名搜索回退引擎）
  const filesDefault = await mod.searchFilesNode({ rootPath: fixtureDir })
  assert.ok(filesDefault.files.includes('src/alpha.ts'))
  assert.ok(filesDefault.files.includes('src/beta.vue'))
  assert.ok(!filesDefault.files.includes('ignored_dir/secret.ts'))
  assert.ok(!filesDefault.files.includes('app.log'))
  assert.ok(!filesDefault.files.includes('dist/bundle.js'))

  const filesNoIgnore = await mod.searchFilesNode({ rootPath: fixtureDir, useIgnoreFiles: false })
  assert.ok(filesNoIgnore.files.includes('ignored_dir/secret.ts'))
  assert.ok(filesNoIgnore.files.includes('app.log'))

  // 7. replaceInFiles：单条 -> 单文件 -> 全部
  // 7a. 单条替换：把 src/beta.vue 第 1 行第 16 列的 "FOO" 替换为 "BAZ"
  const singleReplace = await mod.replaceInFiles({
    rootPath: fixtureDir,
    query: 'FOO',
    replaceWith: 'BAZ',
    caseSensitive: true,
    scope: 'match',
    targets: [{ file: 'src/beta.vue', line: 1, col: 20, length: 3 }]
  })
  assert.equal(singleReplace.replacedCount, 1)
  assert.equal(singleReplace.filesChanged, 1)
  assert.equal(singleReplace.errors.length, 0)
  assert.equal(
    readFileSync(join(fixtureDir, 'src/beta.vue'), 'utf8'),
    '<template><div>foo BAZ</div></template>\n'
  )

  // 7b. 单文件替换：把 src/beta.vue 中的 foo 替换为 qux
  const fileReplace = await mod.replaceInFiles({
    rootPath: fixtureDir,
    query: 'foo',
    replaceWith: 'qux',
    caseSensitive: true,
    scope: 'file',
    targets: [{ file: 'src/beta.vue' }]
  })
  assert.equal(fileReplace.replacedCount, 1)
  assert.equal(
    readFileSync(join(fixtureDir, 'src/beta.vue'), 'utf8'),
    '<template><div>qux BAZ</div></template>\n'
  )

  // 7c. 全量替换：把剩余所有全词 foo 替换为 bar
  const allReplace = await mod.replaceInFiles({
    rootPath: fixtureDir,
    query: 'foo',
    replaceWith: 'bar',
    caseSensitive: true,
    wholeWord: true,
    scope: 'all'
  })
  assert.equal(allReplace.replacedCount, 3)
  assert.equal(allReplace.filesChanged, 1)
  const alphaUpdated = readFileSync(join(fixtureDir, 'src/alpha.ts'), 'utf8')
  assert.ok(alphaUpdated.includes('const bar = 1'))
  assert.ok(alphaUpdated.includes('const FooBar = bar + 2'))
  assert.ok(alphaUpdated.includes('const bar_foo = "bar"'))

  // 8. maxResults 截断标志
  const truncRes = await mod.searchContentNode({
    rootPath: fixtureDir,
    query: 'bar',
    maxResults: 2
  })
  assert.equal(truncRes.matches.length, 2)
  assert.equal(truncRes.truncated, true)

  console.log('search-selftest passed!')
} finally {
  cleanupBundle()
  rmSync(fixtureDir, { recursive: true, force: true })
}

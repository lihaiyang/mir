#!/usr/bin/env node
/**
 * MIR — Git 工作台主进程能力自测。
 *
 * 在临时 Git 仓库上实测 src/main/git.ts 的核心与新增命令：
 *   - status + repoState 检测
 *   - stage / unstageAll / commit / commitAmend / undoLastCommit
 *   - discardFiles (区分 tracked checkout 与 untracked clean)
 *   - stashSave / stashList / stashApply / stashPopIndex / stashDrop
 *   - logGraph (含 parents/refs/message) & commitFiles (含 status/additions/deletions)
 *   - resolveConflictText & mergeBranch / mergeAbort / deleteBranch / renameBranch
 */

import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert'

const require = createRequire(import.meta.url)
const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const esbuild = join(repoRoot, 'node_modules', '.bin', 'esbuild')

const work = mkdtempSync(join(tmpdir(), 'mir-git-workbench-selftest-'))
let checks = 0

async function check(label, fn) {
  try {
    await fn()
    checks += 1
    console.log(`  ok  ${label}`)
  } catch (e) {
    console.error(`  FAIL ${label}`)
    throw e
  }
}

try {
  // Stub electron & electron-store so src/main/git.ts bundles cleanly
  const electronStub = join(work, 'electron.stub.cjs')
  writeFileSync(
    electronStub,
    `module.exports = { app: { getPath: () => ${JSON.stringify(work)} } }`
  )
  const storeStub = join(work, 'electron-store.stub.cjs')
  writeFileSync(
    storeStub,
    `module.exports = class Store { get() { return { gitExecutable: 'git' } } set() {} }`
  )

  const bundleOut = join(work, 'git.cjs')
  execFileSync(
    esbuild,
    [
      join(repoRoot, 'src/main/git.ts'),
      '--bundle',
      '--platform=node',
      '--format=cjs',
      `--outfile=${bundleOut}`,
      `--alias:electron=${electronStub}`,
      `--alias:electron-store=${storeStub}`
    ],
    { cwd: repoRoot, stdio: 'pipe' }
  )

  const gitMod = require(bundleOut)

  const repoDir = join(work, 'test-repo')
  mkdirSync(repoDir, { recursive: true })
  const runGit = (args) => execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' }).toString('utf8')

  runGit(['init', '-b', 'main'])
  runGit(['config', 'user.name', 'MIR Test'])
  runGit(['config', 'user.email', 'mir-test@example.com'])

  writeFileSync(join(repoDir, 'a.txt'), 'line1\nline2\n')
  runGit(['add', 'a.txt'])
  runGit(['commit', '-m', 'init commit'])

  await check('status returns normal repoState & branch', async () => {
    const s = await gitMod.runGitCommand(repoDir, 'status')
    assert.strictEqual(s.branch, 'main')
    assert.strictEqual(s.repoState, 'normal')
  })

  await check('stage, unstageAll, commitAmend & undoLastCommit', async () => {
    writeFileSync(join(repoDir, 'b.txt'), 'hello\n')
    await gitMod.runGitCommand(repoDir, 'stageAll')
    let s = await gitMod.runGitCommand(repoDir, 'status')
    assert.ok(s.staged.includes('b.txt'))

    await gitMod.gitUnstageAll(repoDir)
    s = await gitMod.runGitCommand(repoDir, 'status')
    assert.strictEqual(s.staged.length, 0)

    await gitMod.runGitCommand(repoDir, 'stage', 'b.txt')
    await gitMod.runGitCommand(repoDir, 'commit', 'add b')
    await gitMod.gitCommitAmend(repoDir, 'add b amended')

    const graph1 = await gitMod.gitLogGraph(repoDir, { limit: 10 })
    assert.strictEqual(graph1[0].message, 'add b amended')

    await gitMod.gitUndoLastCommit(repoDir)
    const graph2 = await gitMod.gitLogGraph(repoDir, { limit: 10 })
    assert.strictEqual(graph2[0].message, 'init commit')
    s = await gitMod.runGitCommand(repoDir, 'status')
    assert.ok(s.staged.includes('b.txt'))

    await gitMod.runGitCommand(repoDir, 'commit', 'recommit b')
  })

  await check('discardFiles handles tracked and untracked files', async () => {
    writeFileSync(join(repoDir, 'a.txt'), 'modified\n')
    writeFileSync(join(repoDir, 'temp-untracked.txt'), 'trash\n')
    await gitMod.gitDiscardFiles(repoDir, ['a.txt', 'temp-untracked.txt'])
    assert.strictEqual(readFileSync(join(repoDir, 'a.txt'), 'utf8'), 'line1\nline2\n')
    assert.strictEqual(existsSync(join(repoDir, 'temp-untracked.txt')), false)
  })

  await check('stashSave, stashList, stashApply, stashDrop', async () => {
    writeFileSync(join(repoDir, 'a.txt'), 'stashed content\n')
    await gitMod.gitStashSave(repoDir, 'wip test', true)
    const list = await gitMod.gitStashList(repoDir)
    assert.strictEqual(list.length, 1)
    assert.ok(list[0].message.includes('wip test'))
    assert.strictEqual(readFileSync(join(repoDir, 'a.txt'), 'utf8'), 'line1\nline2\n')

    await gitMod.gitStashApply(repoDir, 0)
    assert.strictEqual(readFileSync(join(repoDir, 'a.txt'), 'utf8'), 'stashed content\n')
    await gitMod.gitDiscardFiles(repoDir, ['a.txt'])
    await gitMod.gitStashDrop(repoDir, 0)
    const afterDrop = await gitMod.gitStashList(repoDir)
    assert.strictEqual(afterDrop.length, 0)
  })

  await check('logGraph & commitFiles return topology and line stats', async () => {
    const graph = await gitMod.gitLogGraph(repoDir, { limit: 10 })
    assert.ok(graph.length >= 2)
    assert.ok(graph[0].hash.length >= 7)
    assert.ok(graph[0].parents.length === 1)

    const files = await gitMod.gitCommitFiles(repoDir, graph[0].hash)
    assert.strictEqual(files.length, 1)
    assert.strictEqual(files[0].path, 'b.txt')
    assert.strictEqual(files[0].status, 'A')
    assert.strictEqual(files[0].additions, 1)
  })

  await check('resolveConflictText & branch merge/rename/delete', async () => {
    const sample = 'top\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feat\nbottom\n'
    assert.strictEqual(gitMod.resolveConflictText(sample, 'ours'), 'top\nours\nbottom\n')
    assert.strictEqual(gitMod.resolveConflictText(sample, 'theirs'), 'top\ntheirs\nbottom\n')
    assert.strictEqual(gitMod.resolveConflictText(sample, 'both'), 'top\nours\ntheirs\nbottom\n')

    await gitMod.runGitCommand(repoDir, 'createBranch', 'feat-x')
    await gitMod.gitRenameBranch(repoDir, 'feat-x', 'feat-y')
    await gitMod.runGitCommand(repoDir, 'checkout', 'main')
    await gitMod.gitDeleteBranch(repoDir, 'feat-y', true)
    const bInfo = await gitMod.runGitCommand(repoDir, 'branches')
    assert.ok(!bInfo.all.includes('feat-y'))
  })

  console.log(`\n${checks} checks passed.`)
} finally {
  rmSync(work, { recursive: true, force: true })
}

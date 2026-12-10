#!/usr/bin/env node
/**
 * MIR — normalizeGitRepoUrl 边界自测。
 *
 * 用法（仓库根目录）：
 *   node scripts/git-url-normalize-selftest.mjs
 */

import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert'

const require = createRequire(import.meta.url)
const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const esbuild = join(repoRoot, 'node_modules', '.bin', 'esbuild')

const work = mkdtempSync(join(tmpdir(), 'mir-git-url-selftest-'))
let checks = 0

function check(label, fn) {
  try {
    fn()
    checks += 1
    console.log(`  ok  ${label}`)
  } catch (e) {
    console.error(`  FAIL ${label}`)
    throw e
  }
}

try {
  const userData = join(work, 'userData')
  mkdirSync(userData, { recursive: true })
  const stub = join(work, 'electron.stub.cjs')
  writeFileSync(stub, `
module.exports = {
  app: { getPath: () => ${JSON.stringify(userData)}, getVersion: () => '0.0.0' },
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
  Notification: class { static isSupported() { return false } show() {} },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  shell: { openPath: () => {} }
}
`)

  const outfile = join(work, 'plugins.cjs')
  execFileSync(esbuild, [
    join(repoRoot, 'src/main/plugins.ts'),
    '--bundle',
    '--platform=node',
    '--format=cjs',
    `--outfile=${outfile}`,
    `--alias:electron=${stub}`
  ], { cwd: repoRoot, stdio: 'pipe' })

  const { normalizeGitRepoUrl } = require(outfile)

  check('SCP-style SSH with .git', () => {
    assert.deepStrictEqual(normalizeGitRepoUrl('git@github.com:user/repo.git'), {
      repoUrl: 'git@github.com:user/repo.git'
    })
  })

  check('SCP-style SSH nested group without .git + trailing slash & query', () => {
    assert.deepStrictEqual(normalizeGitRepoUrl('git@code.company.com:group/sub/repo/?foo=bar#top'), {
      repoUrl: 'git@code.company.com:group/sub/repo'
    })
  })

  check('SCP-style SSH with /tree/branch/subPath', () => {
    assert.deepStrictEqual(normalizeGitRepoUrl('git@github.com:org/repo/tree/feat-1/plugins/foo'), {
      repoUrl: 'git@github.com:org/repo',
      inferredBranch: 'feat-1',
      inferredSubPath: 'plugins/foo'
    })
  })

  check('ssh:// with port', () => {
    assert.deepStrictEqual(normalizeGitRepoUrl('ssh://git@host.company.com:2222/org/repo.git'), {
      repoUrl: 'ssh://git@host.company.com:2222/org/repo.git'
    })
  })

  check('git clone + quotes + git+ prefix', () => {
    assert.deepStrictEqual(normalizeGitRepoUrl('git clone "git+https://github.com/u/r.git"'), {
      repoUrl: 'https://github.com/u/r.git'
    })
  })

  check('GitHub web /tree/<branch>/<subPath>?query#hash', () => {
    assert.deepStrictEqual(
      normalizeGitRepoUrl('https://github.com/u/r/tree/main/plugins/foo?tab=readme#top'),
      {
        repoUrl: 'https://github.com/u/r',
        inferredBranch: 'main',
        inferredSubPath: 'plugins/foo'
      }
    )
  })

  check('GitHub web /blob/<branch>/... strips to repo + branch + subPath', () => {
    assert.deepStrictEqual(
      normalizeGitRepoUrl('https://github.com/u/r/blob/v1.0/packages/a/plugin.json'),
      {
        repoUrl: 'https://github.com/u/r',
        inferredBranch: 'v1.0',
        inferredSubPath: 'packages/a/plugin.json'
      }
    )
  })

  check('GitLab /-/tree/<branch>/<subPath>', () => {
    assert.deepStrictEqual(
      normalizeGitRepoUrl('https://gitlab.com/g/sub/r/-/tree/dev/sub/dir/'),
      {
        repoUrl: 'https://gitlab.com/g/sub/r',
        inferredBranch: 'dev',
        inferredSubPath: 'sub/dir'
      }
    )
  })

  check('GitLab /-/commits/<branch>', () => {
    assert.deepStrictEqual(
      normalizeGitRepoUrl('https://gitlab.com/g/r/-/commits/release?ref_type=heads'),
      {
        repoUrl: 'https://gitlab.com/g/r',
        inferredBranch: 'release'
      }
    )
  })

  check('git:// protocol with trailing slash', () => {
    assert.deepStrictEqual(normalizeGitRepoUrl('git://git.example.com/org/repo.git/'), {
      repoUrl: 'git://git.example.com/org/repo.git'
    })
  })

  check('rejects empty string', () => {
    assert.throws(() => normalizeGitRepoUrl('   '), /required/i)
  })

  check('rejects unsupported protocol', () => {
    assert.throws(() => normalizeGitRepoUrl('ftp://example.com/u/r.git'), /Unsupported Git URL protocol/i)
  })

  check('rejects URL with extra tokens/whitespace', () => {
    assert.throws(() => normalizeGitRepoUrl('https://github.com/u/r.git --branch main'), /unexpected whitespace/i)
  })

  check('rejects invalid SCP SSH without owner/repo', () => {
    assert.throws(() => normalizeGitRepoUrl('git@github.com:repo'), /Invalid SSH Git URL/i)
  })

  console.log(`\nAll ${checks} checks passed.`)
} finally {
  rmSync(work, { recursive: true, force: true })
}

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
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, delimiter, dirname } from 'node:path'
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

  const {
    normalizeGitRepoUrl,
    formatGitInstallError,
    buildPluginExecEnv,
    resolveNpmExecution
  } = require(outfile)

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

  check('dev.example.com personal repo with /file/list and uppercase ~owner', () => {
    assert.deepStrictEqual(
      normalizeGitRepoUrl('https://dev.example.com/code/repo-detail/~EXAMPLEUSER/my-plugin/file/list'),
      {
        repoUrl: 'ssh://git@git.example.com/~exampleuser/my-plugin.git'
      }
    )
  })

  check('dev.example.com org repo with /commits?ref=main', () => {
    assert.deepStrictEqual(
      normalizeGitRepoUrl('https://dev.example.com/code/repo-detail/org-team/my-plugin/commits?ref=main'),
      {
        repoUrl: 'ssh://git@git.example.com/org-team/my-plugin.git',
        inferredBranch: 'main'
      }
    )
  })

  check('code.example.com bare repo url with ~user preserves sshHost', () => {
    assert.deepStrictEqual(
      normalizeGitRepoUrl('https://code.example.com/code/repo-detail/~user/repo'),
      {
        repoUrl: 'ssh://git@code.example.com/~user/repo.git'
      }
    )
  })

  check('dev.example.com ignores invalid ref query param', () => {
    assert.deepStrictEqual(
      normalizeGitRepoUrl('https://dev.example.com/code/repo-detail/org/repo/merge-requests?ref=bad..branch'),
      {
        repoUrl: 'ssh://git@git.example.com/org/repo.git'
      }
    )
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

  // formatGitInstallError tests
  check('formatGitInstallError: repository not found / 404', () => {
    const err = Object.assign(new Error('Command failed: git clone --depth 1 https://github.com/u/r /tmp/x'), {
      stderr: "Cloning into '/tmp/x'...\nfatal: repository 'https://github.com/u/r/' not found"
    })
    assert.strictEqual(
      formatGitInstallError(err, 'https://github.com/u/r'),
      '无法访问仓库 (https://github.com/u/r)：仓库不存在或为私有仓库未公开，请检查地址或仓库权限。'
    )

    const err404 = new Error('The requested URL returned error: 404')
    assert.strictEqual(
      formatGitInstallError(err404, 'https://github.com/u/r'),
      '无法访问仓库 (https://github.com/u/r)：仓库不存在或为私有仓库未公开，请检查地址或仓库权限。'
    )
  })

  check('formatGitInstallError: authentication / SSH / host key failure', () => {
    const authErr = Object.assign(new Error('Command failed: git clone https://github.com/u/private.git'), {
      stderr: "fatal: could not read Username for 'https://github.com': terminal prompts disabled"
    })
    assert.strictEqual(
      formatGitInstallError(authErr, 'https://github.com/u/private.git'),
      '仓库鉴权失败 (https://github.com/u/private.git)：请检查 SSH 密钥配置、主机指纹信任或改用公开 HTTPS 地址。'
    )

    const sshErr = Object.assign(new Error('Command failed: git clone git@github.com:u/private.git'), {
      stderr: 'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.'
    })
    assert.strictEqual(
      formatGitInstallError(sshErr, 'git@github.com:u/private.git'),
      '仓库鉴权失败 (git@github.com:u/private.git)：请检查 SSH 密钥配置、主机指纹信任或改用公开 HTTPS 地址。'
    )

    const hostKeyErr = new Error('Host key verification failed.\nfatal: Could not read from remote repository.')
    assert.strictEqual(
      formatGitInstallError(hostKeyErr, 'git@example.com:u/r.git'),
      '仓库鉴权失败 (git@example.com:u/r.git)：请检查 SSH 密钥配置、主机指纹信任或改用公开 HTTPS 地址。'
    )
  })

  check('formatGitInstallError: branch not found', () => {
    const branchErr = Object.assign(new Error('Command failed: git clone --branch bad-branch https://github.com/u/r'), {
      stderr: "Cloning into '/tmp/x'...\nfatal: Remote branch bad-branch not found in upstream origin"
    })
    assert.strictEqual(
      formatGitInstallError(branchErr, 'https://github.com/u/r', 'bad-branch'),
      '未找到目标分支 (bad-branch)，请检查分支名称是否正确。'
    )

    const refErr = new Error("fatal: couldn't find remote ref refs/heads/missing")
    assert.strictEqual(
      formatGitInstallError(refErr, 'https://github.com/u/r'),
      '未找到目标分支，请检查分支名称是否正确。'
    )
  })

  check('formatGitInstallError: network timeout / DNS / connection failure', () => {
    const dnsErr = Object.assign(new Error('Command failed: git clone https://nonexistent.invalid/u/r'), {
      stderr: "fatal: unable to access 'https://nonexistent.invalid/u/r/': Could not resolve host: nonexistent.invalid"
    })
    assert.strictEqual(
      formatGitInstallError(dnsErr, 'https://nonexistent.invalid/u/r'),
      '连接 Git 仓库超时或网络不可达 (https://nonexistent.invalid/u/r)，请检查网络或代理设置后重试。'
    )

    const timeoutErr = Object.assign(new Error('Command failed: git clone https://github.com/u/r'), {
      stderr: 'fatal: unable to access: Connection timed out after 10000 milliseconds',
      killed: true
    })
    assert.strictEqual(
      formatGitInstallError(timeoutErr, 'https://github.com/u/r'),
      '连接 Git 仓库超时或网络不可达 (https://github.com/u/r)，请检查网络或代理设置后重试。'
    )
  })

  check('formatGitInstallError: fallback strips Command failed prefix and caps length', () => {
    const longMsg = 'x'.repeat(300)
    const fallbackErr = Object.assign(new Error(`Command failed: git clone https://github.com/u/r /tmp/x`), {
      stderr: `fatal: unexpected error: ${longMsg}`
    })
    const formatted = formatGitInstallError(fallbackErr, 'https://github.com/u/r')
    assert.ok(!formatted.includes('Command failed:'))
    assert.ok(formatted.startsWith('fatal: unexpected error:'))
    assert.ok(formatted.length <= 220)
  })

  check('buildPluginExecEnv augments minimal PATH with well-known dirs', () => {
    const env = buildPluginExecEnv({ PATH: '/usr/bin' })
    const parts = (env.PATH || '').split(delimiter).filter(Boolean)
    assert.ok(parts.includes('/usr/bin'))
    assert.ok(parts.length >= 1)
  })

  check('resolveNpmExecution finds npm in custom dir under minimal PATH and prepends npm dir', () => {
    const fakeBinDir = join(work, 'fake-node-bin')
    mkdirSync(fakeBinDir, { recursive: true })
    const isWin = process.platform === 'win32'
    const fakeNpmPath = join(fakeBinDir, isWin ? 'npm.cmd' : 'npm')
    writeFileSync(fakeNpmPath, isWin ? '@echo off\r\necho ok\r\n' : '#!/bin/sh\necho ok\n')
    if (!isWin) chmodSync(fakeNpmPath, 0o755)

    const result = resolveNpmExecution({ PATH: `${fakeBinDir}${delimiter}/usr/bin` })
    assert.strictEqual(result.npmBin, fakeNpmPath)
    assert.strictEqual((result.env.PATH || '').split(delimiter)[0], dirname(fakeNpmPath))
    assert.strictEqual(result.shell, isWin)
  })

  console.log(`\nAll ${checks} checks passed.`)
} finally {
  rmSync(work, { recursive: true, force: true })
}

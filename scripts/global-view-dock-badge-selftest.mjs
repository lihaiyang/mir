#!/usr/bin/env node
/**
 * GlobalView Dock 未读消息角标汇总自测（防回归闸）。
 *
 * 覆盖：
 *   1. parseGlobalViewBadgeCount：'4'、'99+'、''、'abc'、负数、0、NaN、小数
 *   2. calcGlobalViewsDockBadge：
 *      - badgeType: 'danger'（含函数形式）解析 badge（含函数形式）
 *      - badgeType: 'default' / 'accent' / undefined（含函数形式）被正确跳过
 *      - 显式 dockBadge（数字与函数）优先于 badge（含 dockBadge=0 覆盖 danger、负数/NaN 归 0、小数向下取整）
 *      - 多插件累加
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-global-view-dock-badge-selftest-'))
const require = createRequire(import.meta.url)

let passed = 0
let failed = 0

function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (err) {
    failed++
    console.error(`  FAIL  ${name} -> ${err?.message || err}`)
  }
}

try {
  const out = join(work, 'dockBadge.cjs')
  execFileSync(
    join(root, 'node_modules/.bin/esbuild'),
    [
      join(root, 'src/renderer/src/plugins/dockBadge.ts'),
      '--bundle',
      '--platform=node',
      '--format=cjs',
      `--outfile=${out}`
    ],
    { cwd: root, stdio: 'pipe' }
  )

  const { parseGlobalViewBadgeCount, calcGlobalViewsDockBadge } = require(out)

  check('parseGlobalViewBadgeCount: 支持数字字符串与 99+', () => {
    assert.equal(parseGlobalViewBadgeCount('4'), 4)
    assert.equal(parseGlobalViewBadgeCount(' 12 '), 12)
    assert.equal(parseGlobalViewBadgeCount('99+'), 99)
    assert.equal(parseGlobalViewBadgeCount(7), 7)
    assert.equal(parseGlobalViewBadgeCount(3.9), 3)
  })

  check('parseGlobalViewBadgeCount: 忽略空串/非数字/0/负数/NaN', () => {
    assert.equal(parseGlobalViewBadgeCount(''), 0)
    assert.equal(parseGlobalViewBadgeCount('   '), 0)
    assert.equal(parseGlobalViewBadgeCount('abc'), 0)
    assert.equal(parseGlobalViewBadgeCount('0'), 0)
    assert.equal(parseGlobalViewBadgeCount('-5'), 0)
    assert.equal(parseGlobalViewBadgeCount(0), 0)
    assert.equal(parseGlobalViewBadgeCount(-3), 0)
    assert.equal(parseGlobalViewBadgeCount(Number.NaN), 0)
    assert.equal(parseGlobalViewBadgeCount(Number.POSITIVE_INFINITY), 0)
    assert.equal(parseGlobalViewBadgeCount(null), 0)
    assert.equal(parseGlobalViewBadgeCount(undefined), 0)
  })

  check('calcGlobalViewsDockBadge: badgeType=danger 解析 badge（含函数）', () => {
    assert.equal(
      calcGlobalViewsDockBadge([
        { badgeType: 'danger', badge: '4' },
        { badgeType: () => 'danger', badge: () => '99+' },
        { badgeType: 'danger', badge: '' },
        { badgeType: 'danger', badge: 'abc' }
      ]),
      103
    )
  })

  check('calcGlobalViewsDockBadge: badgeType=default/accent/undefined 被跳过', () => {
    assert.equal(
      calcGlobalViewsDockBadge([
        { badgeType: 'default', badge: '5' },
        { badgeType: 'accent', badge: '8' },
        { badge: '12' },
        { badgeType: () => 'default', badge: () => '9' },
        { badgeType: () => 'accent', badge: () => '3' }
      ]),
      0
    )
  })

  check('calcGlobalViewsDockBadge: 显式 dockBadge 优先于 badge 且支持数字/函数/覆盖 danger', () => {
    assert.equal(
      calcGlobalViewsDockBadge([
        // dockBadge=0 覆盖 badgeType='danger' + badge='10'
        { badgeType: 'danger', badge: '10', dockBadge: 0 },
        // dockBadge 为函数，且无 badgeType
        { badge: '99', dockBadge: () => 6 },
        // dockBadge 为负数或 NaN 时归 0，不回退 badge
        { badgeType: 'danger', badge: '5', dockBadge: -2 },
        { badgeType: 'danger', badge: '5', dockBadge: () => Number.NaN },
        // dockBadge 小数向下取整
        { dockBadge: 2.8 }
      ]),
      8
    )
  })

  check('calcGlobalViewsDockBadge: 多插件累加混合场景', () => {
    assert.equal(
      calcGlobalViewsDockBadge([
        { badgeType: 'danger', badge: () => '4' }, // mir-daxiang
        { badgeType: 'default', badge: () => '2' }, // mir-cloud-dev (应跳过)
        { badgeType: 'accent', badge: '1', dockBadge: () => 3 }, // 显式声明 dockBadge
        { badgeType: 'danger', badge: '99+' } // 另一提醒类插件
      ]),
      106
    )
  })
} finally {
  rmSync(work, { recursive: true, force: true })
}

console.log(`\nglobal-view-dock-badge-selftest: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

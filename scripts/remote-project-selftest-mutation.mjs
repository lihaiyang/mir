#!/usr/bin/env node
/**
 * remote-project-selftest 的变异测试（确保闸里的断言不是恒真）。
 *
 * 思路同 pty-spawn-selftest-mutation.mjs：把闸 + 它依赖的源码复制到临时目录，
 * 对副本注入一个个「已知回归」，再跑闸 —— 每个变异都必须让闸变红并命中预期断言，
 * 否则说明那条断言是摆设（谎报绿灯）。
 *
 * 覆盖的变异：
 *   M1 pathMap 去掉越界判断（`..` 也能映射出去）
 *   M2 pathMap 用字符串前缀代替段级比较（/a/b 命中 /a/bc）
 *   M3 pathMap 锚点本身不映射到 remoteRoot
 *   M4 锚点哈希截断变短 → 冲突（同前缀不同路径撞在一起）
 *   M5 指纹 TOFU 首次连接静默接受（跳过确认）
 *   M6 指纹变化时自动重连也不轮换（写回被删）
 *   M7 writeFile 去掉 revision 乐观锁校验（覆盖别人改动）
 *   M8 assertRemotePath 允许相对路径
 *   M9 退避重连次数上限失效（maxAttempts 变成无限）
 *   M10 shellQuote 不转义内嵌单引号（命令注入面）
 *   M11 SFTP 不复用（每次新建，丢掉 entry.sftp 缓存）
 *   M12 无 keyPath 时也写 IdentityFile / IdentitiesOnly
 *   M13 主动断开也重连（去掉 close 监听里的 !expected 守卫）
 *   M14 退避抖动删掉（固定 0，多个项目同时重连会形成尖峰）
 *   M15 remove() 对目录不递归（只 unlink → 远程目录删不掉，F17 回归）
 *   M17 老结构缺 poolKey 时不现算（连接池键退化成空串 → 老数据连不上）
 *   M33 connect 不深度解包就把 store 里的响应式绑定传进 IPC（DataCloneError）
 * 用法：node scripts/remote-project-selftest-mutation.mjs
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 闸依赖的源码 + 闸本身，复制到临时目录后注入变异。 */
const SRC_FILES = [
  'scripts/remote-project-selftest.mjs',
  'src/shared/pathMap.ts',
  'src/shared/remoteProject.ts',
  'src/main/remote/anchor.ts',
  'src/main/remote/sshPool.ts',
  'src/main/remote/sshTypes.ts',
  // 多跳 + 交互式认证拆出的两个新模块（sshPool 直接 import 它们，缺一个就 bundle 失败）
  'src/main/remote/authBridge.ts',
  'src/main/remote/hopPool.ts',
  'src/main/remote/sshConfig.ts',
  'src/main/remote/recovery.ts',
  'src/main/remote/remoteFs.ts',
  'src/main/remote/remoteTerminal.ts',
  'src/shared/resources.ts',
  'src/shared/remoteAnchor.ts',
  'src/main/remote/anchorMigration.ts',
  'src/main/remote/projectIpc.ts',
  'src/main/index.ts',
  'src/preload/index.ts',
  'src/renderer/env.d.ts',
  'src/renderer/src/stores/projects.ts',
  'src/renderer/src/stores/remoteProject.ts',
  'src/renderer/src/utils/reactivePlain.ts',
  'src/renderer/src/composables/useFileTree.ts',
  'src/renderer/src/components/center/TerminalTab.vue',
  'src/renderer/src/utils/remoteProjectIo.ts',
  'src/renderer/src/plugins/loader.ts'
]

const MUTATIONS = [
  {
    name: 'M1 pathMap 去掉越界判断（`..` 也能映射出去）',
    file: 'src/shared/pathMap.ts',
    patch: (src) =>
      src
        .replace('  if (!isInsideAnchor(anchorPath, localPath)) return localPath\n', '')
        .replace(
          '  const anchor = parse(anchorPath)\n  const target = parse(localPath)\n  const rel = target.segs.slice(anchor.segs.length)',
          '  const anchor = parse(anchorPath)\n  const target = parse(localPath)\n  const rel = target.segs.slice(anchor.segs.length)'
        ),
    expect: 'P1-3 越界'
  },
  {
    name: 'M2 pathMap 用字符串前缀代替段级比较',
    file: 'src/shared/pathMap.ts',
    patch: (src) =>
      src.replace(
        `  if (!sameRoot(anchor.root, target.root)) return false
  if (target.segs.length < anchor.segs.length) return false
  for (let i = 0; i < anchor.segs.length; i++) {
    if (target.segs[i] !== anchor.segs[i]) return false
  }
  return true`,
        `  return normalizeLocalPath(p).startsWith(normalizeLocalPath(anchorPath))`
      ),
    expect: 'P1-5'
  },
  {
    name: 'M3 锚点本身不映射到 remoteRoot',
    file: 'src/shared/pathMap.ts',
    patch: (src) =>
      src.replace(
        '  const rel = target.segs.slice(anchor.segs.length)\n  const root = parse(remotePath)',
        "  const rel = target.segs.slice(anchor.segs.length)\n  if (rel.length === 0) return localPath\n  const root = parse(remotePath)"
      ),
    expect: 'P1-2'
  },
  {
    name: 'M4 锚点哈希只取 4 位（嵌套前缀会撞）',
    file: 'src/main/remote/anchor.ts',
    patch: (src) => src.replace('.slice(0, 20)', '.slice(0, 4)'),
    expect: 'P2-2'
  },
  {
    name: 'M5 指纹 TOFU 首次连接静默接受（跳过确认）',
    file: 'src/main/remote/sshPool.ts',
    patch: (src) =>
      src.replace(
        `            if (!stored) {
              // 首次连接：绝不静默接受，把指纹交回渲染层让用户确认。
              if (options.acceptFingerprint === fp) {`,
        `            if (!stored) {
              this.hostKeys.write(hostPort, fp)
              done(true)
              return
              if (options.acceptFingerprint === fp) {`
      ),
    expect: 'P3-1'
  },
  {
    name: 'M6 指纹变化时自动重连也不轮换（写回被删）',
    file: 'src/main/remote/sshPool.ts',
    patch: (src) =>
      src.replace(
        `              if (options.autoRotateHostKey === true) {
                this.log(
                  '[remote-project] SSH 主机指纹已更新（容器可能被重建）：' + hostPort + ' ' + stored + ' → ' + fp
                )
                this.hostKeys.write(hostPort, fp)
                done(true)
                return
              }`,
        `              if (options.autoRotateHostKey === true) {
                done(true)
                return
              }`
      ),
    expect: 'P3-11'
  },
  {
    name: 'M7 writeFile 去掉 revision 乐观锁校验（会覆盖别人改动）',
    file: 'src/main/remote/remoteFs.ts',
    patch: (src) =>
      src.replace(
        `    if (original.revision !== revision) {
      throw new RemoteFsError('远程文件已被修改，请重新读取后合并再保存', 'FS_STALE_REVISION')
    }`,
        `    // 变异：校验被删掉`
      ),
    expect: 'P5-3'
  },
  {
    name: 'M8 assertRemotePath 允许相对路径',
    file: 'src/main/remote/remoteFs.ts',
    patch: (src) => src.replace("    !value.startsWith('/') ||\n", ''),
    expect: 'P4 拒绝非法路径：相对路径'
  },
  {
    name: 'M9 退避重连次数上限失效（maxAttempts 变成无限）',
    file: 'src/main/remote/recovery.ts',
    patch: (src) => src.replace('        if (state.attempts >= this.maxAttempts) {', '        if (false) {'),
    expect: 'P3-13 重连次数不超过'
  },
  {
    name: 'M10 shellQuote 不转义内嵌单引号（命令注入面）',
    file: 'src/main/remote/sshPool.ts',
    patch: (src) => {
      const start = src.indexOf('export function shellQuote')
      const end = src.indexOf('\n}', start)
      if (start === -1 || end === -1) return src
      return (
        src.slice(0, start) +
        'export function shellQuote(value: string): string {\n  return "\'" + String(value) + "\'"' +
        src.slice(end)
      )
    },
    expect: 'P7-1b'
  },
  {
    name: 'M11 SFTP 不复用（每次新建，丢掉 entry.sftp 缓存）',
    file: 'src/main/remote/sshPool.ts',
    patch: (src) =>
      src.replace(
        `    const entry = this.require(poolKey)
    if (entry.sftp && !entry.sftp.destroyed) return entry.sftp`,
        `    const entry = this.require(poolKey)
    if (false) return entry.sftp!`
      ).replace(
        `    if (!entry.sftpPromise) {`,
        `    if (true) {`
      ),
    expect: 'P3-21'
  },
  {
    name: 'M12 无 keyPath 时也写 IdentityFile / IdentitiesOnly',
    file: 'src/main/remote/sshConfig.ts',
    patch: (src) => src.replace('  if (keyPath) {\n    directives.push(', '  if (true) {\n    directives.push('),
    expect: 'P6-2b'
  },
  {
    name: 'M13 主动断开也重连（去掉 close 监听里的 !expected 守卫）',
    file: 'src/main/remote/sshPool.ts',
    patch: (src) => src.replace('      if (!expected && !this.disposed) void this.recover(entry)', '      if (!this.disposed) void this.recover(entry)'),
    expect: 'P3-14 主动断开后未创建任何恢复记录'
  },
  {
    name: 'M14 退避抖动删掉（固定 0，多个项目同时重连会形成尖峰）',
    file: 'src/main/remote/recovery.ts',
    patch: (src) => src.replace('  const jitter = base * 0.2 * (random() * 2 - 1)', '  const jitter = 0'),
    expect: 'P3-20 backoffDelay 带'
  },
  {
    name: 'M15 remove() 对目录不递归（只 unlink → 远程目录删不掉）',
    file: 'src/main/remote/remoteFs.ts',
    patch: (src) =>
      src.replace(
        `    if (attrs.isDirectory() && !attrs.isSymbolicLink()) {
      await this.removeDirectory(poolKey, p)
      return
    }`,
        `    void attrs`
      ),
    expect: 'P8-4'
  },
  {
    name: 'M16 remove() 跟随符号链接（lstat 变 stat → 递归删掉链接目标）',
    file: 'src/main/remote/remoteFs.ts',
    patch: (src) =>
      src.replace(
        `      typeof sftp.lstat === 'function'
        ? await callback<SftpAttrsLike>(sftp, 'lstat', p)
        : await callback<SftpAttrsLike>(sftp, 'stat', p)`,
        `      await callback<SftpAttrsLike>(sftp, 'stat', p)`
      ),
    expect: 'P8-11'
  },
  {
    name: 'M17 老结构缺 poolKey 时不现算（连接池键退化成空串）',
    file: 'src/shared/remoteProject.ts',
    patch: (src) =>
      src.replace(
        "  const poolKey = typeof b.poolKey === 'string' && b.poolKey.trim() ? b.poolKey.trim() : remotePoolKey(keyInput)",
        "  const poolKey = typeof b.poolKey === 'string' ? b.poolKey : ''"
      ),
    expect: 'P2-10'
  },
  {
    name: 'M18 锚点描述文件不校验 host（非法 host 也当成合法绑定）',
    file: 'src/shared/remoteAnchor.ts',
    patch: (src) => src.replace('  if (!HOST_RE.test(host)) return null', '  void HOST_RE'),
    expect: 'P9-1c'
  },
  {
    name: 'M19 结构闸恒 true（真本地项目会被误判成远程锚点）',
    file: 'src/shared/remoteAnchor.ts',
    patch: (src) =>
      src.replace(
        "  if (rest.length === 0) return true\n  return rest.length === 1 && rest[0] === '.mir'",
        '  void rest\n  return true'
      ),
    expect: 'P9-3c'
  },
  {
    name: 'M20 rules.md 不认新标签（远程主机 / 远程根目录）',
    file: 'src/shared/remoteAnchor.ts',
    patch: (src) => src.replace('(?:连接主机|远程主机)', '(?:连接主机)'),
    expect: 'P9-2b'
  },
  {
    name: 'M21 rules.md 只命中一行也算成功（半认）',
    file: 'src/shared/remoteAnchor.ts',
    patch: (src) =>
      src.replace(
        '  if (!hostMatch || !dirMatch) return null',
        "  if (!hostMatch && !dirMatch) return null\n  if (!dirMatch) return validateFields({ host: hostMatch![2], port: Number(hostMatch![3]), user: hostMatch![1], remotePath: '/' })"
      ),
    expect: 'P9-2c'
  },
  {
    name: 'M22 迁移不做同 poolKey 去重（同一条连接被登记成两个项目）',
    file: 'src/main/remote/anchorMigration.ts',
    patch: (src) =>
      src.replace('    if (existingKeys.has(binding.poolKey)) {', '    if (false && existingKeys.has(binding.poolKey)) {'),
    expect: 'P9-4c'
  },
  {
    name: 'M23 迁移不幂等（已有 remote 的项目也被重新处理）',
    file: 'src/main/remote/anchorMigration.ts',
    patch: (src) =>
      src.replace(
        "    if (project.remote && typeof project.remote === 'object') continue\n    // 虚拟项目",
        "    // 虚拟项目"
      ),
    expect: 'P9-4d2'
  },
  {
    name: 'M24 connect 去掉并发去重（并发双拨 + client 泄漏）',
    file: 'src/main/remote/sshPool.ts',
    patch: (src) => src.replace('    if (inflight && inflight.generation === generation) return inflight.promise', '    void inflight'),
    expect: 'P10-1'
  },
  {
    name: 'M25 ensureConnected 不查冷却预算（3 秒轮询退化成拨号风暴）',
    file: 'src/main/remote/sshPool.ts',
    patch: (src) => src.replace('    if (record && Date.now() - record.lastFailAt < cooldownMs) {', '    if (false) {'),
    expect: 'P10-3b'
  },
  {
    name: 'M26 ensureConnected 走 autoRotateHostKey（绕过主机指纹确认）',
    file: 'src/main/remote/sshPool.ts',
    patch: (src) => src.replace('    const result = await this.connect(binding, {})', '    const result = await this.connect(binding, { autoRotateHostKey: true })'),
    expect: 'P10-4b'
  },
  {
    name: 'M27 disconnect 不推进世代（断开后在途 connect 仍进池）',
    file: 'src/main/remote/sshPool.ts',
    patch: (src) => src.replace('    this.generation.set(key, this.generationOf(key) + 1)', '    void key'),
    expect: 'P10-5'
  },
  {
    name: 'M28 锚点兜底解析不回落到目录自描述（渲染层永远判不出远程身份）',
    file: 'src/main/remote/anchorMigration.ts',
    patch: (src) =>
      src.replace(
        '  return findAnchorBindingInProjects(projects, target, home) ?? resolveAnchorBinding(target, home) ?? null',
        '  return findAnchorBindingInProjects(projects, target, home) ?? null'
      ),
    expect: 'P9-8b'
  },
  {
    name: 'M29 connect 并发去重忽略 options（手动确认被吞 / 退避重连提前判死）',
    file: 'src/main/remote/sshPool.ts',
    patch: (src) =>
      src.replace(
        "    return poolKey + '\\u0000' + connectOptionsSignature(options)",
        '    void options\n    return poolKey'
      ),
    expect: 'P10-6b'
  },
  {
    name: 'M30 渲染层锚点解析去掉负缓存（3 秒轮询退化成 IPC 风暴）',
    file: 'src/renderer/src/stores/projects.ts',
    patch: (src) => src.replace('    if (anchorResolveAttempted.has(project.id)) return null\n', ''),
    expect: 'P9-8h'
  },
  {
    name: 'M31 落池前不清理被取代的连接（并发不同 options 时 client 泄漏）',
    file: 'src/main/remote/sshPool.ts',
    patch: (src) =>
      src.replace(
        "      if (landed) this.dropEntry(poolKey, { expected: true, reason: '被更新的连接取代' })",
        '      void landed'
      ),
    expect: 'P10-6g'
  },
  {
    name: 'M32 isConnectionError 漏掉 ssh2 英文消息（未连接被吞成「文件不存在」）',
    file: 'src/main/remote/projectIpc.ts',
    patch: (src) => src.replace('Not connected|Channel open failure|No response from server|', ''),
    expect: 'P9-9'
  },
  {
    name: 'M33 connect 不深度解包就把 store 里的响应式绑定传进 IPC（DataCloneError）',
    file: 'src/renderer/src/stores/remoteProject.ts',
    patch: (src) =>
      src.replace(
        'const binding = project.remote ? unwrapReactiveDeep(project.remote) : undefined',
        'const binding = project.remote'
      ),
    expect: 'P11-1'
  }
]

function prepare(root) {
  for (const rel of SRC_FILES) {
    const dst = path.join(root, rel)
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    fs.copyFileSync(path.join(repoRoot, rel), dst)
  }
  // node_modules 用软链指回真实仓库（esbuild 只在 <root>/node_modules/.bin 下找）
  const link = path.join(root, 'node_modules')
  if (!fs.existsSync(link)) fs.symlinkSync(path.join(repoRoot, 'node_modules'), link, 'dir')
  // package.json 也带一份（esbuild/脚本可能读）
  fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(root, 'package.json'))
}

function runGate(root) {
  const res = spawnSync(process.execPath, [path.join(root, 'scripts', 'remote-project-selftest.mjs')], {
    cwd: root,
    encoding: 'utf8',
    timeout: 180000
  })
  return { status: res.status, out: `${res.stdout || ''}${res.stderr || ''}` }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mir-remote-mutation-'))
let bad = 0
try {
  prepare(root)

  // 0) 对照组：未变异必须绿
  const control = runGate(root)
  if (control.status === 0) {
    console.log('control（未变异）: PASS (exit 0)')
  } else {
    console.error(`control（未变异）: 意外失败 (exit ${control.status})，变异测试无意义\n${control.out}`)
    process.exit(1)
  }

  for (const m of MUTATIONS) {
    prepare(root)
    const target = path.join(root, m.file)
    const original = fs.readFileSync(target, 'utf8')
    const mutated = m.patch(original)
    if (mutated === original) {
      console.error(`MUTATION-APPLY-FAIL ${m.name}: 变异未能应用到 ${m.file}（源码已变化？）`)
      bad++
      continue
    }
    fs.writeFileSync(target, mutated)
    const res = runGate(root)
    const detected = res.status !== 0 && res.out.includes(m.expect)
    if (detected) {
      console.log(`killed   ${m.name}  -> exit ${res.status}, 命中断言「${m.expect}」`)
    } else {
      console.error(`SURVIVED ${m.name}  -> exit ${res.status}，未命中断言「${m.expect}」`)
      console.error(res.out.split('\n').slice(-15).join('\n'))
      bad++
    }
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}

if (bad) {
  console.error(`\nremote-project-selftest-mutation: ${bad} 项失败（有变异存活 = 闸里有恒真断言）`)
  process.exit(1)
}
console.log(`\nremote-project-selftest-mutation: ok (${MUTATIONS.length}/${MUTATIONS.length} 个变异全部被闸杀死)`)

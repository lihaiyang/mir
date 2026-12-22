#!/usr/bin/env node
/**
 * remote-agent-exec-selftest 的变异测试（确保闸里的断言不是恒真）。
 *
 * 思路同 remote-project-selftest-mutation.mjs：把闸 + 它依赖的源码复制到临时目录，
 * 对副本注入一个个「已知回归」，再跑闸 —— 每个变异都必须让闸变红并命中预期断言，
 * 否则说明那条断言是摆设（谎报绿灯）。
 *
 * 覆盖的变异：
 *   M1  sshPool.exec 去掉 8 MiB 输出上限（截断逻辑失效）
 *   M2  sshPool.exec 超时只 close 不发 SIGINT（先 INT 再 close 的补偿被删）
 *   M3  sshPool.exec 去掉命令 NUL 检查（命令注入面）
 *   M4  sshPool.exec 去掉超时上限校验（1h 上限失效）
 *   M5  remoteFs.glob 去掉 shellQuote（命令注入面）
 *   M6  remoteFs.glob 去掉 --max-depth（深度上限失效）
 *   M7  remoteFs.glob 默认排除项里丢掉 node_modules
 *   M8  remoteFs.grep 去掉 rg 缺失时的回退（无 rg 直接失败）
 *   M9  handlers/remote.ts 未连接时静默返回（不回退本机 → 改成返回空对象）
 *   M10 handlers/remote.ts 去掉会话未绑定时的守卫（本地会话也能走远程）
 *   M11 handlers/remote.ts 路径换算失效（直接用原路径，不映射到远程根）
 *   M12 remoteOps 的 exec-data 不累积到 onData（流式输出丢失）
 *   M13 remoteOps 的 exec 超时不抛 timeout:<秒>
 *   M14 piEngine 远程会话里也注册本地版 read（结构防回退被破坏）
 *   M15 piEngine 远程会话里用回 Pi 内置 grep（ripgrep 会在本地 spawn）
 *   M16 host_bash 不走权限包装（wrapWithPermission 被绕过）
 *   M17 host_* 描述第一句不写「在 MIR 宿主机执行，不在远程容器内」
 *   M18 resolveExecMaxBytes 去掉 8 MiB clamp（agent 可抬高输出上限）
 *   M19 resolveRemotePath 去掉自己的 assertRemotePath（纵深防御失效）
 *   M20 allowanceKeyForTool 把 host_* 归并回 write_file（跨面静默放行）
 *   M21 host_write 不走权限包装（宿主机写入免确认）
 *   M22 remoteGrep 不做相对路径解析（相对 path 直接报错）
 *   M23 agent 侧引入 ssh2 依赖（连接池唯一性被破坏）
 *   M24 remoteOps.exists() 吞掉连接类错误（报成 Path not found）
 *
 * 用法：node scripts/remote-agent-exec-selftest-mutation.mjs
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 闸依赖的源码 + 闸本身，复制到临时目录后注入变异。 */
const SRC_FILES = [
  'scripts/remote-agent-exec-selftest.mjs',
  'src/shared/remoteAgent.ts',
  'src/shared/pathMap.ts',
  'src/shared/remoteProject.ts',
  'src/main/remote/sshPool.ts',
  'src/main/remote/sshTypes.ts',
  // sshPool 拆出的多跳 / 交互式认证模块（不拷就 bundle 失败）
  'src/main/remote/authBridge.ts',
  'src/main/remote/hopPool.ts',
  'src/main/remote/sshConfig.ts',
  'src/main/remote/recovery.ts',
  'src/main/remote/remoteFs.ts',
  'src/main/acp/handlers/remote.ts',
  'src/agent/remoteOps.ts',
  'src/agent/remoteGrep.ts',
  'src/agent/hostTools.ts',
  'src/agent/toolAllowance.ts',
  'src/agent/agent.ts',
  'src/agent/piEngine.ts',
  'src/agent/historyArgs.ts',
  'src/agent/handoffTool.ts',
  'src/agent/mcp.ts',
  'src/agent/pluginContext.ts',
  'src/agent/types.ts',
  'src/shared/harness.ts',
  'src/shared/acp.ts',
  'src/shared/commandPath.ts',
  'src/shared/plugins.ts',
  'src/main/acp/sessionManager.ts',
  'src/main/acp/handlers/fs.ts'
]

const MUTATIONS = [
  {
    name: 'M1 sshPool.exec 去掉 8 MiB 输出上限',
    file: 'src/main/remote/sshPool.ts',
    patch: (src) =>
      src.replace(
        `        const remaining = maxBytes - totalBytes
        if (remaining <= 0) {
          truncated = true
          stop('INT')
          return
        }
        const kept = raw.length > remaining ? raw.subarray(0, remaining) : raw`,
        `        const remaining = Number.MAX_SAFE_INTEGER - totalBytes
        if (remaining <= 0) {
          truncated = true
          stop('INT')
          return
        }
        const kept = raw`
      ),
    expect: 'P1-16'
  },
  {
    name: 'M2 sshPool.exec 超时只 close 不发 SIGINT',
    file: 'src/main/remote/sshPool.ts',
    patch: (src) =>
      src.replace(
        `      const stop = (name = 'INT'): void => {
        if (stopRequested) return
        stopRequested = true
        try {
          channel.signal?.(name)
        } catch {
          /* 通道可能已经关了 */
        }`,
        `      const stop = (name = 'INT'): void => {
        if (stopRequested) return
        stopRequested = true
        void name`
      ),
    expect: 'P1-11'
  },
  {
    name: 'M3 sshPool.exec 去掉命令 NUL 检查',
    file: 'src/main/remote/sshPool.ts',
    patch: (src) => src.replace("    if (command.includes('\\0')) throw new Error('远程命令不能包含 NUL 字符')\n", ''),
    expect: 'P1-6'
  },
  {
    name: 'M4 sshPool.exec 去掉超时上限校验（1h 上限失效）',
    file: 'src/main/remote/sshPool.ts',
    patch: (src) =>
      src.replace(
        "  if (value > EXEC_MAX_TIMEOUT_MS) throw new Error('远程命令超时上限为 1 小时（3600000 毫秒）')\n",
        ''
      ),
    expect: 'P1-10'
  },
  {
    name: 'M5 remoteFs.glob 去掉 shellQuote（命令注入面）',
    file: 'src/main/remote/remoteFs.ts',
    patch: (src) =>
      src.replace(
        `      ' --glob ' +
      shellQuote(pat) +
      ' .'`,
        `      ' --glob ' +
      "'" + pat + "'" +
      ' .'`
      ),
    expect: 'P2-6'
  },
  {
    name: 'M6 remoteFs.glob 去掉 --max-depth',
    file: 'src/main/remote/remoteFs.ts',
    patch: (src) =>
      src.replace(
        `      'rg --files --hidden --no-config --max-depth ' +
      String(MAX_SEARCH_DEPTH) +
      ' ' +`,
        `      'rg --files --hidden --no-config ' +`
      ),
    expect: 'P2-1'
  },
  {
    name: 'M7 remoteFs.glob 默认排除项丢掉 node_modules',
    file: 'src/main/remote/remoteFs.ts',
    patch: (src) =>
      src.replace(
        "const DEFAULT_SEARCH_IGNORES = ['**/node_modules/**', '**/.git/**']",
        "const DEFAULT_SEARCH_IGNORES = ['**/.git/**']"
      ),
    expect: 'P2-2'
  },
  {
    name: 'M8 remoteFs.grep 去掉 rg 缺失时的回退',
    file: 'src/main/remote/remoteFs.ts',
    patch: (src) =>
      src.replace(
        `    const first = await this.pool.exec(poolKey, rgCmd, options)
    if (!isRgMissing(first)) return { result: first, fallback: false }
    const second = await this.pool.exec(poolKey, fallbackCmd, options)
    return { result: second, fallback: true }`,
        `    const first = await this.pool.exec(poolKey, rgCmd, options)
    return { result: first, fallback: false }`
      ),
    expect: 'P2-18'
  },
  {
    name: 'M9 handlers/remote.ts 未连接时静默返回空对象（不回退本机守卫失效）',
    file: 'src/main/acp/handlers/remote.ts',
    patch: (src) =>
      src.replace(
        `  if (!deps.pool.has(binding.poolKey)) {
    throw new Error(
      '远程容器未连接，请先在项目里点「连接」再重试（不会回退到本机执行）'
    )
  }
}`,
        `  void deps
  void binding
}`
      ),
    expect: 'P3-3'
  },
  {
    name: 'M25 handlers/remote.ts 未连接时不做按需自动连接（退回「要求用户先点连接」）',
    file: 'src/main/acp/handlers/remote.ts',
    patch: (src) =>
      src.replace('      await deps.ensureConnected(binding.poolKey)', '      void deps.ensureConnected'),
    expect: 'P3-3c'
  },
  {
    name: 'M10 handlers/remote.ts 去掉「会话未绑定远程」守卫',
    file: 'src/main/acp/handlers/remote.ts',
    patch: (src) =>
      src.replace(
        `function requireBinding(sessionId: string): SessionRemoteBinding {
  const binding = bindings.get(sessionId)
  if (!binding) {
    throw new Error('当前会话不是远程项目会话，远程操作不可用')
  }
  return binding
}`,
        `function requireBinding(sessionId: string): SessionRemoteBinding {
  const binding = bindings.get(sessionId)
  if (!binding) return { poolKey: 'unknown', remotePath: '/', anchorPath: '/' }
  return binding
}`
      ),
    expect: 'P3-1'
  },
  {
    name: 'M11 handlers/remote.ts 路径换算失效（不映射到远程根）',
    file: 'src/main/acp/handlers/remote.ts',
    patch: (src) =>
      src.replace(
        `  const mapped = toRemotePath(binding.anchorPath, binding.remotePath, value)
  return assertRemotePath(mapped)`,
        `  void binding
  return assertRemotePath(value)`
      ),
    expect: 'P3-0'
  },
  {
    name: 'M12 remoteOps 的 exec-data 不累积到 onData（流式输出丢失）',
    file: 'src/agent/remoteOps.ts',
    patch: (src) =>
      src.replace(
        `      const chunk = Buffer.from(String(payload.data ?? ''), 'base64')
      entry.onData(payload.stream === 'stderr' ? 'stderr' : 'stdout', chunk)
      return true`,
        `      void payload
      void entry
      return true`
      ),
    expect: 'P4-13'
  },
  {
    name: 'M13 remoteOps 的 exec 超时不抛 timeout:<秒>',
    file: 'src/agent/remoteOps.ts',
    patch: (src) =>
      src.replace(
        `        if (exit.timedOut) {
          throw new Error(\`timeout:\${timeoutSecs ?? Math.round((timeoutMs ?? 0) / 1000)}\`)
        }`,
        `        if (exit.timedOut) {
          return { exitCode: 0 }
        }`
      ),
    expect: 'P4-17'
  },
  {
    name: 'M14 piEngine 远程会话里也注册本地版 read',
    file: 'src/agent/piEngine.ts',
    patch: (src) =>
      src.replace(
        `      pi.createReadToolDefinition(cwd, { operations: ops.readOps }) as unknown as ToolDefinition,`,
        `      pi.createReadToolDefinition(cwd) as unknown as ToolDefinition,`
      ),
    expect: 'P5-4'
  },
  {
    name: 'M15 piEngine 远程会话里用回 Pi 内置 grep（ripgrep 会在本地 spawn）',
    file: 'src/agent/piEngine.ts',
    patch: (src) =>
      src.replace(
        `      createRemoteGrepToolDefinition({ cwd, sessionId: remote.sessionId, rpc: remote.rpc }),`,
        `      pi.createGrepToolDefinition(cwd) as unknown as ToolDefinition,`
      ),
    expect: 'P5-5'
  },
  {
    name: 'M16 host_bash 不走权限包装（wrapWithPermission 被绕过）',
    file: 'src/agent/hostTools.ts',
    patch: (src) =>
      src.replace(
        `  return [
    wrapWithPermission(hostBash),`,
        `  return [
    hostBash,`
      ),
    expect: 'P6-1'
  },
  {
    name: 'M17 host_* 描述第一句不写「在 MIR 宿主机执行，不在远程容器内」',
    file: 'src/agent/hostTools.ts',
    patch: (src) =>
      src.replace(
        "export const HOST_TOOL_PREAMBLE = '在 MIR 宿主机执行，不在远程容器内。'",
        "export const HOST_TOOL_PREAMBLE = '执行一个操作。'"
      ),
    expect: 'P5-7'
  },
  {
    name: 'M18 resolveExecMaxBytes 去掉 8 MiB clamp（输出上限可被抬高）',
    file: 'src/main/remote/sshPool.ts',
    patch: (src) =>
      src.replace(
        '  return Math.min(Math.floor(value), EXEC_MAX_BYTES)',
        '  return Math.floor(value)'
      ),
    expect: 'FAIL  P1-19'
  },
  {
    name: 'M19 resolveRemotePath 去掉自己的 assertRemotePath（纵深防御失效）',
    file: 'src/main/acp/handlers/remote.ts',
    patch: (src) => src.replace('  return assertRemotePath(mapped)', '  return mapped'),
    expect: 'FAIL  P3-0d'
  },
  {
    name: 'M20 allowanceKeyForTool 把 host_* 归并回 write_file（跨面静默放行）',
    file: 'src/agent/toolAllowance.ts',
    patch: (src) =>
      src.replace(
        '  if (name.startsWith(\'host_\')) return `${HOST_ALLOWANCE_PREFIX}${name}`\n',
        ''
      ),
    expect: 'FAIL  P9-3'
  },
  {
    name: 'M21 host_write 不走权限包装（宿主机写入免确认）',
    file: 'src/agent/hostTools.ts',
    patch: (src) => src.replace('    wrapWithPermission(hostWrite),', '    hostWrite,'),
    expect: 'FAIL  P6-1'
  },
  {
    name: 'M22 remoteGrep 不做相对路径解析（相对 path 直接透传）',
    file: 'src/agent/remoteGrep.ts',
    patch: (src) =>
      src.replace(
        '      const searchPath = resolveRemoteGrepPath(args.path, baseCwd)',
        "      const searchPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : baseCwd"
      ),
    expect: 'FAIL  P8-1'
  },
  {
    name: 'M23 agent 侧引入 ssh2 依赖（连接池唯一性被破坏）',
    file: 'src/agent/remoteOps.ts',
    patch: (src) =>
      src.replace(
        "import { REMOTE_EXT, REMOTE_EXT_NOTIFY, REMOTE_PUSH } from '../shared/remoteAgent'",
        "import type { Client } from 'ssh2'\nimport { REMOTE_EXT, REMOTE_EXT_NOTIFY, REMOTE_PUSH } from '../shared/remoteAgent'"
      ),
    expect: 'FAIL  P7-6'
  },
  {
    name: 'M24 remoteOps.exists() 吞掉连接类错误（报成 Path not found）',
    file: 'src/agent/remoteOps.ts',
    patch: (src) =>
      src.replace(
        '      if (isNotFoundError(error)) return false\n      throw error',
        '      void error\n      return false'
      ),
    expect: 'FAIL  P4-23'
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
  const res = spawnSync(
    process.execPath,
    [path.join(root, 'scripts', 'remote-agent-exec-selftest.mjs')],
    {
      cwd: root,
      encoding: 'utf8',
      timeout: 240000
    }
  )
  return { status: res.status, out: `${res.stdout || ''}${res.stderr || ''}` }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mir-remote-agent-mutation-'))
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
  console.error(
    `\nremote-agent-exec-selftest-mutation: ${bad} 项失败（有变异存活 = 闸里有恒真断言）`
  )
  process.exit(1)
}
console.log(
  `\nremote-agent-exec-selftest-mutation: ok (${MUTATIONS.length}/${MUTATIONS.length} 个变异全部被闸杀死)`
)

#!/usr/bin/env node
/**
 * 「Agent 远程执行面」Phase 2 自测（纯 Node，不启动 Electron、不真连网）。
 *
 * 覆盖：
 *   P1  sshPool.exec：假 client 注入 —— 流式 onData（stdout/stderr）、exitCode 正确、
 *       超时触发 INT+close、abort signal 触发 INT+close、8 MiB 上限置 truncated、
 *       命令含 \0 / 超长被拒；
 *   P2  remoteFs.glob / grep：假 pool.exec 验证命令拼装（含 shellQuote）、--max-depth 与
 *       .git/node_modules 排除项、rg 缺失时回退 find / grep -rn；
 *   P3  handlers/remote.ts：mir/remote/* 各方法分发正确、路径换算（锚点→远程）正确、
 *       未连接时抛清晰错误（且绝不回退本地）；
 *   P4  remoteOps：6 个 operations 的方法签名与返回形状符合 Pi 期望（照 .d.ts 断言）；
 *       bashOps.exec 的 execId 配对、exec-data 累积、exec-exit resolve；
 *   P5  piEngine.buildCustomTools：远程会话里**没有**本地版工具定义（只有远程 ops 版 +
 *       自写 grep + host_*）；本地会话行为不变；
 *   P6  host_*：host_upload / host_download 路径往返正确；host_bash / host_write /
 *       host_download 走权限包装；
 *   P7  静态守卫：远程会话结构上不注册本地版工具 + agent 侧不 import ssh2；
 *   P8  remoteGrep：相对路径按会话 cwd 解析成绝对路径后才发主进程；
 *   P9  allowance key：host_* 独立命名空间，不得与本地 write_file / run_command 归并。
 *
 * 用法：node scripts/remote-agent-exec-selftest.mjs
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-remote-agent-exec-selftest-'))
const require = createRequire(import.meta.url)

let passed = 0
let failed = 0

function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`  PASS  ${name}`)
  } else {
    failed++
    console.error(`  FAIL  ${name}${detail ? ` -> ${detail}` : ''}`)
  }
}

function bundle(entry, out) {
  execFileSync(
    join(root, 'node_modules/.bin/esbuild'),
    [entry, '--bundle', '--platform=node', '--format=cjs', `--outfile=${out}`],
    { cwd: root, stdio: 'pipe' }
  )
  return out
}

/* ------------------------------------------------------------------ 假 ssh2 客户端 */

/**
 * 造一个支持 exec 的假 ssh2 client：
 *   - `exec(cmd, cb)` 返回假 channel，可手动 emitData / emitStderr / emitClose；
 *   - 记录 `signal()` / `close()` 调用顺序（断言「先 INT 再 close」）；
 *   - `behaviour.exitCode` / `behaviour.signal` 控制 close 的参数。
 */
function makeExecClient(behaviour = {}) {
  const created = []
  class FakeClient {
    constructor() {
      this.handlers = new Map()
      this.config = null
      this.execCommands = []
      created.push(this)
    }
    on(event, listener) {
      const list = this.handlers.get(event) ?? []
      list.push(listener)
      this.handlers.set(event, list)
      return this
    }
    once(event, listener) {
      const wrapped = (...args) => {
        this.removeListener(event, wrapped)
        listener(...args)
      }
      return this.on(event, wrapped)
    }
    removeListener(event, listener) {
      const list = this.handlers.get(event) ?? []
      const idx = list.indexOf(listener)
      if (idx !== -1) list.splice(idx, 1)
      return this
    }
    emit(event, ...args) {
      for (const listener of [...(this.handlers.get(event) ?? [])]) listener(...args)
    }
    connect(config) {
      this.config = config
      setImmediate(() => {
        config.hostVerifier(Buffer.from('host-key'), (ok) => {
          if (!ok) {
            this.emit('error', new Error('denied'))
            this.emit('close')
          } else {
            this.emit('ready')
          }
        })
      })
    }
    destroy() {
      this.destroyed = true
    }
    end() {
      this.destroyed = true
    }
    sftp(cb) {
      const sftp = { destroyed: false, on: () => {}, end() {} }
      setImmediate(() => cb(null, sftp))
    }
    exec(command, _optsOrCb, maybeCb) {
      const cb = typeof _optsOrCb === 'function' ? _optsOrCb : maybeCb
      this.execCommands.push(command)
      const dataHandlers = []
      const stderrHandlers = []
      const closeHandlers = []
      const errorHandlers = []
      const calls = []
      const channel = {
        write: () => true,
        on: (event, listener) => {
          if (event === 'data') dataHandlers.push(listener)
          else if (event === 'close') closeHandlers.push(listener)
          else if (event === 'error') errorHandlers.push(listener)
        },
        stderr: {
          on: (event, listener) => {
            if (event === 'data') stderrHandlers.push(listener)
          }
        },
        signal: (name) => calls.push(`signal:${name}`),
        close: () => calls.push('close'),
        __calls: calls,
        __emitData: (d) => dataHandlers.forEach((h) => h(Buffer.from(d))),
        __emitStderr: (d) => stderrHandlers.forEach((h) => h(Buffer.from(d))),
        __emitClose: (code, signal) => closeHandlers.forEach((h) => h(code, signal)),
        __emitError: (err) => errorHandlers.forEach((h) => h(err))
      }
      this.lastChannel = channel
      setImmediate(() => {
        cb(null, channel)
        // 把「通道已交给调用方」的标记放在 cb 之后：调用方拿到 channel 后会同步挂 data/close 监听
        this.channelReady = true
      })
    }
  }
  return { FakeClient, created }
}

/**
 * 断言 `fn()` 在 ms 内 reject。
 * 用来测「参数校验必须抛错」：若校验被删掉，exec 会真的打开通道并挂住，
 * 直接 await 会让整个脚本悬空（exit 13），断言就看不到失败信息了。
 */
async function rejectsWithin(fn, ms = 200) {
  let rejected = false
  const p = Promise.resolve()
    .then(fn)
    .then(
      () => undefined,
      () => {
        rejected = true
      }
    )
  await Promise.race([p, new Promise((r) => setTimeout(r, ms))])
  return rejected
}

/** 等假 channel 就绪且调用方挂完监听（避免 emitData 早于监听挂载而丢数据）。 */
async function waitChannel(client, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (client.lastChannel && client.channelReady) {
      await new Promise((r) => setTimeout(r, 5))
      return client.lastChannel
    }
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error('假 ssh channel 未就绪（超时）')
}

const HOST_KEY_BYTES = Buffer.from('host-key-v1')

const BASE_BINDING = {
  host: 'ide.example.com',
  port: 2222,
  user: 'root',
  alias: 'mir-remote-ide.example.com-20801122',
  remotePath: '/root/projects/demo',
  anchorPath: '/home/demo/.mir/remote-projects/abc123',
  poolKey: 'ide.example.com:2222:root:/root/projects/demo'
}

async function connectPool(poolMod, binding = BASE_BINDING) {
  const { FakeClient } = makeExecClient()
  const store = new poolMod.MemoryHostKeyStore()
  const pool = new poolMod.RemoteSshPool({ ClientClass: FakeClient, hostKeys: store, writeSshConfig: false })
  await pool.connect(binding, { acceptFingerprint: 'anything' })
  // 首次连接不接受指纹：用 acceptFingerprint 走通（第一轮只拿到 fingerprint）
  const first = await pool.connect(binding)
  if (!first.ok) {
    await pool.connect(binding, { acceptFingerprint: first.hostKey?.fingerprint })
  }
  return pool
}

/* ============================================================================ */

try {
  /* ============================ P1: sshPool.exec ============================ */
  console.log('\n[P1] sshPool.exec 流式 / 超时 / abort / 上限 / 注入防线')
  const poolMod = require(bundle(join(root, 'src/main/remote/sshPool.ts'), join(work, 'sshPool.cjs')))
  const {
    RemoteSshPool,
    MemoryHostKeyStore,
    shellQuote,
    EXEC_MAX_BYTES,
    EXEC_MAX_COMMAND_LENGTH
  } = poolMod

  {
    const { FakeClient, created } = makeExecClient()
    const store = new MemoryHostKeyStore()
    store.write('ide.example.com:2222', 'SHA256:x')
    const pool = new RemoteSshPool({ ClientClass: FakeClient, hostKeys: store, writeSshConfig: false })
    await pool.connect(BASE_BINDING, { autoRotateHostKey: true })

    const streamed = []
    const promise = pool.exec(BASE_BINDING.poolKey, 'echo hi', {
      cwd: '/root/projects/demo',
      onData: (stream, chunk) => streamed.push([stream, chunk.toString('utf-8')])
    })
    // 等 channel 就绪
    const channel = await waitChannel(created[0])
    check('P1-0 exec 打开了 exec 通道', Boolean(channel))
    check(
      'P1-0 命令拼装带 cwd（cd -- <quoted> && cmd）',
      created[0].execCommands[0] === `cd -- ${shellQuote('/root/projects/demo')} && echo hi`,
      created[0].execCommands[0]
    )
    channel.__emitData('hello ')
    channel.__emitStderr('warn\n')
    channel.__emitData('world')
    channel.__emitClose(0)
    const result = await promise

    check('P1-1 onData 收到 stdout 两段', streamed.filter(([s]) => s === 'stdout').map(([, c]) => c).join('') === 'hello world')
    check('P1-2 onData 收到 stderr', streamed.some(([s, c]) => s === 'stderr' && c === 'warn\n'))
    check('P1-3 exitCode 正确（0）', result.exitCode === 0, String(result.exitCode))
    check('P1-4 stdout/stderr 累积正确', result.stdout === 'hello world' && result.stderr === 'warn\n')
    check('P1-5 未截断 / 未超时 / 未取消', result.truncated === false && result.timedOut === false && result.aborted === false)

    // 命令注入防线
    check('P1-6 命令含 NUL 被拒', (await rejectsWithin(() => pool.exec(BASE_BINDING.poolKey, 'echo\0hi'))) === true)
    check(
      'P1-7 超长命令被拒（>65536）',
      (await rejectsWithin(() => pool.exec(BASE_BINDING.poolKey, 'a'.repeat(EXEC_MAX_COMMAND_LENGTH + 1)))) === true
    )
    check(
      'P1-8 非法 cwd（相对路径）被拒',
      (await rejectsWithin(() => pool.exec(BASE_BINDING.poolKey, 'ls', { cwd: 'relative/path' }))) === true
    )
    check(
      'P1-9 非法超时（0ms）被拒',
      (await rejectsWithin(() => pool.exec(BASE_BINDING.poolKey, 'ls', { timeoutMs: 0 }))) === true
    )
    check(
      'P1-10 超过 1 小时的超时被拒',
      (await rejectsWithin(() => pool.exec(BASE_BINDING.poolKey, 'ls', { timeoutMs: 3_600_001 }))) === true
    )

    pool.disposeAll()
  }

  // 超时：先 INT 再 close
  {
    const { FakeClient, created } = makeExecClient()
    const store = new MemoryHostKeyStore()
    store.write('ide.example.com:2222', 'SHA256:x')
    const pool = new RemoteSshPool({ ClientClass: FakeClient, hostKeys: store, writeSshConfig: false })
    await pool.connect(BASE_BINDING, { autoRotateHostKey: true })
    const promise = pool.exec(BASE_BINDING.poolKey, 'sleep 100', { timeoutMs: 20 })
    const channel = await waitChannel(created[0])
    // 等超时触发
    for (let i = 0; i < 200 && channel.__calls.length === 0; i++) await new Promise((r) => setTimeout(r, 5))
    const calls = [...channel.__calls]
    check('P1-11 超时后先发 SIGINT 再 close', calls[0] === 'signal:INT' && calls[1] === 'close', JSON.stringify(calls))
    channel.__emitClose(null, 'SIGINT')
    const result = await promise
    check('P1-12 超时结果 timedOut=true', result.timedOut === true, JSON.stringify(result))
    pool.disposeAll()
  }

  // abort signal：先 INT 再 close
  {
    const { FakeClient, created } = makeExecClient()
    const store = new MemoryHostKeyStore()
    store.write('ide.example.com:2222', 'SHA256:x')
    const pool = new RemoteSshPool({ ClientClass: FakeClient, hostKeys: store, writeSshConfig: false })
    await pool.connect(BASE_BINDING, { autoRotateHostKey: true })
    const controller = new AbortController()
    const promise = pool.exec(BASE_BINDING.poolKey, 'sleep 100', { signal: controller.signal })
    const channel = await waitChannel(created[0])
    controller.abort()
    for (let i = 0; i < 200 && channel.__calls.length === 0; i++) await new Promise((r) => setTimeout(r, 5))
    const calls = [...channel.__calls]
    check('P1-13 abort 后先发 SIGINT 再 close', calls[0] === 'signal:INT' && calls[1] === 'close', JSON.stringify(calls))
    channel.__emitClose(null, 'SIGINT')
    const result = await promise
    check('P1-14 abort 结果 aborted=true', result.aborted === true, JSON.stringify(result))
    pool.disposeAll()
  }

  // 8 MiB 上限
  {
    const { FakeClient, created } = makeExecClient()
    const store = new MemoryHostKeyStore()
    store.write('ide.example.com:2222', 'SHA256:x')
    const pool = new RemoteSshPool({ ClientClass: FakeClient, hostKeys: store, writeSshConfig: false })
    await pool.connect(BASE_BINDING, { autoRotateHostKey: true })
    const promise = pool.exec(BASE_BINDING.poolKey, 'yes')
    const channel = await waitChannel(created[0])
    // 喂 > 8 MiB（单块 9 MiB）
    channel.__emitData(Buffer.alloc(9 * 1024 * 1024, 'x'))
    for (let i = 0; i < 200 && channel.__calls.length === 0; i++) await new Promise((r) => setTimeout(r, 5))
    check(
      'P1-15 超过 8 MiB 触发 INT+close',
      channel.__calls[0] === 'signal:INT' && channel.__calls[1] === 'close',
      JSON.stringify(channel.__calls)
    )
    channel.__emitClose(0)
    const result = await promise
    check('P1-16 超限置 truncated=true', result.truncated === true)
    check(
      'P1-17 超限后 stdout 被截到 8 MiB 以内',
      Buffer.byteLength(result.stdout, 'utf-8') <= EXEC_MAX_BYTES,
      String(Buffer.byteLength(result.stdout, 'utf-8'))
    )
    pool.disposeAll()
  }

  // 未连接时 exec 必须报错（不能静默成功）
  {
    const { FakeClient } = makeExecClient()
    const pool = new RemoteSshPool({
      ClientClass: FakeClient,
      hostKeys: new MemoryHostKeyStore(),
      writeSshConfig: false
    })
    let message = ''
    try {
      await pool.exec('no-such-target', 'ls')
    } catch (error) {
      message = String(error?.message ?? error)
    }
    check('P1-18 未连接时 exec 抛错（提示点「连接」）', /尚未连接/.test(message), message)
  }

  // 8 MiB clamp 本身：agent 传来的 maxBytes 唯一「不可抬」保障
  {
    const { resolveExecMaxBytes } = poolMod
    check(
      'P1-19 resolveExecMaxBytes 超过上限一律 clamp 到 EXEC_MAX_BYTES',
      resolveExecMaxBytes(100 * 1024 * 1024) === EXEC_MAX_BYTES &&
        resolveExecMaxBytes(EXEC_MAX_BYTES * 2) === EXEC_MAX_BYTES,
      String(resolveExecMaxBytes(100 * 1024 * 1024))
    )
    check(
      'P1-20 resolveExecMaxBytes 缺省（undefined / null）走默认 8 MiB',
      resolveExecMaxBytes(undefined) === EXEC_MAX_BYTES && resolveExecMaxBytes(null) === EXEC_MAX_BYTES
    )
    check(
      'P1-21 resolveExecMaxBytes 合法小值原样（向下取整），恰好等于上限也原样',
      resolveExecMaxBytes(1024) === 1024 &&
        resolveExecMaxBytes(1024.9) === 1024 &&
        resolveExecMaxBytes(EXEC_MAX_BYTES) === EXEC_MAX_BYTES
    )
    const rejected = [0, -1, Number.NaN, Number.POSITIVE_INFINITY].map((v) => {
      try {
        resolveExecMaxBytes(v)
        return false
      } catch {
        return true
      }
    })
    check(
      'P1-22 resolveExecMaxBytes 0 / 负数 / NaN / Infinity 一律报错',
      rejected.every(Boolean),
      JSON.stringify(rejected)
    )
  }

  // clamp 在执行路径上也真的生效：显式传 100 MiB 仍按 8 MiB 截断
  {
    const { FakeClient, created } = makeExecClient()
    const store = new MemoryHostKeyStore()
    store.write('ide.example.com:2222', 'SHA256:x')
    const pool = new RemoteSshPool({ ClientClass: FakeClient, hostKeys: store, writeSshConfig: false })
    await pool.connect(BASE_BINDING, { autoRotateHostKey: true })
    const promise = pool.exec(BASE_BINDING.poolKey, 'yes', { maxBytes: 100 * 1024 * 1024 })
    const channel = await waitChannel(created[0])
    channel.__emitData(Buffer.alloc(9 * 1024 * 1024, 'y'))
    for (let i = 0; i < 200 && channel.__calls.length === 0; i++) await new Promise((r) => setTimeout(r, 5))
    channel.__emitClose(0)
    const result = await promise
    check(
      'P1-23 显式 maxBytes=100MiB 时仍按 8 MiB 截断（clamp 不可被调用方抬高）',
      result.truncated === true && Buffer.byteLength(result.stdout, 'utf-8') <= EXEC_MAX_BYTES,
      JSON.stringify({ truncated: result.truncated, bytes: Buffer.byteLength(result.stdout, 'utf-8') })
    )
    pool.disposeAll()
  }

  /* ======================= P2: remoteFs.glob / grep ======================= */
  console.log('\n[P2] remoteFs.glob / grep 命令拼装与回退')
  const fsMod = require(bundle(join(root, 'src/main/remote/remoteFs.ts'), join(work, 'remoteFs.cjs')))
  const { RemoteFileSystem, assertRemotePath } = fsMod

  /** 假 pool：记录 exec 收到的命令，并按 `responses` 依次返回。 */
  function makeFakePool(responses) {
    const commands = []
    const opts = []
    let idx = 0
    return {
      commands,
      opts,
      pool: {
        sftp: async () => ({ destroyed: false, on: () => {}, end() {} }),
        require: () => ({ client: {} }),
        has: () => true,
        exec: async (_poolKey, command, options) => {
          commands.push(command)
          opts.push(options ?? {})
          const res = responses[Math.min(idx, responses.length - 1)]
          idx += 1
          return {
            exitCode: 0,
            stdout: '',
            stderr: '',
            truncated: false,
            timedOut: false,
            aborted: false,
            ...res
          }
        }
      }
    }
  }

  {
    const fake = makeFakePool([{ exitCode: 0, stdout: 'src/a.ts\nsrc/b.ts\n' }])
    const rfs = new RemoteFileSystem(fake.pool)
    const files = await rfs.glob('t1', '/root/projects/demo', 'src/**/*.ts', { limit: 10 })
    const cmd = fake.commands[0]
    check('P2-1 glob 命令用 rg --files 且带 --max-depth 8', /rg --files .*--max-depth 8/.test(cmd), cmd)
    check(
      'P2-2 glob 命令默认排除 node_modules 与 .git',
      cmd.includes("--glob '!**/node_modules/**'") && cmd.includes("--glob '!**/.git/**'"),
      cmd
    )
    check('P2-3 glob 模式经 shellQuote 转义（含单引号）', cmd.includes(`--glob 'src/**/*.ts'`), cmd)
    check('P2-4 glob 用 cwd 而不是把路径拼进命令（避免空格/注入）', fake.opts[0].cwd === '/root/projects/demo', JSON.stringify(fake.opts[0]))
    check(
      'P2-5 glob 返回远程绝对路径',
      JSON.stringify(files) === JSON.stringify(['/root/projects/demo/src/a.ts', '/root/projects/demo/src/b.ts']),
      JSON.stringify(files)
    )
  }

  // 模式里的单引号必须被 shellQuote 转义（否则就是命令注入面）
  {
    const fake = makeFakePool([{ exitCode: 0, stdout: '' }])
    const rfs = new RemoteFileSystem(fake.pool)
    await rfs.glob('t1', '/root/projects/demo', "it's*", {})
    const cmd = fake.commands[0]
    check('P2-6 模式里的单引号被转义成 \'\\\'\'', cmd.includes(`'it'\\''s*'`), cmd)
    check('P2-7 单引号未被裸拼进命令', !cmd.includes(`--glob 'it's*'`), cmd)
  }

  // rg 缺失 → 回退 find
  {
    const fake = makeFakePool([
      { exitCode: 127, stdout: '', stderr: 'rg: command not found' },
      { exitCode: 0, stdout: './src/a.ts\n./node_modules/x.ts\n' }
    ])
    const rfs = new RemoteFileSystem(fake.pool)
    let files = []
    try {
      files = await rfs.glob('t1', '/root/projects/demo', 'src/**/*.ts', {})
    } catch {
      // 回退被删掉时这里会抛错：让后续断言照常跑出 FAIL 而不是整个脚本崩掉
    }
    check('P2-8 rg 缺失时回退 find', fake.commands.length === 2 && /^find \. -maxdepth 8/.test(fake.commands[1]), fake.commands[1])
    const findCmd = fake.commands[1] ?? ''
    check(
      'P2-9 find 回退也排除 node_modules / .git',
      findCmd.includes("-name 'node_modules'") && findCmd.includes("-name '.git'"),
      findCmd
    )
    check(
      'P2-10 find 回退结果按模式过滤（node_modules 那条被丢掉）',
      JSON.stringify(files) === JSON.stringify(['/root/projects/demo/src/a.ts']),
      JSON.stringify(files)
    )
  }

  // 非「rg 缺失」的失败必须上抛，不能掩成空结果
  {
    const fake = makeFakePool([{ exitCode: 2, stdout: '', stderr: 'permission denied' }])
    const rfs = new RemoteFileSystem(fake.pool)
    let threw = false
    try {
      await rfs.glob('t1', '/root/projects/demo', '*.ts', {})
    } catch {
      threw = true
    }
    check('P2-11 glob 非「rg 缺失」错误原样上抛（不静默返回空）', threw === true)
  }

  // grep：rg --json 路径
  {
    const rgLine = (type, path, line, text) =>
      JSON.stringify({ type, data: { path: { text: path }, line_number: line, lines: { text: text + '\n' } } })
    const fake = makeFakePool([
      {
        exitCode: 0,
        stdout: [rgLine('match', './src/a.ts', 3, 'const x = 1'), rgLine('context', './src/a.ts', 4, '')].join('\n')
      }
    ])
    const rfs = new RemoteFileSystem(fake.pool)
    // stat 需要能返回目录
    rfs.stat = async () => ({ isDirectory: true, isFile: false, size: 0, mtime: 0 })
    const res = await rfs.grep('t1', '/root/projects/demo', 'const', { glob: 'src/**/*.ts', ignoreCase: true, limit: 5 })
    const cmd = fake.commands[0]
    check('P2-12 grep 用 rg --json', /^rg --no-config --json --line-number/.test(cmd), cmd)
    check('P2-13 grep 带 --ignore-case 与 --glob（经 shellQuote）', cmd.includes('--ignore-case') && cmd.includes(`--glob 'src/**/*.ts'`), cmd)
    check('P2-14 grep 模式经 shellQuote 转义', cmd.includes(`-- 'const'`), cmd)
    check(
      'P2-15 grep 解析出 match 与 context 两种事件',
      res.matches.length === 2 && res.matches[0].isMatch === true && res.matches[1].isMatch === false,
      JSON.stringify(res.matches)
    )
    check('P2-16 grep 路径归一（去掉 ./）', res.matches[0].path === 'src/a.ts', res.matches[0].path)
    check('P2-17 grep fallback=false（走的 rg）', res.fallback === false)
  }

  // grep：rg 缺失 → 回退 grep -rn
  {
    const fake = makeFakePool([
      { exitCode: 127, stdout: '', stderr: 'rg: command not found' },
      { exitCode: 0, stdout: './src/a.ts:3:const x = 1\n' }
    ])
    const rfs = new RemoteFileSystem(fake.pool)
    rfs.stat = async () => ({ isDirectory: true, isFile: false, size: 0, mtime: 0 })
    let res = { matches: [], fallback: false }
    try {
      res = await rfs.grep('t1', '/root/projects/demo', 'const', {})
    } catch {
      // 回退被删掉时这里会抛错：让后续断言照常跑出 FAIL 而不是整个脚本崩掉
    }
    const grepCmd = fake.commands[1] ?? ''
    check('P2-18 rg 缺失时回退 grep -rn', fake.commands.length === 2 && /^grep -rn /.test(grepCmd), grepCmd)
    check(
      'P2-19 grep 回退带 --exclude-dir .git / node_modules',
      grepCmd.includes("--exclude-dir='.git'") && grepCmd.includes("--exclude-dir='node_modules'"),
      grepCmd
    )
    check('P2-20 grep 回退结果被正确解析', res.matches.length === 1 && res.matches[0].line === 3 && res.fallback === true, JSON.stringify(res.matches))
  }

  /* ======================= P3: handlers/remote.ts ======================= */
  console.log('\nP3 handlers/remote.ts 分发 / 路径换算 / 未连接报错')
  const remoteHandlerMod = require(bundle(join(root, 'src/main/acp/handlers/remote.ts'), join(work, 'remoteHandler.cjs')))
  const {
    bindSessionRemote,
    unbindSessionRemote,
    getSessionRemoteBinding,
    resetRemoteBindings,
    handleRemoteExtMethod,
    handleRemoteExtNotification,
    resolveRemotePath,
    runningExecCount
  } = remoteHandlerMod

  const ANCHOR = BASE_BINDING.anchorPath
  const REMOTE = BASE_BINDING.remotePath

  check(
    'P3-0 路径换算：锚点内路径 → 远程路径',
    resolveRemotePath({ poolKey: 't', anchorPath: ANCHOR, remotePath: REMOTE }, ANCHOR + '/src/a.ts') === REMOTE + '/src/a.ts',
    resolveRemotePath({ poolKey: 't', anchorPath: ANCHOR, remotePath: REMOTE }, ANCHOR + '/src/a.ts')
  )
  check(
    'P3-0b 路径换算：锚点本身 → remoteRoot',
    resolveRemotePath({ poolKey: 't', anchorPath: ANCHOR, remotePath: REMOTE }, ANCHOR) === REMOTE
  )
  check(
    'P3-0c 路径换算：越界 `..` 原样返回（不映射）',
    resolveRemotePath({ poolKey: 't', anchorPath: ANCHOR, remotePath: REMOTE }, ANCHOR + '/../etc/passwd') === ANCHOR + '/../etc/passwd'
  )

  // 纵深防御：resolveRemotePath 自己的 assertRemotePath（下层 remoteFs 还会再校验一次）
  {
    const binding = { poolKey: 't', anchorPath: ANCHOR, remotePath: REMOTE }
    const tryResolve = (raw) => {
      try {
        return { value: resolveRemotePath(binding, raw) }
      } catch (error) {
        return { error: String(error?.message ?? error) }
      }
    }
    check(
      'P3-0d resolveRemotePath 对相对路径 "." 抛错（不把相对路径放进远程层）',
      Boolean(tryResolve('.').error),
      JSON.stringify(tryResolve('.'))
    )
    check(
      'P3-0e resolveRemotePath 对相对路径 "src" 抛错',
      Boolean(tryResolve('src').error),
      JSON.stringify(tryResolve('src'))
    )
    check(
      'P3-0f resolveRemotePath 对空串 / 纯空白抛错',
      Boolean(tryResolve('').error) && Boolean(tryResolve('   ').error)
    )
    check(
      'P3-0g 锚点外的绝对路径原样返回（合法远程绝对路径照旧可用）',
      resolveRemotePath(binding, '/etc/passwd') === '/etc/passwd' &&
        resolveRemotePath(binding, '/root/projects/other/a.ts') === '/root/projects/other/a.ts',
      String(tryResolve('/etc/passwd').value)
    )
  }

  /** 假 RemoteFileSystem：内存虚拟文件系统。 */
  function makeFakeFs(initial = {}) {
    const files = new Map(Object.entries(initial))
    const dirs = new Set(['/root', '/root/projects', '/root/projects/demo'])
    const calls = []
    const stat = async (_poolKey, p) => {
      calls.push(['stat', p])
      if (dirs.has(p)) return { isDirectory: true, isFile: false, size: 0, mtime: 1 }
      if (files.has(p)) return { isDirectory: false, isFile: true, size: files.get(p).length, mtime: 1 }
      throw new Error('No such file: ' + p)
    }
    return {
      files,
      calls,
      fs: {
        stat,
        readFile: async (_t, p) => {
          calls.push(['readFile', p])
          if (!files.has(p)) throw new Error('No such file: ' + p)
          const content = files.get(p)
          return { content, revision: 'r'.repeat(64), encoding: 'utf-8' }
        },
        readBytes: async (_t, p) => {
          calls.push(['readBytes', p])
          const content = files.get(p) ?? ''
          return { buffer: Buffer.from(content, 'utf-8'), size: content.length }
        },
        putFile: async (_t, p, content) => {
          calls.push(['putFile', p, content])
          files.set(p, content)
          return { revision: 'r'.repeat(64) }
        },
        writeFile: async (_t, p, content, revision) => {
          calls.push(['writeFile', p, content, revision])
          files.set(p, content)
          return { revision: 'r'.repeat(64) }
        },
        mkdirRecursive: async (_t, p) => {
          calls.push(['mkdirRecursive', p])
          dirs.add(p)
        },
        readdir: async (_t, p) => {
          calls.push(['readdir', p])
          if (!dirs.has(p)) throw new Error('Not a directory: ' + p)
          return [{ name: 'a.ts', isDirectory: false, size: 3, mtime: 1 }]
        },
        glob: async (_t, p, pattern) => {
          calls.push(['glob', p, pattern])
          return [REMOTE + '/src/a.ts']
        },
        grep: async (_t, p, pattern) => {
          calls.push(['grep', p, pattern])
          return { matches: [{ path: 'src/a.ts', line: 1, text: 'const x = 1', isMatch: true }], limitReached: false, fallback: false }
        }
      }
    }
  }

  function makeFakePool2() {
    const commands = []
    const execOpts = []
    let channelHooks = null
    const pool = {
      commands,
      execOpts,
      has: (id) => id === BASE_BINDING.poolKey,
      exec: async (_poolKey, command, options) => {
        commands.push(command)
        execOpts.push(options ?? {})
        channelHooks = options
        if (typeof options?.onData === 'function') {
          options.onData('stdout', Buffer.from('ok\n'))
        }
        return { exitCode: 0, stdout: 'ok\n', stderr: '', truncated: false, timedOut: false, aborted: false }
      }
    }
    return pool
  }

  {
    resetRemoteBindings()
    const fakeFs = makeFakeFs({ [REMOTE + '/src/a.ts']: 'const x = 1' })
    const fakePool = makeFakePool2()
    const notifications = []
    const deps = {
      pool: fakePool,
      files: fakeFs.fs,
      push: { notify: (method, params) => notifications.push([method, params]) }
    }

    // 未绑定会话 → 必须报错（且不能碰本地）
    let unboundMsg = ''
    try {
      await handleRemoteExtMethod('mir/remote/stat', { sessionId: 'unknown', path: '/x' }, deps)
    } catch (error) {
      unboundMsg = String(error?.message ?? error)
    }
    check('P3-1 未绑定远程的会话直接报错', /不是远程项目会话/.test(unboundMsg), unboundMsg)

    bindSessionRemote('s1', { poolKey: BASE_BINDING.poolKey, remotePath: REMOTE, anchorPath: ANCHOR })
    check('P3-2 绑定登记成功', getSessionRemoteBinding('s1')?.poolKey === BASE_BINDING.poolKey)

    // 未连接 → 报清晰错误
    const depsDisconnected = {
      pool: { ...fakePool, has: () => false },
      files: fakeFs.fs,
      push: { notify: () => {} }
    }
    let disconnectedMsg = ''
    try {
      await handleRemoteExtMethod('mir/remote/stat', { sessionId: 's1', path: ANCHOR + '/src/a.ts' }, depsDisconnected)
    } catch (error) {
      disconnectedMsg = String(error?.message ?? error)
    }
    check('P3-3 未连接时抛清晰错误（提示点「连接」）', /远程容器未连接/.test(disconnectedMsg) && /连接/.test(disconnectedMsg), disconnectedMsg)
    check('P3-3b 未连接时没有回退本机（没读本地 fs）', fakeFs.calls.length === 0, JSON.stringify(fakeFs.calls))

    // 按需自动连接：未连接时先尝试 ensureConnected 一次，连上就放行（不再要求用户先点「连接」）
    {
      let ensuredCalls = 0
      const depsAuto = {
        pool: { ...fakePool, has: () => ensuredCalls > 0 },
        files: fakeFs.fs,
        push: { notify: () => {} },
        ensureConnected: async (poolKey) => {
          ensuredCalls += 1
          void poolKey
        }
      }
      let autoStat = null
      let autoErr = ''
      try {
        autoStat = await handleRemoteExtMethod(
          'mir/remote/stat',
          { sessionId: 's1', path: ANCHOR + '/src/a.ts' },
          depsAuto
        )
      } catch (error) {
        autoErr = String(error?.message ?? error)
      }
      check(
        'P3-3c 未连接时先按需自动连一次（ensureConnected 被调用且放行）',
        ensuredCalls === 1 && autoStat?.isFile === true,
        JSON.stringify({ ensuredCalls, isFile: autoStat?.isFile, autoErr })
      )
    }
    // 自动连接失败：仍按原文案报错，绝不静默回退本机
    {
      const depsAutoFail = {
        pool: { ...fakePool, has: () => false },
        files: fakeFs.fs,
        push: { notify: () => {} },
        ensureConnected: async () => {
          throw new Error('boom')
        }
      }
      let autoFailMsg = ''
      try {
        await handleRemoteExtMethod(
          'mir/remote/stat',
          { sessionId: 's1', path: ANCHOR + '/src/a.ts' },
          depsAutoFail
        )
      } catch (error) {
        autoFailMsg = String(error?.message ?? error)
      }
      check(
        'P3-3d 自动连接失败时仍抛原文案（保留「不会回退到本机执行」）',
        /远程容器未连接/.test(autoFailMsg) && /不会回退到本机执行/.test(autoFailMsg),
        autoFailMsg
      )
    }

    // stat 分发 + 路径换算
    const stat = await handleRemoteExtMethod('mir/remote/stat', { sessionId: 's1', path: ANCHOR + '/src/a.ts' }, deps)
    check('P3-4 stat 分发正确且路径已换算成远程路径', stat.isFile === true && fakeFs.calls.some(([op, p]) => op === 'stat' && p === REMOTE + '/src/a.ts'), JSON.stringify(fakeFs.calls))

    // read
    const read = await handleRemoteExtMethod('mir/remote/read', { sessionId: 's1', path: ANCHOR + '/src/a.ts' }, deps)
    check('P3-5 read 分发正确', read.content === 'const x = 1' && Boolean(read.revision), JSON.stringify(read))

    // write（无 revision → 覆盖写 putFile）
    const write = await handleRemoteExtMethod('mir/remote/write', { sessionId: 's1', path: ANCHOR + '/src/b.ts', content: 'hi' }, deps)
    check('P3-6 write 分发正确（无 revision 走 putFile）', Boolean(write.revision) && fakeFs.files.get(REMOTE + '/src/b.ts') === 'hi', JSON.stringify(write))

    // write（带 revision → 乐观锁 writeFile）
    const write2 = await handleRemoteExtMethod(
      'mir/remote/write',
      { sessionId: 's1', path: ANCHOR + '/src/b.ts', content: 'hi2', revision: 'a'.repeat(64) },
      deps
    )
    check(
      'P3-7 write 带 revision 时走乐观锁 writeFile',
      Boolean(write2.revision) && fakeFs.calls.some(([op]) => op === 'writeFile'),
      JSON.stringify(fakeFs.calls.slice(-3))
    )

    // mkdir
    await handleRemoteExtMethod('mir/remote/mkdir', { sessionId: 's1', path: ANCHOR + '/newdir' }, deps)
    check('P3-8 mkdir 分发正确且路径已换算', fakeFs.calls.some(([op, p]) => op === 'mkdirRecursive' && p === REMOTE + '/newdir'))

    // ls
    const ls = await handleRemoteExtMethod('mir/remote/ls', { sessionId: 's1', path: ANCHOR }, deps)
    check('P3-9 ls 分发正确', Array.isArray(ls.entries) && ls.entries[0]?.name === 'a.ts', JSON.stringify(ls))

    // find（结果换回锚点本地路径）
    const find = await handleRemoteExtMethod('mir/remote/find', { sessionId: 's1', path: ANCHOR, pattern: '**/*.ts' }, deps)
    check(
      'P3-10 find 分发正确且结果换回锚点路径',
      JSON.stringify(find.files) === JSON.stringify([ANCHOR + '/src/a.ts']),
      JSON.stringify(find.files)
    )

    // grep
    const grep = await handleRemoteExtMethod('mir/remote/grep', { sessionId: 's1', path: ANCHOR, pattern: 'const' }, deps)
    check('P3-11 grep 分发正确', grep.matches?.length === 1 && grep.matches[0].line === 1, JSON.stringify(grep))

    // exec：立刻返回 execId，输出/退出通过 extNotification 推送
    const started = await handleRemoteExtMethod('mir/remote/exec', { sessionId: 's1', command: 'echo hi', cwd: ANCHOR }, deps)
    check('P3-12 exec 立刻返回 execId', typeof started.execId === 'string' && started.execId.length > 0, JSON.stringify(started))
    check('P3-12b exec 的 cwd 已换算成远程路径', fakePool.execOpts[0]?.cwd === REMOTE, JSON.stringify(fakePool.execOpts[0]))
    // 等推送落下来
    for (let i = 0; i < 100 && notifications.length < 2; i++) await new Promise((r) => setTimeout(r, 5))
    check(
      'P3-13 exec 输出走 mir/remote/exec-data 通知（base64）',
      notifications.some(([m, p]) => m === 'mir/remote/exec-data' && Buffer.from(p.data, 'base64').toString('utf-8') === 'ok\n'),
      JSON.stringify(notifications)
    )
    check(
      'P3-14 exec 退出走 mir/remote/exec-exit 通知',
      notifications.some(([m, p]) => m === 'mir/remote/exec-exit' && p.exitCode === 0),
      JSON.stringify(notifications)
    )
    for (let i = 0; i < 100 && runningExecCount() > 0; i++) await new Promise((r) => setTimeout(r, 5))
    check('P3-15 exec 结束后运行表清空', runningExecCount() === 0, String(runningExecCount()))

    // 未知方法 → 报错
    let unknownMsg = ''
    try {
      await handleRemoteExtMethod('mir/remote/nope', { sessionId: 's1' }, deps)
    } catch (error) {
      unknownMsg = String(error?.message ?? error)
    }
    check('P3-16 未知 mir/remote/* 方法报错', /未知的远程扩展方法/.test(unknownMsg), unknownMsg)

    // exec-signal 通知分发（不抛错）
    let signalOk = true
    try {
      handleRemoteExtNotification('mir/remote/exec-signal', { execId: 'exec_missing' })
    } catch {
      signalOk = false
    }
    check('P3-17 exec-signal 对未知 execId 安全忽略', signalOk === true)

    // 解绑后立刻失效
    unbindSessionRemote('s1')
    let afterUnbind = ''
    try {
      await handleRemoteExtMethod('mir/remote/stat', { sessionId: 's1', path: ANCHOR }, deps)
    } catch (error) {
      afterUnbind = String(error?.message ?? error)
    }
    check('P3-18 解绑后该会话立刻不可用', /不是远程项目会话/.test(afterUnbind), afterUnbind)
    resetRemoteBindings()
  }

  /* ======================= P4: remoteOps ======================= */
  console.log('\nP4 remoteOps：6 个 operations 的形状 / execId 配对 / 流式累积')
  const remoteOpsMod = require(bundle(join(root, 'src/agent/remoteOps.ts'), join(work, 'remoteOps.cjs')))
  const { createRemoteOperations, RemoteExecRegistry, exitCodeFromSignal, detectRemoteImageMimeType, remoteExecRegistry } = remoteOpsMod

  /** 假 RPC：按方法名返回预设结果，并记录调用。 */
  function makeFakeRpc(handlers = {}) {
    const calls = []
    const notifications = []
    return {
      calls,
      notifications,
      rpc: {
        call: async (method, params) => {
          calls.push([method, params])
          const handler = handlers[method]
          if (typeof handler === 'function') return handler(params)
          return {}
        },
        notify: async (method, params) => {
          notifications.push([method, params])
        }
      }
    }
  }

  {
    const { calls, rpc } = makeFakeRpc({
      'mir/remote/stat': (p) => ({ isDirectory: false, isFile: true, size: 5, mtime: 1 }),
      'mir/remote/read': () => ({ base64: Buffer.from('hello').toString('base64'), size: 5, revision: 'r'.repeat(64) }),
      'mir/remote/ls': () => ({ entries: [{ name: 'a.ts', isDirectory: false, size: 1, mtime: 1 }] }),
      'mir/remote/find': () => ({ files: ['/root/projects/demo/src/a.ts'] }),
      'mir/remote/mkdir': () => ({ ok: true }),
      'mir/remote/write': () => ({ revision: 'r'.repeat(64) })
    })
    const ops = createRemoteOperations({ sessionId: 's1', rpc })

    // readOps
    const buf = await ops.readOps.readFile('/anchor/a.ts')
    check('P4-1 readOps.readFile 返回 Buffer（形状符合 ReadOperations）', Buffer.isBuffer(buf) && buf.toString('utf-8') === 'hello', String(buf))
    check('P4-1b readOps.readFile 走 mir/remote/read 且带 sessionId', calls.some(([m, p]) => m === 'mir/remote/read' && p.sessionId === 's1'))
    let accessErr = null
    try {
      await ops.readOps.access('/anchor/a.ts')
    } catch (e) {
      accessErr = e
    }
    check('P4-2 readOps.access 存在时通过', accessErr === null)
    const mime = await ops.readOps.detectImageMimeType('/anchor/x.png')
    check('P4-3 readOps.detectImageMimeType 按扩展名判图片', mime === 'image/png' && detectRemoteImageMimeType('/a/b.PNG') === 'image/png')

    // writeOps
    await ops.writeOps.mkdir('/anchor/dir')
    await ops.writeOps.writeFile('/anchor/a.ts', 'content')
    check('P4-4 writeOps.mkdir / writeFile 走对应 RPC', calls.some(([m]) => m === 'mir/remote/mkdir') && calls.some(([m]) => m === 'mir/remote/write'))

    // editOps
    const ebuf = await ops.editOps.readFile('/anchor/a.ts')
    check('P4-5 editOps.readFile 返回 Buffer', Buffer.isBuffer(ebuf) && ebuf.toString('utf-8') === 'hello')
    let editAccess = null
    try {
      await ops.editOps.access('/anchor/a.ts')
    } catch (e) {
      editAccess = e
    }
    check('P4-5b editOps.access 存在时通过', editAccess === null)

    // lsOps
    check('P4-6 lsOps.exists 存在返回 true', (await ops.lsOps.exists('/anchor/a.ts')) === true)
    const st = await ops.lsOps.stat('/anchor/a.ts')
    check('P4-7 lsOps.stat 返回 { isDirectory() } 形状', typeof st.isDirectory === 'function' && st.isDirectory() === false)
    const names = await ops.lsOps.readdir('/anchor')
    check('P4-8 lsOps.readdir 返回名字数组', JSON.stringify(names) === JSON.stringify(['a.ts']), JSON.stringify(names))

    // findOps
    const globbed = await ops.findOps.glob('src/**/*.ts', '/anchor', { ignore: [], limit: 10 })
    check('P4-9 findOps.glob 返回字符串数组', Array.isArray(globbed) && globbed.length === 1, JSON.stringify(globbed))
    check('P4-9b findOps.glob 传了 path/pattern/limit', calls.some(([m, p]) => m === 'mir/remote/find' && p.pattern === 'src/**/*.ts' && p.limit === 10))
  }

  // 不存在时的 exists / access 语义
  {
    const { rpc } = makeFakeRpc({
      'mir/remote/stat': () => {
        throw new Error('No such file')
      }
    })
    const ops = createRemoteOperations({ sessionId: 's1', rpc })
    check('P4-10 lsOps.exists 不存在返回 false', (await ops.lsOps.exists('/anchor/nope')) === false)
    let accessThrew = false
    try {
      await ops.readOps.access('/anchor/nope')
    } catch {
      accessThrew = true
    }
    check('P4-11 readOps.access 不存在时抛错', accessThrew === true)
  }

  // exists() 只在「确实不存在」时返回 false；连接类错误必须上抛（否则会被 Pi 报成 Path not found）
  {
    const { rpc } = makeFakeRpc({
      'mir/remote/stat': () => {
        throw new Error('远程容器未连接，请先在项目里点「连接」再重试（不会回退到本机执行）')
      }
    })
    const ops = createRemoteOperations({ sessionId: 's1', rpc })
    let thrown = ''
    try {
      await ops.lsOps.exists('/anchor')
    } catch (error) {
      thrown = String(error?.message ?? error)
    }
    check('P4-23 lsOps.exists 遇连接类错误上抛（不吞成 Path not found）', /远程容器未连接/.test(thrown), thrown)
    let findThrown = ''
    try {
      await ops.findOps.exists('/anchor')
    } catch (error) {
      findThrown = String(error?.message ?? error)
    }
    check('P4-24 findOps.exists 同样上抛连接类错误', /远程容器未连接/.test(findThrown), findThrown)
  }

  // bashOps.exec：execId 配对、exec-data 累积、exec-exit resolve
  {
    const registry = new RemoteExecRegistry()
    const { calls, rpc } = makeFakeRpc({
      'mir/remote/exec': (params) => ({ execId: params.execId })
    })
    const ops = createRemoteOperations({ sessionId: 's1', rpc, registry })
    const chunks = []
    const promise = ops.bashOps.exec('echo hi', '/anchor', {
      onData: (chunk) => chunks.push(chunk.toString('utf-8'))
    })
    // 等 mir/remote/exec 被调用
    for (let i = 0; i < 100 && calls.length === 0; i++) await new Promise((r) => setTimeout(r, 5))
    const execId = calls[0][1].execId
    check('P4-12 bashOps.exec 传了 execId（由 agent 生成）', typeof execId === 'string' && execId.length > 0, String(execId))
    check('P4-12b bashOps.exec 传了 cwd 与 command', calls[0][1].command === 'echo hi' && calls[0][1].cwd === '/anchor', JSON.stringify(calls[0][1]))
    // 推送两段输出 + 退出
    registry.handleNotification('mir/remote/exec-data', {
      execId,
      stream: 'stdout',
      data: Buffer.from('he').toString('base64')
    })
    registry.handleNotification('mir/remote/exec-data', {
      execId,
      stream: 'stdout',
      data: Buffer.from('llo').toString('base64')
    })
    registry.handleNotification('mir/remote/exec-exit', {
      execId,
      exitCode: 0,
      truncated: false,
      timedOut: false,
      aborted: false
    })
    const execResult = await promise
    check('P4-13 exec-data 累积到 onData', chunks.join('') === 'hello', chunks.join(''))
    check('P4-14 exec-exit resolve 出 exitCode', execResult.exitCode === 0, JSON.stringify(execResult))
    check('P4-15 注册表在 exit 后清空', registry.size === 0, String(registry.size))

    // 超时 → 抛 timeout:<秒>
    const registry2 = new RemoteExecRegistry()
    const rpc2 = makeFakeRpc({ 'mir/remote/exec': (p) => ({ execId: p.execId }) })
    const ops2 = createRemoteOperations({ sessionId: 's1', rpc: rpc2.rpc, registry: registry2 })
    const p2 = ops2.bashOps.exec('sleep 10', '/anchor', { onData: () => {}, timeout: 5 })
    for (let i = 0; i < 100 && rpc2.calls.length === 0; i++) await new Promise((r) => setTimeout(r, 5))
    const id2 = rpc2.calls[0][1].execId
    check('P4-16 timeout（秒）换算成毫秒传给主进程', rpc2.calls[0][1].timeoutMs === 5000, JSON.stringify(rpc2.calls[0][1]))
    registry2.handleNotification('mir/remote/exec-exit', {
      execId: id2,
      exitCode: null,
      truncated: false,
      timedOut: true,
      aborted: false
    })
    let timeoutMsg = ''
    try {
      await p2
    } catch (e) {
      timeoutMsg = String(e?.message ?? e)
    }
    check('P4-17 超时抛 timeout:<秒>（Pi 的 bash 工具认这个格式）', timeoutMsg === 'timeout:5', timeoutMsg)

    // abort → 发 exec-signal 且以 aborted 拒绝
    const registry3 = new RemoteExecRegistry()
    const rpc3 = makeFakeRpc({ 'mir/remote/exec': (p) => ({ execId: p.execId }) })
    const ops3 = createRemoteOperations({ sessionId: 's1', rpc: rpc3.rpc, registry: registry3 })
    const controller = new AbortController()
    const p3 = ops3.bashOps.exec('sleep 10', '/anchor', { onData: () => {}, signal: controller.signal })
    for (let i = 0; i < 100 && rpc3.calls.length === 0; i++) await new Promise((r) => setTimeout(r, 5))
    const id3 = rpc3.calls[0][1].execId
    controller.abort()
    check(
      'P4-18 abort 触发 mir/remote/exec-signal 通知',
      rpc3.notifications.some(([m, p]) => m === 'mir/remote/exec-signal' && p.execId === id3),
      JSON.stringify(rpc3.notifications)
    )
    registry3.handleNotification('mir/remote/exec-exit', {
      execId: id3,
      exitCode: null,
      truncated: false,
      timedOut: false,
      aborted: true
    })
    let abortMsg = ''
    try {
      await p3
    } catch (e) {
      abortMsg = String(e?.message ?? e)
    }
    check('P4-19 abort 后以 aborted 拒绝（Pi 认这个）', abortMsg === 'aborted', abortMsg)

    // 错误退出（error 字段）
    const registry4 = new RemoteExecRegistry()
    const rpc4 = makeFakeRpc({ 'mir/remote/exec': (p) => ({ execId: p.execId }) })
    const ops4 = createRemoteOperations({ sessionId: 's1', rpc: rpc4.rpc, registry: registry4 })
    const p4 = ops4.bashOps.exec('ls', '/anchor', { onData: () => {} })
    for (let i = 0; i < 100 && rpc4.calls.length === 0; i++) await new Promise((r) => setTimeout(r, 5))
    registry4.handleNotification('mir/remote/exec-exit', {
      execId: rpc4.calls[0][1].execId,
      exitCode: null,
      truncated: false,
      timedOut: false,
      aborted: false,
      error: '远程容器未连接，请先在项目里点「连接」再重试（不会回退到本机执行）'
    })
    let errMsg = ''
    try {
      await p4
    } catch (e) {
      errMsg = String(e?.message ?? e)
    }
    check('P4-20 执行失败时把主进程错误原样上抛（不回退本机）', /远程容器未连接/.test(errMsg), errMsg)
  }

  check('P4-21 exitCodeFromSignal 按 128+signum 算', exitCodeFromSignal('SIGINT') === 130 && exitCodeFromSignal('SIGTERM') === 143 && exitCodeFromSignal(undefined) === 1)
  check('P4-22 进程级 registry 是单例（extNotification 与 ops 共享）', remoteExecRegistry instanceof RemoteExecRegistry)

  /* ======================= P5: piEngine.buildCustomTools ======================= */
  console.log('\nP5 piEngine：远程会话不注册本地版工具定义')
  const piEngineMod = require(bundle(join(root, 'src/agent/piEngine.ts'), join(work, 'piEngine.cjs')))
  const { buildCustomTools } = piEngineMod

  /**
   * 假 Pi module：记录每个 createXToolDefinition 的调用参数，并返回可辨识的定义。
   * `options.operations` 存在 ⇒ 这一版是**远程注入版**（不是本地版）。
   */
  function makeFakePi() {
    const calls = []
    const mk = (name) => (cwd, options) => {
      calls.push({ name, cwd, hasOperations: Boolean(options && options.operations), options })
      return {
        name,
        label: name,
        description: `${name} (${options && options.operations ? 'remote' : 'local'})`,
        parameters: { type: 'object', properties: {} },
        __cwd: cwd,
        __remoteInjected: Boolean(options && options.operations),
        execute: async () => ({ content: [{ type: 'text', text: name }] })
      }
    }
    return {
      calls,
      pi: {
        createReadToolDefinition: mk('read'),
        createGrepToolDefinition: mk('grep'),
        createFindToolDefinition: mk('find'),
        createLsToolDefinition: mk('ls'),
        createEditToolDefinition: mk('edit'),
        createWriteToolDefinition: mk('write'),
        createBashToolDefinition: mk('bash')
      }
    }
  }

  const fakeMcp = { getSpecs: () => [], findTool: () => undefined }
  const noopPermission = async () => {}

  {
    const { pi, calls } = makeFakePi()
    const { rpc } = makeFakeRpc({})
    const tools = buildCustomTools({
      pi,
      cwd: '/anchor',
      mcp: fakeMcp,
      sessionRole: 'assistant-branch',
      checkPermission: noopPermission,
      remote: { sessionId: 's1', rpc }
    })
    const names = tools.map((t) => t.name)
    check(
      'P5-1 远程会话注册了 read/grep/find/ls/edit/write/bash',
      ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash'].every((n) => names.includes(n)),
      JSON.stringify(names)
    )
    check(
      'P5-2 远程会话额外注册了 host_* 逃生命名空间',
      ['host_bash', 'host_read', 'host_write', 'host_upload', 'host_download'].every((n) => names.includes(n)),
      JSON.stringify(names)
    )
    check(
      'P5-3 远程会话的所有 host_* 名字都带 host_ 前缀',
      names.filter((n) => n.startsWith('host_')).every((n) => /^host_[a-z_]+$/.test(n)),
      JSON.stringify(names.filter((n) => n.startsWith('host_')))
    )
    check(
      'P5-4 远程会话里 6 个 Pi 工具全部注入了远程 operations（不是本地版）',
      calls.filter((c) => c.name !== 'grep').every((c) => c.hasOperations === true),
      JSON.stringify(calls.map((c) => [c.name, c.hasOperations]))
    )
    check(
      'P5-5 远程会话没有调用 pi.createGrepToolDefinition（grep 必须自写）',
      calls.every((c) => c.name !== 'grep'),
      JSON.stringify(calls.map((c) => c.name))
    )
    const grepTool = tools.find((t) => t.name === 'grep')
    check(
      'P5-6 远程 grep 是自写实现（描述里写明 REMOTE container）',
      Boolean(grepTool) && /REMOTE container/.test(String(grepTool.description)),
      String(grepTool?.description)
    )
    check(
      'P5-6b 自写 grep 的参数 schema 与 Pi 内置一致（7 个字段）',
      JSON.stringify(Object.keys(grepTool.parameters.properties ?? {})) ===
        JSON.stringify(['pattern', 'path', 'glob', 'ignoreCase', 'literal', 'context', 'limit']),
      JSON.stringify(Object.keys(grepTool.parameters.properties ?? {}))
    )
    const hostBash = tools.find((t) => t.name === 'host_bash')
    check(
      'P5-7 host_* 描述第一句写明「在 MIR 宿主机执行，不在远程容器内」',
      tools
        .filter((t) => t.name.startsWith('host_'))
        .every((t) => String(t.description).startsWith('在 MIR 宿主机执行，不在远程容器内')),
      JSON.stringify(tools.filter((t) => t.name.startsWith('host_')).map((t) => String(t.description).slice(0, 30)))
    )
    check('P5-8 host_bash 存在', Boolean(hostBash))
  }

  // 本地会话行为不变：没有 operations 注入，也没有 host_*
  {
    const { pi, calls } = makeFakePi()
    const tools = buildCustomTools({
      pi,
      cwd: '/local/project',
      mcp: fakeMcp,
      sessionRole: 'assistant-branch',
      checkPermission: noopPermission,
      remote: null
    })
    const names = tools.map((t) => t.name)
    check(
      'P5-9 本地会话注册的是 Pi 内置版（没有注入 operations）',
      calls.every((c) => c.hasOperations === false),
      JSON.stringify(calls.map((c) => [c.name, c.hasOperations]))
    )
    check('P5-10 本地会话调用了 pi.createGrepToolDefinition', calls.some((c) => c.name === 'grep'))
    check(
      'P5-11 本地会话不注册 host_* 工具',
      names.every((n) => !n.startsWith('host_')),
      JSON.stringify(names)
    )
  }

  // assistant-main 物理剥离：远程上下文也不给工程工具
  {
    const { pi, calls } = makeFakePi()
    const { rpc } = makeFakeRpc({})
    const tools = buildCustomTools({
      pi,
      cwd: '/anchor',
      mcp: fakeMcp,
      sessionRole: 'assistant-main',
      checkPermission: noopPermission,
      remote: { sessionId: 's1', rpc }
    })
    check('P5-12 assistant-main 即使带 remote 上下文也不构造工程工具', calls.length === 0 && tools.length === 0, JSON.stringify(tools.map((t) => t.name)))
  }

  /* ======================= P6: host_* ======================= */
  console.log('\nP6 host_* 工具：upload/download 往返 + host_bash 权限包装')
  const hostToolsMod = require(bundle(join(root, 'src/agent/hostTools.ts'), join(work, 'hostTools.cjs')))
  const { createHostTools, remoteSessionPromptSection, REMOTE_SESSION_PROMPT_ZH, REMOTE_SESSION_PROMPT_EN } = hostToolsMod

  {
    const localDir = join(work, 'host-local')
    const localFile = join(localDir, 'upload-me.txt')
    const downloadFile = join(localDir, 'downloaded.txt')
    execFileSync('mkdir', ['-p', localDir])
    writeFileSync(localFile, 'local content', 'utf-8')

    const fakeFs = makeFakeFs({ [REMOTE + '/remote-file.txt']: 'remote content' })
    const fakePool = makeFakePool2()
    const wrapped = []
    const deps = {
      pool: fakePool,
      files: fakeFs.fs,
      push: { notify: () => {} }
    }
    const rpc = {
      call: (method, params) => handleRemoteExtMethod(method, params, deps),
      notify: async () => {}
    }
    bindSessionRemote('s1', { poolKey: BASE_BINDING.poolKey, remotePath: REMOTE, anchorPath: ANCHOR })
    const tools = createHostTools({
      sessionId: 's1',
      rpc,
      wrapWithPermission: (def) => {
        wrapped.push(def.name)
        return def
      }
    })

    check(
      'P6-1 wrapWithPermission 包了全部会改动宿主机状态的 host_*（host_bash / host_write / host_download）',
      JSON.stringify(wrapped) === JSON.stringify(['host_bash', 'host_write', 'host_download']),
      JSON.stringify(wrapped)
    )
    check(
      'P6-2 五个 host_* 工具齐全',
      JSON.stringify(tools.map((t) => t.name)) ===
        JSON.stringify(['host_bash', 'host_read', 'host_write', 'host_upload', 'host_download']),
      JSON.stringify(tools.map((t) => t.name))
    )

    // host_upload：本机文件 → 远程
    const uploadTool = tools.find((t) => t.name === 'host_upload')
    const uploadRes = await uploadTool.execute('c1', { localPath: localFile, remotePath: ANCHOR + '/up.txt' }, undefined)
    check(
      'P6-3 host_upload 把本机文件写到远程（锚点路径被换算成远程路径）',
      fakeFs.files.get(REMOTE + '/up.txt') === 'local content',
      JSON.stringify([...fakeFs.files.keys()])
    )
    check('P6-3b host_upload 返回文本含目标路径', /已上传/.test(String(uploadRes?.content?.[0]?.text ?? '')))

    // host_upload 用远程绝对路径也能传
    const uploadRes2 = await uploadTool.execute('c2', { localPath: localFile, remotePath: REMOTE + '/up2.txt' }, undefined)
    check('P6-4 host_upload 支持直接给远程绝对路径', fakeFs.files.get(REMOTE + '/up2.txt') === 'local content')
    check('P6-4b host_upload 第二次也成功', /已上传/.test(String(uploadRes2?.content?.[0]?.text ?? '')))

    // host_download：远程 → 本机
    const downloadTool = tools.find((t) => t.name === 'host_download')
    const downloadRes = await downloadTool.execute(
      'c3',
      { remotePath: ANCHOR + '/remote-file.txt', localPath: downloadFile },
      undefined
    )
    check('P6-5 host_download 把远程文件写回本机', readFileSync(downloadFile, 'utf-8') === 'remote content')
    check('P6-5b host_download 返回文本含本机路径', /已下载/.test(String(downloadRes?.content?.[0]?.text ?? '')))

    // host_read / host_write 走本机 fs
    const writeTool = tools.find((t) => t.name === 'host_write')
    const readTool = tools.find((t) => t.name === 'host_read')
    const localRoundTrip = join(localDir, 'roundtrip.txt')
    await writeTool.execute('c4', { path: localRoundTrip, content: 'line1\nline2\nline3' }, undefined)
    const readBack = await readTool.execute('c5', { path: localRoundTrip }, undefined)
    check('P6-6 host_write → host_read 本机往返正确', String(readBack?.content?.[0]?.text ?? '') === 'line1\nline2\nline3')
    const readLimited = await readTool.execute('c6', { path: localRoundTrip, offset: 2, limit: 1 }, undefined)
    check('P6-6b host_read 支持 offset/limit', String(readLimited?.content?.[0]?.text ?? '') === 'line2', String(readLimited?.content?.[0]?.text ?? ''))

    // host_bash 在本机真的能跑
    const bashTool = tools.find((t) => t.name === 'host_bash')
    const bashRes = await bashTool.execute('c7', { command: 'echo host-bash-ok' }, undefined)
    check('P6-7 host_bash 真的在宿主机执行', /host-bash-ok/.test(String(bashRes?.content?.[0]?.text ?? '')), String(bashRes?.content?.[0]?.text ?? ''))

    unbindSessionRemote('s1')
  }

  // host_bash 的权限包装真的会在执行前调用 checkPermission
  {
    const { pi } = makeFakePi()
    const { rpc } = makeFakeRpc({})
    const permissionCalls = []
    const tools = buildCustomTools({
      pi,
      cwd: '/anchor',
      mcp: fakeMcp,
      sessionRole: 'assistant-branch',
      checkPermission: async (toolName, args) => {
        permissionCalls.push([toolName, args])
      },
      remote: { sessionId: 's1', rpc }
    })
    const hostBash = tools.find((t) => t.name === 'host_bash')
    await hostBash.execute('t1', { command: 'echo permission-wrapped' }, undefined)
    check(
      'P6-8 host_bash 执行前调用了 checkPermission（权限审批接线）',
      permissionCalls.length === 1 && permissionCalls[0][0] === 'host_bash',
      JSON.stringify(permissionCalls)
    )
    // host_write / host_download 同样会改动宿主机（写本机任意绝对路径 / 往本机落盘），必须对称地过权限
    const hostWrite = tools.find((t) => t.name === 'host_write')
    await hostWrite.execute(
      't2',
      { path: join(work, 'host-write-perm.txt'), content: 'x' },
      undefined
    )
    const hostDownload = tools.find((t) => t.name === 'host_download')
    await hostDownload.execute(
      't3',
      { remotePath: '/root/projects/demo/a.txt', localPath: join(work, 'host-download-perm.txt') },
      undefined
    )
    check(
      'P6-13 host_write / host_download 执行前也调用了 checkPermission（toolName 正确）',
      JSON.stringify(permissionCalls.map(([n]) => n)) ===
        JSON.stringify(['host_bash', 'host_write', 'host_download']),
      JSON.stringify(permissionCalls.map(([n]) => n))
    )
    check(
      'P6-14 host_read / host_upload 不包权限（纯读本机，不弹确认）',
      !permissionCalls.some(([n]) => n === 'host_read' || n === 'host_upload'),
      JSON.stringify(permissionCalls.map(([n]) => n))
    )
  }

  // system prompt 注入文案
  {
    const section = remoteSessionPromptSection()
    check(
      'P6-9 system prompt 注入包含「默认一切文件与命令操作都在远程容器内执行」',
      section.includes('默认一切文件与命令操作都在远程容器内执行')
    )
    check('P6-10 system prompt 注入包含「仅当明确需要访问宿主机资源」与 host_* 说明', section.includes('仅当明确需要访问宿主机资源') && section.includes('host_*'))
    check('P6-11 system prompt 注入包含「不要回退本机执行」', section.includes('不要回退到本机执行'))
    check('P6-12 system prompt 注入是中英双语', REMOTE_SESSION_PROMPT_ZH.length > 0 && REMOTE_SESSION_PROMPT_EN.length > 0 && section.includes('Remote container'))
  }

  /* ======================= P7: 静态守卫 ======================= */
  console.log('\nP7 静态守卫：远程会话结构上不注册本地版工具')
  {
    const piEngineSrc = readFileSync(join(root, 'src/agent/piEngine.ts'), 'utf8')
    check(
      'P7-1 piEngine 里远程分支全部传了 operations（无一处裸 createXToolDefinition）',
      /if \(remote\) \{[\s\S]*?createReadToolDefinition\(cwd, \{ operations: ops\.readOps \}\)[\s\S]*?createFindToolDefinition\(cwd, \{ operations: ops\.findOps \}\)[\s\S]*?createLsToolDefinition\(cwd, \{ operations: ops\.lsOps \}\)[\s\S]*?createEditToolDefinition\(cwd, \{ operations: ops\.editOps \}\)[\s\S]*?createWriteToolDefinition\(cwd, \{ operations: ops\.writeOps \}\)[\s\S]*?createBashToolDefinition\(cwd, \{ operations: ops\.bashOps \}\)/.test(
        piEngineSrc
      )
    )
    check(
      'P7-2 远程分支没有调用 pi.createGrepToolDefinition',
      !/if \(remote\) \{[\s\S]*?createGrepToolDefinition/.test(piEngineSrc.split('// 本地会话')[0].slice(piEngineSrc.indexOf('if (remote)')))
    )
    const remoteHandlerSrc = readFileSync(join(root, 'src/main/acp/handlers/remote.ts'), 'utf8')
    check(
      'P7-3 未连接时抛错（不回退本地）',
      /远程容器未连接/.test(remoteHandlerSrc) && /不会回退到本机执行/.test(remoteHandlerSrc)
    )
    check(
      'P7-4 未绑定远程会话时直接报错',
      /不是远程项目会话/.test(remoteHandlerSrc)
    )
    const sessionManagerSrc = readFileSync(join(root, 'src/main/acp/sessionManager.ts'), 'utf8')
    check(
      'P7-5 assistant-main 会话不下发 remote 元数据',
      /if \(role === 'assistant-main'\) return undefined/.test(sessionManagerSrc)
    )

    // B6（连接池唯一）：agent 侧绝不能自己 import ssh2 / 引用 RemoteSshPool。
    // 注释里的提及不算，所以先剔掉注释再扫。
    const stripComments = (src) =>
      src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
    const agentDir = join(root, 'src/agent')
    const agentFiles = readdirSync(agentDir).filter((f) => f.endsWith('.ts'))
    const agentCode = new Map(
      agentFiles.map((f) => [f, stripComments(readFileSync(join(agentDir, f), 'utf8'))])
    )
    const ssh2Offenders = agentFiles.filter((f) => {
      const code = agentCode.get(f) ?? ''
      return (
        /from\s+['"]ssh2['"]/.test(code) ||
        /require\(\s*['"]ssh2['"]\s*\)/.test(code) ||
        /\bRemoteSshPool\b/.test(code) ||
        /['"][^'"]*remote\/sshPool['"]/.test(code) ||
        /['"][^'"]*remote\/sshConfig['"]/.test(code)
      )
    })
    check(
      'P7-6 agent 侧不 import ssh2 / 不引用 RemoteSshPool（连接池只在主进程，B6）',
      agentFiles.length >= 5 && ssh2Offenders.length === 0,
      JSON.stringify({ scanned: agentFiles.length, offenders: ssh2Offenders })
    )

    // allowance key 统一派生：不允许再回到就地三元归并（host_* 会被归到 write_file）
    const agentSrc = readFileSync(join(root, 'src/agent/agent.ts'), 'utf8')
    check(
      'P7-7 agent.ts 的 allowance key 由 allowanceKeyForTool 统一派生（不就地归并）',
      /allowanceKeyForTool\(toolName\)/.test(agentSrc) &&
        !/toolName === 'bash' \? 'run_command' : 'write_file'/.test(agentSrc)
    )
  }

  /* ======================= P8: remoteGrep 相对路径解析 ======================= */
  console.log('\nP8 remoteGrep：相对路径按会话 cwd 解析成绝对路径后再发主进程')
  const remoteGrepMod = require(bundle(join(root, 'src/agent/remoteGrep.ts'), join(work, 'remoteGrep.cjs')))
  const { createRemoteGrepToolDefinition, resolveRemoteGrepPath } = remoteGrepMod

  {
    check(
      'P8-0 resolveRemoteGrepPath 与 Pi 内置 resolveToCwd 同语义（相对→绝对、绝对原样、空→base）',
      resolveRemoteGrepPath('src', '/anchor') === '/anchor/src' &&
        resolveRemoteGrepPath('.', '/anchor') === '/anchor' &&
        resolveRemoteGrepPath('./a.ts', '/anchor') === '/anchor/a.ts' &&
        resolveRemoteGrepPath('/remote/root/x', '/anchor') === '/remote/root/x' &&
        resolveRemoteGrepPath('', '/anchor') === '/anchor' &&
        resolveRemoteGrepPath(undefined, '/anchor') === '/anchor',
      JSON.stringify([
        resolveRemoteGrepPath('src', '/anchor'),
        resolveRemoteGrepPath('.', '/anchor'),
        resolveRemoteGrepPath('./a.ts', '/anchor'),
        resolveRemoteGrepPath('/remote/root/x', '/anchor')
      ])
    )
  }

  {
    const sent = []
    const rpc = {
      call: async (method, params) => {
        sent.push([method, params])
        return {
          matches: [{ path: 'src/a.ts', line: 1, text: 'const x = 1', isMatch: true }],
          limitReached: false,
          fallback: false
        }
      },
      notify: async () => {}
    }
    const def = createRemoteGrepToolDefinition({ cwd: '/anchor', sessionId: 's1', rpc })
    const run = (params, ctx) => def.execute('g', params, undefined, undefined, ctx)

    await run({ pattern: 'x', path: 'src' }, { cwd: '/anchor' })
    check(
      'P8-1 grep 传相对路径 "src" 时发出去的是解析后的绝对锚点路径',
      sent[0][1].path === '/anchor/src',
      String(sent[0][1].path)
    )
    await run({ pattern: 'x', path: '.' }, { cwd: '/anchor' })
    check('P8-2 grep 传 "." 时发出去的是锚点绝对路径（不是 "."）', sent[1][1].path === '/anchor', String(sent[1][1].path))
    await run({ pattern: 'x', path: './a.ts' }, { cwd: '/anchor' })
    check('P8-3 grep 传 "./a.ts" 时解析成 /anchor/a.ts', sent[2][1].path === '/anchor/a.ts', String(sent[2][1].path))
    await run({ pattern: 'x', path: 'src' }, { cwd: '/anchor/sub' })
    check(
      'P8-4 相对路径按 ctx.cwd（会话当前 cwd）解析，而不是建工具时的 cwd',
      sent[3][1].path === '/anchor/sub/src',
      String(sent[3][1].path)
    )
    await run({ pattern: 'x' }, { cwd: '/anchor/sub' })
    check('P8-5 省略 path 时回落 ctx.cwd', sent[4][1].path === '/anchor/sub', String(sent[4][1].path))
    await run({ pattern: 'x', path: '/root/projects/demo/src' }, { cwd: '/anchor' })
    check(
      'P8-6 远程绝对路径原样透传（不被拼上锚点）',
      sent[5][1].path === '/root/projects/demo/src',
      String(sent[5][1].path)
    )
    check(
      'P8-7 所有 grep 请求都带 sessionId 且 path 全是绝对路径',
      sent.every(([m, p]) => m === 'mir/remote/grep' && p.sessionId === 's1' && String(p.path).startsWith('/')),
      JSON.stringify(sent.map(([, p]) => p.path))
    )
  }

  /* ======================= P9: allowance key 隔离 ======================= */
  console.log('\nP9 allowance key：host_* 独立命名空间，不与本地 write_file / run_command 归并')
  const allowanceMod = require(bundle(join(root, 'src/agent/toolAllowance.ts'), join(work, 'toolAllowance.cjs')))
  const { allowanceKeyForTool, isHostAllowanceKey } = allowanceMod
  {
    check('P9-1 本地 bash → run_command', allowanceKeyForTool('bash') === 'run_command', allowanceKeyForTool('bash'))
    check(
      'P9-2 本地 write / edit 等 → write_file（行为不变）',
      allowanceKeyForTool('write') === 'write_file' && allowanceKeyForTool('edit') === 'write_file',
      allowanceKeyForTool('write')
    )
    check(
      'P9-3 host_bash 的 allowance key 与 write_file / run_command 都不同',
      allowanceKeyForTool('host_bash') !== 'write_file' &&
        allowanceKeyForTool('host_bash') !== 'run_command' &&
        allowanceKeyForTool('host_bash') !== allowanceKeyForTool('write') &&
        allowanceKeyForTool('host_bash') !== allowanceKeyForTool('bash'),
      allowanceKeyForTool('host_bash')
    )
    check(
      'P9-4 所有 host_* 的 allowance key 都在独立命名空间（host: 前缀）',
      ['host_bash', 'host_read', 'host_write', 'host_upload', 'host_download'].every((n) =>
        isHostAllowanceKey(allowanceKeyForTool(n))
      ),
      JSON.stringify(
        ['host_bash', 'host_read', 'host_write', 'host_upload', 'host_download'].map(allowanceKeyForTool)
      )
    )
    check(
      'P9-5 host_* 之间互不共享 key（host_bash ≠ host_write）',
      allowanceKeyForTool('host_bash') !== allowanceKeyForTool('host_write'),
      allowanceKeyForTool('host_write')
    )
  }
} catch (error) {
  failed++
  console.error('\n未捕获异常：', error)
}

try {
  rmSync(work, { recursive: true, force: true })
} catch {
  /* ignore */
}

console.log(`\n=== remote-agent-exec selftest: ${passed} passed, ${failed} failed ===`)
process.exit(failed > 0 ? 1 : 0)

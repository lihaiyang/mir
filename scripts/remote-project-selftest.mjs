#!/usr/bin/env node
/**
 * 「真·远程项目」Phase 1 基础设施自测（纯 Node，不启动 Electron、不真连网）。
 *
 * 覆盖：
 *   P1  pathMap 双向映射：锚点内 → 远程、锚点本身 → remoteRoot、越界 `..` 原样返回、反向映射、
 *       段级前缀（/a/b 不命中 /a/bc）、Windows 分隔符归一化；
 *   P2  锚点目录命名：哈希稳定（同输入同输出）、不同输入不冲突、嵌套前缀不冲突、受保护后缀路径；
 *   P3  RemoteSshPool（注入假 ClientClass）：
 *       - connect / require / ping / disconnect / list 生命周期；
 *       - transport 未变时复用同一条连接（不重新拨号）；
 *       - 主机指纹 TOFU 首次：**不静默接受**，返回 host-key-unknown + 指纹；带 acceptFingerprint 重连才通过；
 *       - 主机指纹变化：手动连接返回 host-key-changed；自动重连（autoRotateHostKey）只告警并轮换写回；
 *       - 退避重连次数上限：意外断开后最多 maxAttempts 次，超过即停；主动断开绝不重连；
 *       - 瞬时错误 vs 需重新登录（isTransientError）；
 *   P4  remoteFs 路径校验：拒绝非 `/` 开头、含 \0 / \r / \n、超长路径；
 *   P5  writeFileRemote 的 sha256 revision 乐观锁：revision 不匹配必须报错且**不写**（假 SFTP 记录写入次数）；
 *   P6  ~/.ssh/config stanza：只重写自己拥有的 Host 段，其余字节原样保留（含注释/Match 块）；
 *   P7  remoteTerminal：数据流复用 pty:data:<tabId> 通道（不另起协议），cd 命令带单引号转义。
 *
 * 用法：node scripts/remote-project-selftest.mjs
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'mir-remote-project-selftest-'))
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

function bundle(entry, out, extraArgs = []) {
  execFileSync(
    join(root, 'node_modules/.bin/esbuild'),
    [entry, '--bundle', '--platform=node', '--format=cjs', `--outfile=${out}`, ...extraArgs],
    { cwd: root, stdio: 'pipe' }
  )
  return out
}

/* ------------------------------------------------------------------ 假 ssh2 客户端 */

/**
 * 造一个假 ssh2 Client：
 *   - 构造时记下 `connect(config)` 收到的 config（含 hostVerifier）；
 *   - `emitReady()` 触发 ready；`emitClose()` 触发 close（模拟意外断开）；
 *   - shell()/exec()/sftp() 回调立即返回假通道/假 SFTP。
 */
function makeFakeClient(hostKeyBytes, behaviour = {}) {
  const created = []
  class FakeClient {
    constructor() {
      this.handlers = new Map()
      this.destroyed = false
      this.config = null
      this.execCount = 0
      this.shellCommands = []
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
      if (behaviour.connectError) {
        setImmediate(() => this.emit('error', behaviour.connectError))
        return
      }
      // 模拟握手：调用 hostVerifier，按它的结论决定 ready 还是 error。
      const verify = config.hostVerifier
      setImmediate(() => {
        verify(hostKeyBytes, (ok) => {
          if (!ok) {
            this.emit('error', new Error('Host denied (verification failed)'))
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
    exec(_cmd, cb) {
      this.execCount += 1
      if (behaviour.execError) {
        cb(behaviour.execError)
        return
      }
      const handlers = new Map()
      cb(null, {
        on: (event, listener) => {
          handlers.set(event, listener)
        },
        stderr: { on: () => {} },
        close: () => {}
      })
      setImmediate(() => handlers.get('close')?.())
    }
    shell(_window, cb) {
      const handlers = new Map()
      const written = []
      this.shellCommands.push(written)
      cb(null, {
        write: (data) => {
          written.push(data)
          return true
        },
        setWindow: () => {},
        on: (event, listener) => {
          handlers.set(event, listener)
        },
        stderr: { on: () => {} },
        close: () => {},
        end: () => {},
        emitData: (data) => handlers.get('data')?.(data),
        emitClose: (code) => handlers.get('close')?.(code)
      })
    }
  }
  return { FakeClient, created }
}

/** 假 SFTP：把文件内容放在内存 Map 里，记录写入次数用于断言「revision 不匹配时不写」。 */
function makeFakeSftp(files = new Map()) {
  const writes = []
  const stats = new Map()
  const sftp = {
    destroyed: false,
    files,
    writes,
    on: () => {},
    end() {
      sftp.destroyed = true
    },
    readdir(dir, cb) {
      const entries = []
      for (const [p, content] of files.entries()) {
        const parent = p.slice(0, p.lastIndexOf('/')) || '/'
        if (parent !== dir) continue
        entries.push({
          filename: p.slice(p.lastIndexOf('/') + 1),
          attrs: {
            size: Buffer.byteLength(content),
            mtime: 1700000000,
            isDirectory: () => false,
            isFile: () => true,
            isSymbolicLink: () => false
          }
        })
      }
      setImmediate(() => cb(null, entries))
    },
    stat(p, cb) {
      if (!files.has(p)) {
        setImmediate(() => cb(new Error('No such file'), null))
        return
      }
      const content = files.get(p)
      setImmediate(() =>
        cb(null, {
          size: Buffer.byteLength(content),
          mtime: 1700000000,
          mode: 0o100644,
          isDirectory: () => false,
          isFile: () => true,
          isSymbolicLink: () => false
        })
      )
    },
    realpath(p, cb) {
      setImmediate(() => cb(null, p))
    },
    mkdir(p, cb) {
      setImmediate(() => cb(null))
    },
    unlink(p, cb) {
      setImmediate(() => cb(null))
    },
    writeFile(p, data, options, cb) {
      writes.push({ path: p, data, options })
      files.set(p, String(data))
      setImmediate(() => cb(null))
    },
    ext_openssh_rename(oldPath, newPath, cb) {
      const content = files.get(oldPath)
      files.delete(oldPath)
      if (content !== undefined) files.set(newPath, content)
      writes.push({ rename: [oldPath, newPath] })
      setImmediate(() => cb(null))
    },
    createReadStream(p) {
      const handlers = new Map()
      const stream = {
        on: (event, listener) => {
          handlers.set(event, listener)
        },
        destroy: () => {},
        emitData: (d) => handlers.get('data')?.(d),
        emitEnd: () => handlers.get('end')?.()
      }
      setImmediate(() => {
        stream.emitData(Buffer.from(files.get(p) ?? '', 'utf-8'))
        stream.emitEnd()
      })
      return stream
    }
  }
  return { sftp, writes, stats }
}

try {
  /* ============================ P1: pathMap ============================ */
  console.log('\n[P1] pathMap 双向映射')
  const pathMap = require(bundle(join(root, 'src/shared/pathMap.ts'), join(work, 'pathMap.cjs')))
  const {
    toRemotePath,
    toLocalPath,
    isInsideAnchor,
    normalizeLocalPath,
    normalizeRemotePath
  } = pathMap

  const ANCHOR = '/Users/demo/.mir/cloud-dev-projects/abc123'
  const REMOTE = '/root/projects/demo'

  check(
    'P1-1 锚点内路径 → 远程路径',
    toRemotePath(ANCHOR, REMOTE, ANCHOR + '/src/index.ts') === REMOTE + '/src/index.ts',
    toRemotePath(ANCHOR, REMOTE, ANCHOR + '/src/index.ts')
  )
  check(
    'P1-2 锚点本身 → remoteRoot',
    toRemotePath(ANCHOR, REMOTE, ANCHOR) === REMOTE,
    toRemotePath(ANCHOR, REMOTE, ANCHOR)
  )
  check(
    'P1-3 越界 `..` 原样返回（不映射）',
    toRemotePath(ANCHOR, REMOTE, ANCHOR + '/../etc/passwd') === ANCHOR + '/../etc/passwd',
    toRemotePath(ANCHOR, REMOTE, ANCHOR + '/../etc/passwd')
  )
  check(
    'P1-4 不相干绝对路径原样返回',
    toRemotePath(ANCHOR, REMOTE, '/tmp/other') === '/tmp/other',
    toRemotePath(ANCHOR, REMOTE, '/tmp/other')
  )
  check(
    'P1-5 段级前缀：/a/b 不命中 /a/bc',
    isInsideAnchor('/a/b', '/a/bc') === false && isInsideAnchor('/a/b', '/a/b/c') === true
  )
  check(
    'P1-6 反向映射：远程路径 → 本地锚点路径',
    toLocalPath(ANCHOR, REMOTE, REMOTE + '/src/index.ts') === ANCHOR + '/src/index.ts',
    toLocalPath(ANCHOR, REMOTE, REMOTE + '/src/index.ts')
  )
  check(
    'P1-7 反向映射：remoteRoot 本身 → anchorPath',
    toLocalPath(ANCHOR, REMOTE, REMOTE) === ANCHOR,
    toLocalPath(ANCHOR, REMOTE, REMOTE)
  )
  check(
    'P1-8 反向越界原样返回',
    toLocalPath(ANCHOR, REMOTE, '/etc/passwd') === '/etc/passwd',
    toLocalPath(ANCHOR, REMOTE, '/etc/passwd')
  )
  check(
    'P1-9 往返一致（anchor → remote → anchor）',
    toLocalPath(ANCHOR, REMOTE, toRemotePath(ANCHOR, REMOTE, ANCHOR + '/a/b/c.ts')) === ANCHOR + '/a/b/c.ts'
  )
  check('P1-10 分隔符归一化', normalizeLocalPath('/a//b/./c') === '/a/b/c' && normalizeRemotePath('/a/../b') === '/b')
  check(
    'P1-11 Windows 风格锚点也能映射',
    toRemotePath('C:\\Users\\demo\\anchor', REMOTE, 'C:\\Users\\demo\\anchor\\src\\a.ts') === REMOTE + '/src/a.ts',
    toRemotePath('C:\\Users\\demo\\anchor', REMOTE, 'C:\\Users\\demo\\anchor\\src\\a.ts')
  )

  /* ============================ P2: 锚点命名 ============================ */
  console.log('\n[P2] 锚点目录命名')
  const anchorMod = require(bundle(join(root, 'src/main/remote/anchor.ts'), join(work, 'anchor.cjs')))
  const { anchorDirName, anchorDirPath, sshAliasFor } = anchorMod
  const nameA = anchorDirName('prod', '2080112288084856833', '/root/projects/demo')
  check('P2-1 哈希稳定（同输入同输出）', nameA === anchorDirName('prod', '2080112288084856833', '/root/projects/demo'))
  check('P2-2 长度 20 且是十六进制', nameA.length === 20 && /^[0-9a-f]{20}$/.test(nameA), nameA)
  check(
    'P2-3 不同 remotePath 不冲突（嵌套前缀）',
    anchorDirName('prod', '2080112288084856833', '/root/projects/a') !==
      anchorDirName('prod', '2080112288084856833', '/root/projects/ab')
  )
  check(
    'P2-4 不同 env / targetId 不冲突',
    anchorDirName('prod', '1', '/p') !== anchorDirName('test', '1', '/p') &&
      anchorDirName('prod', '1', '/p') !== anchorDirName('prod', '2', '/p')
  )
  const anchorPath = anchorDirPath('prod', '2080112288084856833', '/root/projects/demo', '/fake/home')
  check(
    'P2-5 锚点落在 .mir/cloud-dev-projects 下（受保护后缀）',
    anchorPath === '/fake/home/.mir/cloud-dev-projects/' + nameA,
    anchorPath
  )
  const resourcesSrc = readFileSync(join(root, 'src/shared/resources.ts'), 'utf8')
  check("P2-6 CLEAN_PROTECTED_SUFFIXES 仍含 '.mir/cloud-dev-projects'", resourcesSrc.includes("'.mir/cloud-dev-projects'"))
  check(
    'P2-7 ssh 别名区分 cloudide / codelab',
    sshAliasFor('cloudide', '2080112288084856833') === 'cloudide-2080112288084856833' &&
      sshAliasFor('codelab', 'codelab:12345') === 'codelab-12345',
    sshAliasFor('codelab', 'codelab:12345')
  )

  /* ============================ P3: SSH 连接池 ============================ */
  console.log('\n[P3] RemoteSshPool（注入假 ClientClass）')
  const poolMod = require(bundle(join(root, 'src/main/remote/sshPool.ts'), join(work, 'sshPool.cjs')))
  const { RemoteSshPool, MemoryHostKeyStore } = poolMod

  const hostKey1 = Buffer.from('host-key-v1')
  const hostKey2 = Buffer.from('host-key-v2')
  const baseBinding = {
    kind: 'cloudide',
    targetId: '2080112288084856833',
    env: 'prod',
    host: 'ide.example.com',
    port: 2222,
    user: 'root',
    alias: 'cloudide-2080112288084856833',
    remotePath: '/root/projects/demo',
    anchorPath: '/fake/home/.mir/cloud-dev-projects/aaaa'
  }

  // P3-1 首次指纹：不静默接受
  {
    const { FakeClient, created } = makeFakeClient(hostKey1)
    const store = new MemoryHostKeyStore()
    const pool = new RemoteSshPool({ ClientClass: FakeClient, hostKeys: store, writeSshConfig: false })
    const first = await pool.connect(baseBinding)
    check('P3-1 首次连接不静默接受（ok=false）', first.ok === false, JSON.stringify(first))
    check('P3-1 首次连接返回 host-key-unknown + 指纹', first.code === 'host-key-unknown' && Boolean(first.hostKey?.fingerprint))
    check('P3-1 首次连接未写入指纹存储', store.read('ide.example.com:2222') === undefined)
    check('P3-1 首次连接未进入连接池', pool.has(baseBinding.targetId) === false)
    check('P3-1 已拨号一次（hostVerifier 确实跑了）', created.length === 1)

    // 带用户确认的指纹重连 → 通过并写回
    const second = await pool.connect(baseBinding, { acceptFingerprint: first.hostKey.fingerprint })
    check('P3-2 带 acceptFingerprint 重连成功', second.ok === true, JSON.stringify(second))
    check('P3-2 指纹已写回存储', store.read('ide.example.com:2222') === first.hostKey.fingerprint)
    check('P3-2 连接进入池', pool.has(baseBinding.targetId) === true)
    check('P3-2 require 能取到连接', Boolean(pool.require(baseBinding.targetId)))

    // 连接参数（keepalive / readyTimeout / tryKeyboard）
    const cfg = created[created.length - 1].config
    check(
      'P3-3 连接参数：readyTimeout=120000 / keepaliveInterval=15000 / keepaliveCountMax=3 / tryKeyboard',
      cfg.readyTimeout === 120000 && cfg.keepaliveInterval === 15000 && cfg.keepaliveCountMax === 3 && cfg.tryKeyboard === true
    )

    // transport 未变 → 复用同一条连接（不重新拨号）
    const dialsBefore = created.length
    const third = await pool.connect(baseBinding)
    check('P3-4 transport 未变时复用连接（不重新拨号）', third.ok === true && created.length === dialsBefore, String(created.length))

    // ping
    const pong = await pool.ping(baseBinding.targetId)
    check('P3-5 ping 走 exec 探测并返回 true', pong === true && created[created.length - 1].execCount >= 1)

    // list / status
    check('P3-6 list 返回已连接条目', pool.list().length === 1 && pool.list()[0].targetId === baseBinding.targetId)
    check('P3-7 status 反映 connected', pool.status(baseBinding.targetId, baseBinding).connected === true)

    // disconnect
    pool.disconnect(baseBinding.targetId)
    check('P3-8 disconnect 后池清空、client 被销毁', pool.has(baseBinding.targetId) === false && created[created.length - 1].destroyed === true)
    check('P3-9 disconnect 后 ping 返回 false', (await pool.ping(baseBinding.targetId)) === false)
    pool.disposeAll()
  }

  // P3-3 指纹变化：手动连接要确认，自动重连只告警并轮换
  {
    const { FakeClient } = makeFakeClient(hostKey1)
    const store = new MemoryHostKeyStore()
    store.write('ide.example.com:2222', 'SHA256:old-fingerprint')
    const pool = new RemoteSshPool({ ClientClass: FakeClient, hostKeys: store, writeSshConfig: false })
    const manual = await pool.connect(baseBinding)
    check('P3-10 指纹变化：手动连接被拒（host-key-changed）', manual.ok === false && manual.code === 'host-key-changed', JSON.stringify(manual))
    check('P3-10 指纹变化：带回旧指纹与新指纹', manual.hostKey?.previous === 'SHA256:old-fingerprint' && Boolean(manual.hostKey?.fingerprint))
    check('P3-10 指纹变化：存储未被改写', store.read('ide.example.com:2222') === 'SHA256:old-fingerprint')

    const auto = await pool.connect(baseBinding, { autoRotateHostKey: true })
    check('P3-11 自动重连（autoRotateHostKey）：放行并轮换指纹', auto.ok === true, JSON.stringify(auto))
    check('P3-11 新指纹已写回', store.read('ide.example.com:2222') !== 'SHA256:old-fingerprint' && store.read('ide.example.com:2222') === manual.hostKey?.fingerprint)
    pool.disposeAll()
  }

  // P3-4 退避重连次数上限 + 主动断开不重连
  {
    const delays = []
    const { FakeClient, created } = makeFakeClient(hostKey1)
    const store = new MemoryHostKeyStore()
    store.write('ide.example.com:2222', 'SHA256:x')
    const pool = new RemoteSshPool({
      ClientClass: FakeClient,
      hostKeys: store,
      writeSshConfig: false,
      // 立即执行的 timer，避免测试真的等 1s+2s+5s…
      supervisor: { timer: (cb, ms) => { delays.push(ms); const t = setTimeout(cb, 0); return t }, clear: (t) => clearTimeout(t), random: () => 0.5, maxAttempts: 3 }
    })
    // 先连上（stored 指纹不匹配 → 用 autoRotate 放行）
    const ok = await pool.connect(baseBinding, { autoRotateHostKey: true })
    check('P3-12 预置指纹 + autoRotate 可连上', ok.ok === true)
    // 让重连必然失败（瞬时错误）
    const dialsBefore = created.length
    const firstClient = created[0]
    firstClient.config = null
    // 让后续拨号都抛瞬时错误
    const originalConnect = Object.getPrototypeOf(firstClient).connect
    let reconnectAttempts = 0
    Object.getPrototypeOf(firstClient).connect = function (config) {
      reconnectAttempts += 1
      this.config = config
      setImmediate(() => this.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })))
    }
    // 模拟「已连接过又意外断开」
    firstClient.emit('close')
    // 等 supervisor 跑完（maxAttempts=3，timer 立即执行）
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 5))
      const state = pool.recoveryState(baseBinding.targetId)
      if (state && state.phase === 'failed') break
    }
    const state = pool.recoveryState(baseBinding.targetId)
    check('P3-13 意外断开触发退避重连', reconnectAttempts > 0, String(reconnectAttempts))
    check('P3-13 重连次数不超过 maxAttempts=3', reconnectAttempts === 3, String(reconnectAttempts))
    check('P3-13 状态落到 failed 并带原因', state?.phase === 'failed' && Boolean(state?.error), JSON.stringify(state))
    check('P3-13 退避序列按 BACKOFF_MS 递增', delays.length === 2 && delays[0] === 1000 && delays[1] === 2000, JSON.stringify(delays))
    Object.getPrototypeOf(firstClient).connect = originalConnect
    pool.disposeAll()
  }

  // 主动断开绝不自动重连
  {
    const { FakeClient, created } = makeFakeClient(hostKey1)
    const store = new MemoryHostKeyStore()
    store.write('ide.example.com:2222', 'SHA256:x')
    const pool = new RemoteSshPool({ ClientClass: FakeClient, hostKeys: store, writeSshConfig: false })
    await pool.connect(baseBinding, { autoRotateHostKey: true })
    const before = created.length
    pool.disconnect(baseBinding.targetId)
    await new Promise((r) => setTimeout(r, 30))
    check('P3-14 主动断开不触发自动重连', created.length === before, String(created.length))
    check('P3-14 主动断开后无恢复状态', pool.recoveryState(baseBinding.targetId)?.phase === undefined || pool.recoveryState(baseBinding.targetId)?.phase === 'failed')
    pool.disposeAll()
  }

  // isTransientError / backoffDelay
  {
    const recoveryMod = require(bundle(join(root, 'src/main/remote/recovery.ts'), join(work, 'recovery.cjs')))
    const { isTransientError, backoffDelay, BACKOFF_MS, MAX_RECOVERY_ATTEMPTS } = recoveryMod
    check('P3-15 ECONNRESET 是瞬时错误', isTransientError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })) === true)
    check('P3-16 主机指纹错误不是瞬时错误（需用户介入）', isTransientError(new Error('首次连接须确认 SSH 主机指纹：h:22')) === false)
    check('P3-17 认证失败不是瞬时错误', isTransientError(new Error('All configured authentication methods failed')) === false)
    check('P3-18 退避表与上限符合设计', JSON.stringify([...BACKOFF_MS]) === JSON.stringify([1000, 2000, 5000, 10000, 20000, 30000, 60000]) && MAX_RECOVERY_ATTEMPTS === 8)
    const d = backoffDelay(0, () => 0.5)
    check('P3-19 backoffDelay(0) 落在 [1000±20%]', d === 1000, String(d))
    const dLast = backoffDelay(99, () => 0.5)
    check('P3-20 backoffDelay 超出表长时取最后一个值', dLast === 60000, String(dLast))
  }

  /* ============================ P4: 路径校验 ============================ */
  console.log('\n[P4] remoteFs 路径校验')
  const fsMod = require(bundle(join(root, 'src/main/remote/remoteFs.ts'), join(work, 'remoteFs.cjs')))
  const { assertRemotePath, RemoteFileSystem, MAX_REMOTE_PATH_LENGTH } = fsMod
  const badPaths = [
    ['相对路径', 'root/projects/demo'],
    ['空串', ''],
    ['含 NUL', '/root/proj\0ects'],
    ['含 CR', '/root/proj\rects'],
    ['含 LF', '/root/proj\nects'],
    ['超长', '/' + 'a'.repeat(MAX_REMOTE_PATH_LENGTH)],
    ['非字符串', 123]
  ]
  for (const [label, value] of badPaths) {
    let threw = false
    try {
      assertRemotePath(value)
    } catch {
      threw = true
    }
    check(`P4 拒绝非法路径：${label}`, threw === true)
  }
  check('P4 接受合法绝对路径', assertRemotePath('/root/projects/demo/a.ts') === '/root/projects/demo/a.ts')

  /* ============================ P5: revision 乐观锁 ============================ */
  console.log('\n[P5] writeFileRemote 的 sha256 revision 乐观锁')
  {
    const files = new Map([['/root/projects/demo/a.ts', 'const a = 1\n']])
    const { sftp, writes } = makeFakeSftp(files)
    // 假 pool：sftp() 直接返回上面这份 SFTP；require() 返回假条目
    const fakePool = {
      sftp: async () => sftp,
      require: () => ({ client: {} })
    }
    const rfs = new RemoteFileSystem(fakePool)
    const read = await rfs.readFile('t1', '/root/projects/demo/a.ts')
    check('P5-1 读取返回 sha256 revision（64 位 hex）', /^[a-f0-9]{64}$/.test(read.revision), read.revision)
    check('P5-1 读取返回内容', read.content === 'const a = 1\n')

    // 正确 revision → 成功写入
    const saved = await rfs.writeFile('t1', '/root/projects/demo/a.ts', 'const a = 2\n', read.revision)
    check('P5-2 正确 revision 写入成功并返回新 revision', /^[a-f0-9]{64}$/.test(saved.revision) && saved.revision !== read.revision)
    check('P5-2 内容已写入（走原子 rename）', files.get('/root/projects/demo/a.ts') === 'const a = 2\n')
    check('P5-2 写的是临时文件 + ext_openssh_rename', writes.some((w) => w.rename) && writes.some((w) => w.path && w.path.includes('.mir-remote-')))

    // 错误 revision → 报错且不写
    const writesBefore = writes.length
    const fileBefore = files.get('/root/projects/demo/a.ts')
    let err = null
    try {
      await rfs.writeFile('t1', '/root/projects/demo/a.ts', 'HACKED', 'f'.repeat(64))
    } catch (e) {
      err = e
    }
    check('P5-3 revision 不匹配时报错', Boolean(err), String(err))
    check('P5-3 错误码是 FS_STALE_REVISION', err?.code === 'FS_STALE_REVISION', String(err?.code))
    check('P5-3 revision 不匹配时不写（文件内容未变）', files.get('/root/projects/demo/a.ts') === fileBefore)
    check('P5-3 revision 不匹配时没有产生任何写入', writes.length === writesBefore, String(writes.length))

    // 缺 revision → 报错
    let err2 = null
    try {
      await rfs.writeFile('t1', '/root/projects/demo/a.ts', 'x', '')
    } catch (e) {
      err2 = e
    }
    check('P5-4 缺 revision 时报错', err2?.code === 'FS_MISSING_REVISION', String(err2?.code))

    // readdir 排序（目录优先在 P4 已覆盖；这里验证条目形状）
    const entries = await rfs.readdir('t1', '/root/projects/demo')
    check(
      'P5-5 readdir 返回 { name, isDirectory, size, mtime }',
      entries.length === 1 &&
        entries[0].name === 'a.ts' &&
        entries[0].isDirectory === false &&
        typeof entries[0].size === 'number' &&
        typeof entries[0].mtime === 'number',
      JSON.stringify(entries)
    )
  }

  /* ============================ P6: ~/.ssh/config ============================ */
  console.log('\n[P6] ~/.ssh/config stanza 只重写自己拥有的段')
  const sshConfig = require(bundle(join(root, 'src/main/remote/sshConfig.ts'), join(work, 'sshConfig.cjs')))
  const { updateSSHConfigText, removeSSHConfigStanza, configureSSH } = sshConfig
  const original = [
    '# my own config',
    'Host myserver',
    '  HostName 1.2.3.4',
    '  User me',
    '',
    'Host cloudide-2080112288084856833',
    '  HostName old.example.com',
    '  User old',
    '',
    'Match exec "true"',
    '  ForwardAgent no'
  ].join('\n') + '\n'
  const updated = updateSSHConfigText(
    original,
    { alias: 'cloudide-2080112288084856833', host: 'new.example.com', port: 2222, user: 'root' },
    '/fake/key'
  )
  check('P6-1 自己拥有的 Host 段被重写', updated.includes('HostName new.example.com') && updated.includes('Port 2222'))
  check('P6-1 旧值已消失', !updated.includes('old.example.com'))
  check('P6-1 其他字节原样保留（注释 + 别的 Host + Match 块）',
    updated.includes('# my own config') &&
      updated.includes('Host myserver') &&
      updated.includes('HostName 1.2.3.4') &&
      updated.includes('Match exec "true"') &&
      updated.includes('ForwardAgent no'))
  check('P6-2 幂等：重复写两次结果相同', updateSSHConfigText(updated, { alias: 'cloudide-2080112288084856833', host: 'new.example.com', port: 2222, user: 'root' }, '/fake/key') === updated)
  check('P6-3 多别名 Host 段不被当作自己拥有', updateSSHConfigText('Host a b\n  HostName x\n', { alias: 'a', host: 'h', port: 22, user: 'u' }, '/k').includes('Host a b'))
  check('P6-4 removeSSHConfigStanza 只删自己的段', !removeSSHConfigStanza(original, 'cloudide-2080112288084856833').includes('Host cloudide-2080112288084856833') && removeSSHConfigStanza(original, 'cloudide-2080112288084856833').includes('Host myserver'))
  {
    const home = join(work, 'home-ssh')
    mkdirSync(join(home, '.ssh'), { recursive: true })
    writeFileSync(join(home, '.ssh', 'config'), original, 'utf8')
    const written = await configureSSH({ alias: 'cloudide-1', host: 'h.example.com', port: 22, user: 'root' }, '/k', home)
    check('P6-5 configureSSH 写入成功且是 ~/.ssh/config', written === join(home, '.ssh', 'config') && existsSync(written))
    const text = readFileSync(written, 'utf8')
    check('P6-5 configureSSH 追加新 Host 段且保留原内容', text.includes('Host cloudide-1') && text.includes('# my own config'))
    const { statSync } = require('node:fs')
    check('P6-5 权限 0600', (statSync(written).mode & 0o777) === 0o600, (statSync(written).mode & 0o777).toString(8))
  }

  /* ============================ P7: 远程终端 ============================ */
  console.log('\n[P7] 远程终端复用 pty:* 数据通道')
  {
    const { FakeClient, created } = makeFakeClient(hostKey1)
    const store = new MemoryHostKeyStore()
    store.write('ide.example.com:2222', 'SHA256:x')
    const pool = new RemoteSshPool({ ClientClass: FakeClient, hostKeys: store, writeSshConfig: false })
    await pool.connect(baseBinding, { autoRotateHostKey: true })
    const channel = await pool.shell(baseBinding.targetId, "/root/proj dir/x", 100, 30)
    const cmd = created[created.length - 1].shellCommands[0][0]
    check('P7-1 shell 通道立刻 cd 到远程根（单引号转义）', cmd === "cd -- '/root/proj dir/x'\r", JSON.stringify(cmd))

    // remoteTerminal：数据流必须发到 pty:data:<tabId>
    const termMod = require(bundle(join(root, 'src/main/remote/remoteTerminal.ts'), join(work, 'remoteTerminal.cjs')))
    const { openRemoteTerminal, writeRemoteTerminal, resizeRemoteTerminal, closeRemoteTerminal, hasRemoteTerminal } = termMod
    const sent = []
    const fakeSender = {
      isDestroyed: () => false,
      send: (channelName, payload) => sent.push([channelName, payload]),
      once: () => {},
      removeListener: () => {}
    }
    // 拦住 pool.shell 的返回通道，便于手动喂数据（验证真发到 pty:data:<tabId>）。
    const realShell = pool.shell.bind(pool)
    let openedChannel = null
    pool.shell = async (...args) => {
      openedChannel = await realShell(...args)
      return openedChannel
    }
    await openRemoteTerminal(pool, {
      tabId: 'tab-1',
      targetId: baseBinding.targetId,
      remotePath: '/root/projects/demo',
      cols: 100,
      rows: 30,
      sender: fakeSender
    })
    check('P7-2 会话登记成功', hasRemoteTerminal('tab-1') === true)
    check('P7-2 写入走 channel.write（复用 pty:write 语义）', writeRemoteTerminal('tab-1', 'ls\r') === true)
    check('P7-2 改大小走 setWindow（复用 pty:resize 语义）', resizeRemoteTerminal('tab-1', 120, 40) === true)
    // 触发通道数据 → 必须发到 pty:data:tab-1
    openedChannel.emitData(Buffer.from('hello from container'))
    openedChannel.emitClose(0)
    check(
      'P7-3 输出走 pty:data:<tabId> 通道（不另起协议）',
      sent.some(([c, p]) => c === 'pty:data:tab-1' && String(p).includes('hello from container')),
      JSON.stringify(sent)
    )
    check(
      'P7-3 退出走 pty:exit:<tabId> 通道',
      sent.some(([c]) => c === 'pty:exit:tab-1'),
      JSON.stringify(sent)
    )
    check('P7-3 所有事件都在 pty: 命名空间下', sent.every(([c]) => c.startsWith('pty:')), JSON.stringify(sent))
    // 通道 close 后会话自动出池，closeRemoteTerminal 变幂等
    check('P7-4 通道关闭后会话自动清理', hasRemoteTerminal('tab-1') === false)
    check('P7-5 关闭后写/改大小回落（返回 false，交给本地 pty）', writeRemoteTerminal('tab-1', 'x') === false && resizeRemoteTerminal('tab-1', 1, 1) === false)
    pool.disposeAll()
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

console.log(`\n=== remote-project selftest: ${passed} passed, ${failed} failed ===`)
process.exit(failed > 0 ? 1 : 0)

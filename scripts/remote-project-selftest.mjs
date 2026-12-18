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
 *       - 退避重连次数上限：意外断开后最多 maxAttempts 次，超过即停；主动断开绝不重连
 *         （假 client 的 destroy() 会 emit close，与真实 ssh2 同语义 —— 否则这条断言恒真）；
 *       - SFTP 子系统缓存复用：连续/并发 sftp() 只创建一次（走 entry.sftpPromise 合并）；
 *       - shellQuote：内嵌单引号必须转义成 `'\''`（命令注入面）；
 *       - 瞬时错误 vs 需重新登录（isTransientError）；
 *   P4  remoteFs 路径校验：拒绝非 `/` 开头、含 \0 / \r / \n、超长路径；
 *   P5  writeFileRemote 的 sha256 revision 乐观锁：revision 不匹配必须报错且**不写**（假 SFTP 记录写入次数）；
 *   P6  ~/.ssh/config stanza：只重写自己拥有的 Host 段，其余字节原样保留（含注释/Match 块）；
 *       无 keyPath 时不写 IdentityFile / IdentitiesOnly；
 *   P7  remoteTerminal：数据流复用 pty:data:<tabId> 通道（不另起协议），cd 命令带单引号转义。
 *   P8  remove/removeDirectory 递归删目录（只走 SFTP 原语，不拼 shell；符号链接不跟随）
 *       + assertDirectory 校验（存在/不存在/不是目录）。
 *   P11 渲染层 remoteProject store 的运行时回归（Vite SSR + Pinia 真加载 store，
 *       非源码字符串匹配）：从 store 取出的响应式 project 进 connect() 后，
 *       remoteConnect 收到的第一个实参必须能被 structuredClone（不得是 Vue 代理）。
 *
 * 用法：node scripts/remote-project-selftest.mjs
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { createPinia, defineStore, setActivePinia } from 'pinia'
import { computed, isProxy, ref } from 'vue'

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

/** 纯值深度比较（键序无关）：用来断言「逐字段相等」。 */
function plainDeepEqual(a, b) {
  if (a === b) return true
  if (a === null || b === null) return false
  if (typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  for (const key of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false
    if (!plainDeepEqual(a[key], b[key])) return false
  }
  return true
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
      this.sftpCount = 0
      this.fakeSftp = null
      this.closeEmitted = false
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
      // 真实 ssh2 的 destroy() 会触发 'close'：假 client 必须同语义，
      // 否则「主动断开不重连」那条断言是恒真的（永远看不到 close 事件）。
      if (!this.closeEmitted) {
        this.closeEmitted = true
        setImmediate(() => this.emit('close'))
      }
    }
    end() {
      this.destroyed = true
      if (!this.closeEmitted) {
        this.closeEmitted = true
        setImmediate(() => this.emit('close'))
      }
    }
    /** SFTP 子系统：记录被创建了几次（用于断言「缓存复用」而不是每次新建）。 */
    sftp(cb) {
      this.sftpCount += 1
      if (!this.fakeSftp) this.fakeSftp = makeFakeSftp(new Map()).sftp
      const sftp = this.fakeSftp
      setImmediate(() => cb(null, sftp))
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

/**
 * 带目录树的假 SFTP（用于递归删除 / assertDirectory 断言）。
 *
 * `tree` 是 `Map<path, { dir?: boolean, content?: string }>`；目录必须显式登记。
 * 操作历史记在 `calls` 里（unlink / rmdir），供断言「删了哪些、用什么原语」。
 */
function makeTreeSftp(tree) {
  const calls = []
  const dirs = new Set()
  for (const [p, node] of tree.entries()) if (node.dir) dirs.add(p)
  const sftp = {
    destroyed: false,
    calls,
    on: () => {},
    end() {},
    readdir(dir, cb) {
      if (!dirs.has(dir)) {
        setImmediate(() => cb(new Error('Not a directory: ' + dir), null))
        return
      }
      const entries = []
      for (const [p, node] of tree.entries()) {
        const idx = p.lastIndexOf('/')
        const parent = idx <= 0 ? '/' : p.slice(0, idx)
        if (parent !== dir) continue
        const filename = p.slice(idx + 1)
        const isDir = Boolean(node.dir)
        entries.push({
          filename,
          attrs: {
            size: isDir ? 0 : Buffer.byteLength(node.content ?? ''),
            mtime: 1700000000,
            isDirectory: () => isDir && !node.linkTarget,
            isFile: () => !isDir && !node.linkTarget,
            isSymbolicLink: () => Boolean(node.linkTarget)
          }
        })
      }
      setImmediate(() => cb(null, entries))
    },
    // stat 会**跟随**符号链接（与真实 SFTP 一致）：链接目标是什么类型就报什么类型。
    stat(p, cb) {
      const resolve = (path, depth = 0) => {
        const node = tree.get(path) ?? (dirs.has(path) ? { dir: true } : undefined)
        if (!node || depth > 8) return node
        if (node.linkTarget) return resolve(node.linkTarget, depth + 1)
        return node
      }
      const node = resolve(p)
      if (!node) {
        setImmediate(() => cb(new Error('No such file: ' + p), null))
        return
      }
      const isDir = Boolean(node.dir)
      setImmediate(() =>
        cb(null, {
          size: isDir ? 0 : Buffer.byteLength(node.content ?? ''),
          mtime: 1700000000,
          mode: isDir ? 0o040755 : 0o100644,
          isDirectory: () => isDir,
          isFile: () => !isDir,
          isSymbolicLink: () => false
        })
      )
    },
    realpath(p, cb) {
      setImmediate(() => cb(null, p))
    },
    lstat(p, cb) {
      // 不跟随链接：符号链接的 attrs.isSymbolicLink() 为 true，且不报成目录
      const node = tree.get(p) ?? (dirs.has(p) ? { dir: true } : undefined)
      if (!node) {
        setImmediate(() => cb(new Error('No such file: ' + p), null))
        return
      }
      const isLink = Boolean(node.linkTarget)
      const isDir = Boolean(node.dir) && !isLink
      setImmediate(() =>
        cb(null, {
          size: isDir ? 0 : Buffer.byteLength(node.content ?? ''),
          mtime: 1700000000,
          mode: isDir ? 0o040755 : isLink ? 0o120777 : 0o100644,
          isDirectory: () => isDir,
          isFile: () => !isDir && !isLink,
          isSymbolicLink: () => isLink
        })
      )
    },
    mkdir(p, cb) {
      dirs.add(p)
      tree.set(p, { dir: true })
      setImmediate(() => cb(null))
    },
    unlink(p, cb) {
      calls.push({ op: 'unlink', path: p })
      tree.delete(p)
      setImmediate(() => cb(null))
    },
    rmdir(p, cb) {
      calls.push({ op: 'rmdir', path: p })
      dirs.delete(p)
      tree.delete(p)
      setImmediate(() => cb(null))
    },
    writeFile(p, data, options, cb) {
      tree.set(p, { content: String(data) })
      setImmediate(() => cb(null))
    },
    ext_openssh_rename(oldPath, newPath, cb) {
      const node = tree.get(oldPath)
      tree.delete(oldPath)
      if (node) tree.set(newPath, node)
      setImmediate(() => cb(null))
    },
    createReadStream(p) {
      const handlers = new Map()
      const stream = {
        on: (event, listener) => handlers.set(event, listener),
        destroy: () => {},
        emitData: (d) => handlers.get('data')?.(d),
        emitEnd: () => handlers.get('end')?.()
      }
      setImmediate(() => {
        stream.emitData(Buffer.from(tree.get(p)?.content ?? '', 'utf-8'))
        stream.emitEnd()
      })
      return stream
    }
  }
  return { sftp, calls, tree }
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

  // 夹具路径用 /home/demo（不用 /Users/demo）：避免未来隐私扫描把 macOS 家目录当成本机路径误报
  const ANCHOR = '/home/demo/.mir/remote-projects/abc123'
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
  console.log('\n[P2] 锚点目录命名 + poolKey / SSH 别名派生')
  const remoteProjectMod = require(bundle(join(root, 'src/shared/remoteProject.ts'), join(work, 'remoteProject.cjs')))
  const { remotePoolKey, remoteAliasFor, normalizeRemoteBinding } = remoteProjectMod
  const anchorMod = require(bundle(join(root, 'src/main/remote/anchor.ts'), join(work, 'anchor.cjs')))
  const { anchorDirName, anchorDirPath, sshAliasFor } = anchorMod
  const KEY_A = remotePoolKey({ host: 'ide.example.com', port: 2222, user: 'root', remotePath: '/root/projects/demo' })
  const nameA = anchorDirName(KEY_A)
  check('P2-1 哈希稳定（同输入同输出）', nameA === anchorDirName(KEY_A), nameA)
  check('P2-2 长度 20 且是十六进制', nameA.length === 20 && /^[0-9a-f]{20}$/.test(nameA), nameA)
  check(
    'P2-3 不同 remotePath 不冲突（嵌套前缀）',
    anchorDirName({ host: 'ide.example.com', port: 2222, user: 'root', remotePath: '/root/projects/a' }) !==
      anchorDirName({ host: 'ide.example.com', port: 2222, user: 'root', remotePath: '/root/projects/ab' })
  )
  check(
    'P2-4 不同 host / port / user 不冲突',
    anchorDirName({ host: 'a.example.com', port: 22, user: 'root', remotePath: '/p' }) !==
      anchorDirName({ host: 'b.example.com', port: 22, user: 'root', remotePath: '/p' }) &&
      anchorDirName({ host: 'a.example.com', port: 22, user: 'root', remotePath: '/p' }) !==
        anchorDirName({ host: 'a.example.com', port: 2222, user: 'root', remotePath: '/p' }) &&
      anchorDirName({ host: 'a.example.com', port: 22, user: 'root', remotePath: '/p' }) !==
        anchorDirName({ host: 'a.example.com', port: 22, user: 'admin', remotePath: '/p' })
  )
  const anchorPath = anchorDirPath(KEY_A, '/fake/home')
  check(
    'P2-5 锚点落在 .mir/remote-projects 下（受保护后缀）',
    anchorPath === '/fake/home/.mir/remote-projects/' + nameA,
    anchorPath
  )
  const resourcesSrc = readFileSync(join(root, 'src/shared/resources.ts'), 'utf8')
  check("P2-6 CLEAN_PROTECTED_SUFFIXES 仍含 '.mir/remote-projects'", resourcesSrc.includes("'.mir/remote-projects'"))
  check(
    'P2-7 poolKey = host:port:user:remotePath',
    KEY_A === 'ide.example.com:2222:root:/root/projects/demo',
    KEY_A
  )
  check(
    'P2-8 ssh 别名由 poolKey 派生且幂等（同输入同别名）',
    remoteAliasFor({ host: 'ide.example.com', port: 2222, user: 'root', remotePath: '/root/projects/demo' }) ===
      remoteAliasFor({ host: 'ide.example.com', port: 2222, user: 'root', remotePath: '/root/projects/demo' }) &&
      /^mir-remote-ide\.example\.com-[0-9a-f]{8}$/.test(sshAliasFor({ host: 'ide.example.com', port: 2222, user: 'root', remotePath: '/root/projects/demo' })),
    sshAliasFor({ host: 'ide.example.com', port: 2222, user: 'root', remotePath: '/root/projects/demo' })
  )
  check(
    'P2-9 不同 remotePath 的 ssh 别名不同',
    remoteAliasFor({ host: 'ide.example.com', port: 2222, user: 'root', remotePath: '/root/projects/a' }) !==
      remoteAliasFor({ host: 'ide.example.com', port: 2222, user: 'root', remotePath: '/root/projects/ab' })
  )
  // 老结构（没有 poolKey，来源字段是历史字段名）：归一化后必须现算出 poolKey，
  // 并把来源字段收拢进中性 source；归一化逻辑不依赖这些字段的取值。
  {
    const legacyRaw = {
      kind: 'legacy',
      targetId: 'legacy-target-1',
      env: 'prod',
      host: 'ide.example.com',
      port: 2222,
      user: 'root',
      alias: 'old-alias',
      remotePath: '/root/projects/demo',
      anchorPath: '/fake/home/.mir/remote-projects/aaaa'
    }
    const normalized = normalizeRemoteBinding(legacyRaw)
    check(
      'P2-10 老结构缺 poolKey 时按 host:port:user:remotePath 现算',
      normalized.poolKey === 'ide.example.com:2222:root:/root/projects/demo',
      normalized.poolKey
    )
    check(
      'P2-11 老结构的来源字段收拢进中性 source（id/env/label）',
      normalized.source?.id === 'legacy-target-1' && normalized.source?.env === 'prod' && normalized.source?.label === 'legacy',
      JSON.stringify(normalized.source)
    )
    check(
      'P2-12 归一化结果顶层不再带历史来源字段',
      !('targetId' in normalized) && !('kind' in normalized) && !('env' in normalized),
      JSON.stringify(Object.keys(normalized))
    )
    const already = normalizeRemoteBinding({
      host: 'ide.example.com',
      port: 2222,
      user: 'root',
      alias: 'mir-remote-ide.example.com-12345678',
      remotePath: '/root/projects/demo',
      anchorPath: '/fake/home/.mir/remote-projects/aaaa',
      poolKey: 'custom-key'
    })
    check('P2-13 已有 poolKey 时原样保留（幂等）', already.poolKey === 'custom-key', already.poolKey)
    check('P2-14 无来源字段时不带 source', already.source === undefined, JSON.stringify(already.source))
  }

  /* ============================ P3: SSH 连接池 ============================ */
  console.log('\n[P3] RemoteSshPool（注入假 ClientClass）')
  const poolMod = require(bundle(join(root, 'src/main/remote/sshPool.ts'), join(work, 'sshPool.cjs')))
  const { RemoteSshPool, MemoryHostKeyStore, shellQuote } = poolMod

  const hostKey1 = Buffer.from('host-key-v1')
  const hostKey2 = Buffer.from('host-key-v2')
  const BASE_KEY_INPUT = {
    host: 'ide.example.com',
    port: 2222,
    user: 'root',
    remotePath: '/root/projects/demo'
  }
  const baseBinding = {
    host: 'ide.example.com',
    port: 2222,
    user: 'root',
    alias: remoteAliasFor(BASE_KEY_INPUT),
    remotePath: '/root/projects/demo',
    anchorPath: '/fake/home/.mir/remote-projects/aaaa',
    poolKey: remotePoolKey(BASE_KEY_INPUT)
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
    check('P3-1 首次连接未进入连接池', pool.has(baseBinding.poolKey) === false)
    check('P3-1 已拨号一次（hostVerifier 确实跑了）', created.length === 1)

    // 带用户确认的指纹重连 → 通过并写回
    const second = await pool.connect(baseBinding, { acceptFingerprint: first.hostKey.fingerprint })
    check('P3-2 带 acceptFingerprint 重连成功', second.ok === true, JSON.stringify(second))
    check('P3-2 指纹已写回存储', store.read('ide.example.com:2222') === first.hostKey.fingerprint)
    check('P3-2 连接进入池', pool.has(baseBinding.poolKey) === true)
    check('P3-2 require 能取到连接', Boolean(pool.require(baseBinding.poolKey)))

    // 连接参数（keepalive / readyTimeout / tryKeyboard）
    const cfg = created[created.length - 1].config
    check(
      'P3-3 连接参数：readyTimeout=0（关掉 ssh2 自带总超时，改两级自管 deadline）/ keepaliveInterval=15000 / keepaliveCountMax=3 / tryKeyboard',
      cfg.readyTimeout === 0 && cfg.keepaliveInterval === 15000 && cfg.keepaliveCountMax === 3 && cfg.tryKeyboard === true,
      JSON.stringify({ readyTimeout: cfg.readyTimeout, keepaliveInterval: cfg.keepaliveInterval, keepaliveCountMax: cfg.keepaliveCountMax, tryKeyboard: cfg.tryKeyboard })
    )

    // transport 未变 → 复用同一条连接（不重新拨号）
    const dialsBefore = created.length
    const third = await pool.connect(baseBinding)
    check('P3-4 transport 未变时复用连接（不重新拨号）', third.ok === true && created.length === dialsBefore, String(created.length))

    // ping
    const pong = await pool.ping(baseBinding.poolKey)
    check('P3-5 ping 走 exec 探测并返回 true', pong === true && created[created.length - 1].execCount >= 1)

    // list / status
    check('P3-6 list 返回已连接条目', pool.list().length === 1 && pool.list()[0].poolKey === baseBinding.poolKey)
    check('P3-7 status 反映 connected', pool.status(baseBinding.poolKey, baseBinding).connected === true)

    // disconnect
    pool.disconnect(baseBinding.poolKey)
    check('P3-8 disconnect 后池清空、client 被销毁', pool.has(baseBinding.poolKey) === false && created[created.length - 1].destroyed === true)
    check('P3-9 disconnect 后 ping 返回 false', (await pool.ping(baseBinding.poolKey)) === false)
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
      const state = pool.recoveryState(baseBinding.poolKey)
      if (state && state.phase === 'failed') break
    }
    const state = pool.recoveryState(baseBinding.poolKey)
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
    pool.disconnect(baseBinding.poolKey)
    // destroy() 会 emit('close')（真实 ssh2 就是这样的语义）：所以这条断言不是恒真——
    // 只要 close 监听器里丢了 `!expected` 守卫，recover() 会立刻重新拨号。
    await new Promise((r) => setTimeout(r, 30))
    check('P3-14 主动断开不触发自动重连（destroy 会 emit close）', created.length === before, String(created.length))
    // 更严的一条：主动断开后根本不应该产生任何恢复记录（recover() 一次也没跑）。
    // 一旦 close 监听器里丢了 `!expected` 守卫，supervisor.run 会立刻建记录，这里就变红。
    check(
      'P3-14 主动断开后未创建任何恢复记录',
      pool.recoveryState(baseBinding.poolKey) === undefined,
      JSON.stringify(pool.recoveryState(baseBinding.poolKey))
    )
    pool.disposeAll()
  }

  // SFTP 子系统缓存复用（不是每次新建）
  {
    const { FakeClient, created } = makeFakeClient(hostKey1)
    const store = new MemoryHostKeyStore()
    store.write('ide.example.com:2222', 'SHA256:x')
    const pool = new RemoteSshPool({ ClientClass: FakeClient, hostKeys: store, writeSshConfig: false })
    await pool.connect(baseBinding, { autoRotateHostKey: true })
    const client = created[created.length - 1]
    const first = await pool.sftp(baseBinding.poolKey)
    const second = await pool.sftp(baseBinding.poolKey)
    check('P3-21 连续两次 sftp() 复用同一子系统', first === second && client.sftpCount === 1, String(client.sftpCount))
    // 并发：同时发起两次，也必须只创建一次（走 entry.sftpPromise 合并）。
    const [c1, c2] = await Promise.all([pool.sftp(baseBinding.poolKey), pool.sftp(baseBinding.poolKey)])
    check('P3-22 并发 sftp() 也只创建一次（sftpPromise 合并）', c1 === c2 && client.sftpCount === 1, String(client.sftpCount))
    // 新建一条连接（不复用）时计数从 0 重新开始，证明计数确实在数。
    pool.disposeAll()
    const second2 = makeFakeClient(hostKey1)
    const store2 = new MemoryHostKeyStore()
    store2.write('ide.example.com:2222', 'SHA256:x')
    const pool2 = new RemoteSshPool({ ClientClass: second2.FakeClient, hostKeys: store2, writeSshConfig: false })
    await pool2.connect(baseBinding, { autoRotateHostKey: true })
    const c3 = second2.created[second2.created.length - 1]
    await pool2.sftp(baseBinding.poolKey)
    check('P3-23 新连接上的 sftp() 只创建一次', c3.sftpCount === 1, String(c3.sftpCount))
    pool2.disposeAll()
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
    // 抖动：不能是固定值（否则多个项目同时重连会形成尖峰）
    const samples = [0, 0.25, 0.75, 1].map((r) => backoffDelay(0, () => r))
    check(
      'P3-20 backoffDelay 带 ±20% 抖动（结果不全相等且在 [800,1200] 内）',
      new Set(samples).size > 1 && samples.every((v) => v >= 800 && v <= 1200),
      JSON.stringify(samples)
    )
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

  /* ==================== P8: 递归删目录 + assertDirectory ==================== */
  console.log('\n[P8] remove/removeDirectory 递归删目录 + assertDirectory 校验')
  {
    // 先测 assertDirectory：存在且是目录 → 不报错；不存在 / 是文件 → 报错
    const okTree = new Map([['/root/projects/demo', { dir: true }]])
    const okSftp = makeTreeSftp(okTree)
    const okPool = { sftp: async () => okSftp.sftp, require: () => ({ client: {} }) }
    const okRfs = new RemoteFileSystem(okPool)
    let dirErr = null
    try {
      await okRfs.assertDirectory('t1', '/root/projects/demo')
    } catch (e) {
      dirErr = e
    }
    check('P8-1 assertDirectory 接受存在的目录', dirErr === null, String(dirErr))

    const missingPool = {
      sftp: async () => makeTreeSftp(new Map()).sftp,
      require: () => ({ client: {} })
    }
    let missingErr = null
    try {
      await new RemoteFileSystem(missingPool).assertDirectory('t1', '/root/projects/nope')
    } catch (e) {
      missingErr = e
    }
    check('P8-2 assertDirectory 对不存在的路径报错', Boolean(missingErr), String(missingErr))

    const fileTree = new Map([['/root/projects/demo', { content: 'x' }]])
    let notDirErr = null
    try {
      await new RemoteFileSystem({
        sftp: async () => makeTreeSftp(fileTree).sftp,
        require: () => ({ client: {} })
      }).assertDirectory('t1', '/root/projects/demo')
    } catch (e) {
      notDirErr = e
    }
    check(
      'P8-3 assertDirectory 对普通文件报错（FS_NOT_DIRECTORY）',
      notDirErr?.code === 'FS_NOT_DIRECTORY',
      String(notDirErr?.code)
    )

    // 递归删目录：a/{b.txt, sub/{c.txt}} 必须后序删完，且全部走 SFTP 原语（不拼 shell）
    const tree = new Map([
      ['/root/projects/demo', { dir: true }],
      ['/root/projects/demo/a', { dir: true }],
      ['/root/projects/demo/a/b.txt', { content: 'b' }],
      ['/root/projects/demo/a/sub', { dir: true }],
      ['/root/projects/demo/a/sub/c.txt', { content: 'c' }]
    ])
    const { sftp, calls } = makeTreeSftp(tree)
    const rfs2 = new RemoteFileSystem({
      sftp: async () => sftp,
      require: () => ({ client: {} })
    })
    await rfs2.remove('t1', '/root/projects/demo/a')
    check(
      'P8-4 remove() 对目录递归删完（子项 + 目录本身全没了）',
      !tree.has('/root/projects/demo/a') &&
        !tree.has('/root/projects/demo/a/b.txt') &&
        !tree.has('/root/projects/demo/a/sub') &&
        !tree.has('/root/projects/demo/a/sub/c.txt'),
      JSON.stringify([...tree.keys()])
    )
    check(
      'P8-5 递归删只走 SFTP 原语（unlink 文件 + rmdir 目录，不拼 shell 命令）',
      calls.every((c) => c.op === 'unlink' || c.op === 'rmdir') &&
        calls.some((c) => c.op === 'unlink' && c.path.endsWith('b.txt')) &&
        calls.some((c) => c.op === 'rmdir' && c.path === '/root/projects/demo/a'),
      JSON.stringify(calls)
    )
    check(
      'P8-6 递归删后序（子项先于父目录）',
      calls.findIndex((c) => c.path === '/root/projects/demo/a/b.txt') <
        calls.findIndex((c) => c.op === 'rmdir' && c.path === '/root/projects/demo/a'),
      JSON.stringify(calls.map((c) => c.op + ':' + c.path))
    )
    check('P8-7 父目录保留（只删目标子树）', tree.has('/root/projects/demo'))

    // 删文件走 unlink（原有行为不变）
    const fTree = new Map([
      ['/root/projects/demo', { dir: true }],
      ['/root/projects/demo/f.txt', { content: 'f' }]
    ])
    const fFake = makeTreeSftp(fTree)
    await new RemoteFileSystem({
      sftp: async () => fFake.sftp,
      require: () => ({ client: {} })
    }).remove('t1', '/root/projects/demo/f.txt')
    check(
      'P8-8 remove() 对普通文件走 unlink',
      !fTree.has('/root/projects/demo/f.txt') && fFake.calls.length === 1 && fFake.calls[0].op === 'unlink',
      JSON.stringify(fFake.calls)
    )

    // 拒绝删远程根目录（避免一次误调用把容器删空）
    let rootErr = null
    try {
      await new RemoteFileSystem({
        sftp: async () => sftp,
        require: () => ({ client: {} })
      }).removeDirectory('t1', '/')
    } catch (e) {
      rootErr = e
    }
    check('P8-9 removeDirectory 拒绝删除 /（FS_INVALID_PATH）', rootErr?.code === 'FS_INVALID_PATH', String(rootErr?.code))

    // 符号链接不跟随：只 unlink 链接本身，不递归进去
    const symTree = new Map([
      ['/root/projects/demo', { dir: true }],
      ['/root/projects/demo/link', { dir: true, linkTarget: '/root/projects/demo' }]
    ])
    const symFake = makeTreeSftp(symTree)
    await new RemoteFileSystem({
      sftp: async () => symFake.sftp,
      require: () => ({ client: {} })
    }).removeDirectory('t1', '/root/projects/demo')
    check(
      'P8-10 符号链接不跟随（只 unlink 链接本身）',
      symFake.calls.some((c) => c.op === 'unlink' && c.path === '/root/projects/demo/link') &&
        !symFake.calls.some((c) => c.op === 'rmdir' && c.path === '/root/projects/demo/link'),
      JSON.stringify(symFake.calls)
    )

    // remove() 的目标本身是指向目录的符号链接：只能 unlink 链接，不能递归进去删目标
    const symTopTree = new Map([
      ['/root/projects/demo', { dir: true }],
      ['/root/projects/demo/real', { dir: true }],
      ['/root/projects/demo/real/keep.txt', { content: 'keep' }],
      ['/root/projects/demo/link', { dir: true, linkTarget: '/root/projects/demo/real' }]
    ])
    const symTopFake = makeTreeSftp(symTopTree)
    await new RemoteFileSystem({
      sftp: async () => symTopFake.sftp,
      require: () => ({ client: {} })
    }).remove('t1', '/root/projects/demo/link')
    check(
      'P8-11 remove() 目标本身是符号链接时只 unlink 链接（不删链接目标）',
      symTopFake.calls.length === 1 &&
        symTopFake.calls[0].op === 'unlink' &&
        symTopFake.calls[0].path === '/root/projects/demo/link' &&
        symTopTree.has('/root/projects/demo/real/keep.txt'),
      JSON.stringify(symTopFake.calls)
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
    'Host mir-remote-ide.example.com-20801122',
    '  HostName old.example.com',
    '  User old',
    '',
    'Match exec "true"',
    '  ForwardAgent no'
  ].join('\n') + '\n'
  const updated = updateSSHConfigText(
    original,
    { alias: 'mir-remote-ide.example.com-20801122', host: 'new.example.com', port: 2222, user: 'root' },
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
  check('P6-2 幂等：重复写两次结果相同', updateSSHConfigText(updated, { alias: 'mir-remote-ide.example.com-20801122', host: 'new.example.com', port: 2222, user: 'root' }, '/fake/key') === updated)
  // 无 keyPath → 不能写 IdentityFile / IdentitiesOnly（写死一个不存在的密钥路径会让本地 `ssh <alias>` 直接认证失败）
  {
    const noKey = updateSSHConfigText(
      original,
      { alias: 'mir-remote-ide.example.com-20801122', host: 'new.example.com', port: 2222, user: 'root' },
      ''
    )
    check(
      'P6-2b 无 keyPath 时不写 IdentityFile / IdentitiesOnly',
      !noKey.includes('IdentityFile') && !noKey.includes('IdentitiesOnly'),
      noKey.split('\n').filter((l) => l.includes('Identity') || l.includes('Identities')).join('|')
    )
    check('P6-2c 有 keyPath 时才写 IdentityFile / IdentitiesOnly', updated.includes('IdentityFile') && updated.includes('IdentitiesOnly'))
    check('P6-2d 两种情形都保留 ForwardAgent yes', noKey.includes('ForwardAgent yes') && updated.includes('ForwardAgent yes'))
  }
  check('P6-3 多别名 Host 段不被当作自己拥有', updateSSHConfigText('Host a b\n  HostName x\n', { alias: 'a', host: 'h', port: 22, user: 'u' }, '/k').includes('Host a b'))
  check('P6-4 removeSSHConfigStanza 只删自己的段', !removeSSHConfigStanza(original, 'mir-remote-ide.example.com-20801122').includes('Host mir-remote-ide.example.com-20801122') && removeSSHConfigStanza(original, 'mir-remote-ide.example.com-20801122').includes('Host myserver'))
  {
    const home = join(work, 'home-ssh')
    mkdirSync(join(home, '.ssh'), { recursive: true })
    writeFileSync(join(home, '.ssh', 'config'), original, 'utf8')
    const written = await configureSSH({ alias: 'mir-remote-h.example.com-00000000', host: 'h.example.com', port: 22, user: 'root' }, '/k', home)
    check('P6-5 configureSSH 写入成功且是 ~/.ssh/config', written === join(home, '.ssh', 'config') && existsSync(written))
    const text = readFileSync(written, 'utf8')
    check('P6-5 configureSSH 追加新 Host 段且保留原内容', text.includes('Host mir-remote-h.example.com-00000000') && text.includes('# my own config'))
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
    const channel = await pool.shell(baseBinding.poolKey, "/root/proj dir/x", 100, 30)
    const cmd = created[created.length - 1].shellCommands[0][0]
    check('P7-1 shell 通道立刻 cd 到远程根（单引号转义）', cmd === "cd -- '/root/proj dir/x'\r", JSON.stringify(cmd))

    // 内嵌单引号是真正的注入面：`'` 必须变成 `'\''`（闭合 → 转义单引号 → 重新打开），
    // 否则 `'/root/a'; rm -rf / #'` 里的 `;` 会被远端 shell 当成命令分隔符执行。
    check(
      'P7-1b shellQuote 内嵌单引号注入面（`\'` → `\'\\\'\'`）',
      shellQuote("/root/a'; rm -rf / #") === "'/root/a'\\''; rm -rf / #'",
      shellQuote("/root/a'; rm -rf / #")
    )
    check(
      'P7-1c shellQuote 含单引号路径经 cd 也保持转义',
      shellQuote('/root/it\'s') === "'/root/it'\\''s'",
      shellQuote('/root/it\'s')
    )
    check('P7-1d shellQuote 空串 → 空单引号对', shellQuote('') === "''", shellQuote(''))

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
      poolKey: baseBinding.poolKey,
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

  /* ==================== P9: 锚点自描述 + 旧数据兼容 ==================== */
  console.log('\n[P9] 锚点自描述（.mir/remote.json）+ 旧锚点迁移')
  const anchorShared = require(bundle(join(root, 'src/shared/remoteAnchor.ts'), join(work, 'remoteAnchor.cjs')))
  const {
    REMOTE_ANCHOR_DESCRIPTOR_REL,
    parseAnchorDescriptor,
    parseAnchorRulesBinding,
    isAnchorOnlyDir,
    anchorDescriptorText
  } = anchorShared
  const migrationMod = require(
    bundle(join(root, 'src/main/remote/anchorMigration.ts'), join(work, 'anchorMigration.cjs'))
  )
  const { migrateAnchorProjects, resolveAnchorBinding, findAnchorBindingInProjects } = migrationMod

  check(
    'P9-0 描述文件路径固定为 .mir/remote.json（中性相对路径）',
    REMOTE_ANCHOR_DESCRIPTOR_REL === '.mir/remote.json',
    REMOTE_ANCHOR_DESCRIPTOR_REL
  )

  // --- 1) parseAnchorDescriptor 正反例 ---
  {
    const good = JSON.stringify({
      version: 1,
      host: 'box.example.com',
      port: 2222,
      user: 'root',
      remotePath: '/root/projects/demo',
      keyPath: '/fake/home/.ssh/id_demo'
    })
    const okParsed = parseAnchorDescriptor(good)
    check(
      'P9-1a 合法描述文件解析成功（四必填 + 可选 keyPath）',
      okParsed?.host === 'box.example.com' &&
        okParsed?.port === 2222 &&
        okParsed?.user === 'root' &&
        okParsed?.remotePath === '/root/projects/demo' &&
        okParsed?.keyPath === '/fake/home/.ssh/id_demo',
      JSON.stringify(okParsed)
    )
    check(
      'P9-1b 缺字段（无 host / 无 remotePath）一律拒绝',
      parseAnchorDescriptor(JSON.stringify({ port: 22, user: 'root', remotePath: '/p' })) === null &&
        parseAnchorDescriptor(JSON.stringify({ host: 'h.example.com', port: 22, user: 'root' })) === null
    )
    check(
      'P9-1c 非法 host 一律拒绝',
      parseAnchorDescriptor(JSON.stringify({ host: 'bad host!', port: 22, user: 'root', remotePath: '/p' })) ===
        null,
      JSON.stringify(parseAnchorDescriptor(JSON.stringify({ host: 'bad host!', port: 22, user: 'root', remotePath: '/p' })))
    )
    check(
      'P9-1d 端口越界 / 非整数一律拒绝',
      parseAnchorDescriptor(JSON.stringify({ host: 'h.example.com', port: 0, user: 'root', remotePath: '/p' })) ===
        null &&
        parseAnchorDescriptor(
          JSON.stringify({ host: 'h.example.com', port: 70000, user: 'root', remotePath: '/p' })
        ) === null &&
        parseAnchorDescriptor(
          JSON.stringify({ host: 'h.example.com', port: 22.5, user: 'root', remotePath: '/p' })
        ) === null
    )
    check(
      'P9-1e remotePath 非绝对路径 / 空 user 一律拒绝',
      parseAnchorDescriptor(JSON.stringify({ host: 'h.example.com', port: 22, user: 'root', remotePath: 'root/p' })) ===
        null &&
        parseAnchorDescriptor(JSON.stringify({ host: 'h.example.com', port: 22, user: '', remotePath: '/p' })) === null
    )
    check(
      'P9-1f 非 JSON / 空串一律拒绝（不抛错）',
      parseAnchorDescriptor('not json') === null && parseAnchorDescriptor('') === null
    )
    // 生成的描述文本必须能被自己解析回去（往返一致）
    check(
      'P9-1g anchorDescriptorText 往返一致',
      parseAnchorDescriptor(anchorDescriptorText(okParsed))?.remotePath === '/root/projects/demo' &&
        parseAnchorDescriptor(anchorDescriptorText(okParsed))?.port === 2222
    )
  }

  // --- 2) parseAnchorRulesBinding：老标签 / 新标签 / 只命中一行 ---
  {
    const oldText = [
      '# 项目约定',
      '',
      '- **远程容器工作目录**：`/root/projects/demo`',
      '- **连接主机**：`root@box.example.com:2222`'
    ].join('\n')
    const oldParsed = parseAnchorRulesBinding(oldText)
    check(
      'P9-2a 老标签（连接主机 + 远程容器工作目录）解析成功',
      oldParsed?.host === 'box.example.com' &&
        oldParsed?.port === 2222 &&
        oldParsed?.user === 'root' &&
        oldParsed?.remotePath === '/root/projects/demo',
      JSON.stringify(oldParsed)
    )
    const newText = [
      '- **远程主机**：`root@box.example.com:2222`',
      '- **远程根目录**：`/root/projects/demo2`'
    ].join('\n')
    const newParsed = parseAnchorRulesBinding(newText)
    check(
      'P9-2b 新标签（远程主机 + 远程根目录）解析成功',
      newParsed?.host === 'box.example.com' && newParsed?.remotePath === '/root/projects/demo2',
      JSON.stringify(newParsed)
    )
    check(
      'P9-2c 只命中一行 → null（绝不半认）',
      parseAnchorRulesBinding('- **连接主机**：`root@box.example.com:2222`') === null &&
        parseAnchorRulesBinding('- **远程容器工作目录**：`/root/projects/demo`') === null
    )
    check(
      'P9-2d 标签内容非法（host 非法 / 端口越界）→ null',
      parseAnchorRulesBinding(
        '- **连接主机**：`root@bad host:2222`\n- **远程容器工作目录**：`/root/projects/demo`'
      ) === null &&
        parseAnchorRulesBinding(
          '- **连接主机**：`root@box.example.com:99999`\n- **远程容器工作目录**：`/root/projects/demo`'
        ) === null
    )
    // 解析产物只能是中性连接字段（结构式断言：多出任何来源字段都算失败）
    check(
      'P9-2e 解析产物只含中性连接字段（host/port/user/remotePath）',
      Object.keys(oldParsed).sort().join(',') === 'host,port,remotePath,user',
      Object.keys(oldParsed).sort().join(',')
    )
  }

  // --- 3) 结构闸 ---
  {
    check('P9-3a 空目录 / 只有 .mir → 是锚点', isAnchorOnlyDir([]) === true && isAnchorOnlyDir(['.mir']) === true)
    check('P9-3b .DS_Store 忽略后仍只有 .mir → 是锚点', isAnchorOnlyDir(['.mir', '.DS_Store']) === true)
    check(
      'P9-3c 含源码 / 别的目录 → 不是锚点（真本地项目绝不被误判）',
      isAnchorOnlyDir(['.mir', 'src']) === false &&
        isAnchorOnlyDir(['src']) === false &&
        isAnchorOnlyDir(['.git']) === false
    )
  }

  // --- 4) 迁移：产物含派生 poolKey / 结构闸 / 同 poolKey 去重 / 幂等 ---
  const anchorHome = join(work, 'anchor-home')
  mkdirSync(join(anchorHome, '.ssh'), { recursive: true })
  const fakeIdentity = join(anchorHome, '.ssh', 'id_demo')
  writeFileSync(
    join(anchorHome, '.ssh', 'config'),
    [
      '# my config',
      'Host my-box',
      '  HostName box.example.com',
      '  Port 2222',
      '  User root',
      '  IdentityFile ~/.ssh/id_demo',
      ''
    ].join('\n'),
    'utf8'
  )
  const anchorOld = join(work, 'anchors', 'old-a')
  mkdirSync(join(anchorOld, '.mir'), { recursive: true })
  writeFileSync(
    join(anchorOld, '.mir', 'rules.md'),
    [
      '# 项目约定',
      '',
      '- **远程容器工作目录**：`/root/projects/demo`',
      '- **连接主机**：`root@box.example.com:2222`'
    ].join('\n'),
    'utf8'
  )
  const anchorNew = join(work, 'anchors', 'new-b')
  mkdirSync(join(anchorNew, '.mir'), { recursive: true })
  writeFileSync(
    join(anchorNew, '.mir', 'remote.json'),
    anchorDescriptorText({
      host: 'box.example.com',
      port: 2222,
      user: 'root',
      remotePath: '/root/projects/demo2'
    }),
    'utf8'
  )
  const anchorLocal = join(work, 'anchors', 'local-c')
  mkdirSync(join(anchorLocal, '.mir'), { recursive: true })
  mkdirSync(join(anchorLocal, 'src'), { recursive: true })
  writeFileSync(join(anchorLocal, '.mir', 'rules.md'), readFileSync(join(anchorOld, '.mir', 'rules.md'), 'utf8'), 'utf8')
  const anchorDup = join(work, 'anchors', 'dup-d')
  mkdirSync(join(anchorDup, '.mir'), { recursive: true })
  writeFileSync(
    join(anchorDup, '.mir', 'rules.md'),
    readFileSync(join(anchorOld, '.mir', 'rules.md'), 'utf8'),
    'utf8'
  )

  {
    const state = {
      projects: [
        { id: 'p-old', name: 'demo', path: anchorOld },
        { id: 'p-new', name: 'demo2', path: anchorNew },
        { id: 'p-local', name: 'local-c', path: anchorLocal },
        { id: 'p-dup', name: 'dup-d', path: anchorDup },
        { id: 'p-ws', name: 'workspace', path: anchorLocal, virtual: true }
      ]
    }
    const store = {
      read: () => state.projects,
      write: (next) => {
        state.projects = next
      }
    }
    const first = migrateAnchorProjects(anchorHome, store)
    const migratedOld = state.projects.find((p) => p.id === 'p-old')
    check(
      'P9-4a 旧锚点项目补回 remote，且 poolKey / alias 由 normalizeRemoteBinding 派生',
      migratedOld?.remote?.poolKey === 'box.example.com:2222:root:/root/projects/demo' &&
        /^mir-remote-box\.example\.com-[0-9a-f]{8}$/.test(String(migratedOld?.remote?.alias)) &&
        migratedOld?.remote?.anchorPath === anchorOld,
      JSON.stringify(migratedOld?.remote)
    )
    check(
      'P9-4a2 描述文件项目（.mir/remote.json）同样迁移成功',
      state.projects.find((p) => p.id === 'p-new')?.remote?.poolKey ===
        'box.example.com:2222:root:/root/projects/demo2'
    )
    check(
      'P9-4a3 ~/.ssh/config 命中时回填 keyPath（取不到则留空走 ssh-agent）',
      migratedOld?.remote?.keyPath === fakeIdentity,
      String(migratedOld?.remote?.keyPath)
    )
    check(
      'P9-4b 结构闸：目录里含源码的项目不迁移（skipped，且不写 remote）',
      first.migrated.includes(anchorOld) &&
        !first.migrated.includes(anchorLocal) &&
        first.skipped.includes(anchorLocal) &&
        state.projects.find((p) => p.id === 'p-local')?.remote === undefined,
      JSON.stringify({ migrated: first.migrated, skipped: first.skipped })
    )
    check(
      'P9-4c 同 poolKey 去重：第二个同键锚点被跳过',
      first.migrated.includes(anchorOld) &&
        !first.migrated.includes(anchorDup) &&
        first.skipped.includes(anchorDup),
      JSON.stringify(first)
    )
    check(
      'P9-4b2 虚拟项目不是锚点候选（不迁移也不进 skipped）',
      state.projects.find((p) => p.id === 'p-ws')?.remote === undefined
    )
    // 幂等：再跑一次，结果必须完全一致（migrated 为空，skipped 不变）
    const snapshot = JSON.stringify(state.projects)
    const second = migrateAnchorProjects(anchorHome, store)
    check(
      'P9-4d 迁移幂等（第二次跑 migrated 为空、skipped 一致、项目数据逐字节不变）',
      second.migrated.length === 0 &&
        JSON.stringify(second.skipped) === JSON.stringify(first.skipped) &&
        JSON.stringify(state.projects) === snapshot,
      JSON.stringify(second)
    )
    check(
      'P9-4d2 幂等重跑不会把已迁移项目记进 skipped',
      !second.skipped.includes(anchorOld) && !second.skipped.includes(anchorNew),
      JSON.stringify(second.skipped)
    )
  }

  // --- 5) 运行时兜底：store 里没有 remote 时按锚点目录自描述现算 ---
  {
    const projectsNoRemote = [
      { id: 'p-old', name: 'demo', path: anchorOld },
      { id: 'p-local', name: 'local-c', path: anchorLocal }
    ]
    const found = findAnchorBindingInProjects(projectsNoRemote, anchorOld, anchorHome)
    check(
      'P9-5a 运行时兜底：store 里无 remote 但锚点自描述 → 能返回绑定（poolKey 一致）',
      found?.poolKey === 'box.example.com:2222:root:/root/projects/demo' && found?.anchorPath === anchorOld,
      JSON.stringify(found)
    )
    check(
      'P9-5b 运行时兜底同样受结构闸约束（含源码的目录不认）',
      findAnchorBindingInProjects(projectsNoRemote, anchorLocal, anchorHome) === undefined
    )
    check(
      'P9-5c 反查用路径全等（嵌套前缀不误命中）',
      findAnchorBindingInProjects(projectsNoRemote, anchorOld + '/sub', anchorHome) === undefined
    )
    check(
      'P9-5d 已有 remote 的项目优先用持久化绑定（不走现算）',
      findAnchorBindingInProjects(
        [
          {
            id: 'p-old',
            path: anchorOld,
            remote: {
              host: 'cached.example.com',
              port: 22,
              user: 'root',
              remotePath: '/root/projects/cached',
              anchorPath: anchorOld,
              poolKey: 'cached.example.com:22:root:/root/projects/cached'
            }
          }
        ],
        anchorOld,
        anchorHome
      )?.poolKey === 'cached.example.com:22:root:/root/projects/cached'
    )
    check(
      'P9-5e 运行时兜底函数与迁移共用同一份 resolveAnchorBinding（不另写判定）',
      typeof resolveAnchorBinding === 'function' &&
        resolveAnchorBinding(anchorNew, anchorHome)?.remotePath === '/root/projects/demo2'
    )
    // 主进程接线：findRemoteBindingByAnchor 必须真的走这条兜底（否则迁移没跑到就还是降级）
    const ipcSrc = readFileSync(join(root, 'src/main/remote/projectIpc.ts'), 'utf8')
    check(
      'P9-5f findRemoteBindingByAnchor 接线到 findAnchorBindingInProjects',
      /findAnchorBindingInProjects\(raw,\s*anchorPath\)/.test(ipcSrc)
    )
    // 登记/连接时必须把描述文件写回锚点目录（让目录自描述）
    check(
      'P9-6 主进程在登记/连接时写回 .mir/remote.json（写失败不阻断）',
      ipcSrc.includes('persistAnchorDescriptor(anchorPath') &&
        ipcSrc.includes('persistAnchorDescriptor(binding.anchorPath') &&
        ipcSrc.includes('writeAnchorDescriptor')
    )
    // 启动时一次性迁移必须在建窗口之前
    const mainSrc = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
    const migrateAt = mainSrc.indexOf('migrateAnchorProjects(')
    const windowAt = mainSrc.indexOf('createWindow()', mainSrc.indexOf('app.whenReady'))
    check(
      'P9-7 主进程启动时（createWindow 之前）跑一次幂等迁移',
      migrateAt !== -1 && windowAt !== -1 && migrateAt < windowAt
    )
  }


  // --- 8) 渲染层锚点兜底解析（remote:resolve-anchor 的内核 + 接线） ---
  {
    const { resolveAnchorBindingOrNull } = migrationMod
    // 8a) store 里已有 remote：优先用持久化绑定（不走现算）
    const withRemote = [
      {
        id: 'p-old',
        path: anchorOld,
        remote: {
          host: 'cached.example.com',
          port: 22,
          user: 'root',
          remotePath: '/root/projects/cached',
          anchorPath: anchorOld,
          poolKey: 'cached.example.com:22:root:/root/projects/cached'
        }
      }
    ]
    check(
      'P9-8a 兜底解析优先用持久化 remote（不重算）',
      resolveAnchorBindingOrNull(withRemote, anchorOld, anchorHome)?.poolKey ===
        'cached.example.com:22:root:/root/projects/cached'
    )
    // 8b) 运行期登记的旧锚点（store 里无 remote）→ 按目录自描述现算
    const runtimeLegacy = [{ id: 'p-old', name: 'demo', path: anchorOld }]
    check(
      'P9-8b 运行期登记的旧锚点（store 无 remote）能现算出绑定',
      resolveAnchorBindingOrNull(runtimeLegacy, anchorOld, anchorHome)?.poolKey ===
        'box.example.com:2222:root:/root/projects/demo',
      JSON.stringify(resolveAnchorBindingOrNull(runtimeLegacy, anchorOld, anchorHome))
    )
    // 8c) 项目还没落盘（projects 为空）时同样能按目录自描述现算
    check(
      'P9-8c 项目还没落盘（projects 为空）也能现算',
      resolveAnchorBindingOrNull([], anchorNew, anchorHome)?.remotePath === '/root/projects/demo2'
    )
    // 8d) 结构闸不过 / 目录不存在 / 空入参 → null（调用方按本地项目处理）
    check(
      'P9-8d 含源码目录 / 不存在的目录 / 空路径一律返回 null',
      resolveAnchorBindingOrNull(runtimeLegacy, anchorLocal, anchorHome) === null &&
        resolveAnchorBindingOrNull(runtimeLegacy, join(work, 'no-such-anchor'), anchorHome) === null &&
        resolveAnchorBindingOrNull(runtimeLegacy, '', anchorHome) === null
    )
    check(
      'P9-8e 返回 null 而不是抛错（渲染层不会因为解析失败炸掉）',
      resolveAnchorBindingOrNull(null, anchorLocal, anchorHome) === null
    )

    // 接线：主进程 IPC → preload → env.d.ts → 渲染层 store → 三个消费方
    const ipcSrc2 = readFileSync(join(root, 'src/main/remote/projectIpc.ts'), 'utf8')
    check(
      'P9-8f 主进程注册 remote:resolve-anchor 并复用 resolveAnchorBindingOrNull',
      ipcSrc2.includes("ipcMain.handle('remote:resolve-anchor'") &&
        /resolveAnchorBindingOrNull\(raw,\s*String\(anchorPath/.test(ipcSrc2)
    )
    const preloadSrc = readFileSync(join(root, 'src/preload/index.ts'), 'utf8')
    const envSrc = readFileSync(join(root, 'src/renderer/env.d.ts'), 'utf8')
    check(
      'P9-8g preload 暴露 remoteResolveAnchor（invoke remote:resolve-anchor），env.d.ts 同步声明',
      /remoteResolveAnchor:\s*\(anchorPath: string\): Promise<RemoteProjectBinding \| null> =>\s*ipcRenderer\.invoke\('remote:resolve-anchor', anchorPath\)/.test(
        preloadSrc
      ) && envSrc.includes('remoteResolveAnchor')
    )
    const projectsSrc = readFileSync(join(root, 'src/renderer/src/stores/projects.ts'), 'utf8')
    check(
      'P9-8h 渲染层 store 的 ensureAnchorRemote 有负缓存（同一项目只解析一次）',
      projectsSrc.includes('const anchorResolveAttempted = new Set<string>()') &&
        projectsSrc.includes('if (anchorResolveAttempted.has(project.id)) return null') &&
        projectsSrc.includes('anchorResolveAttempted.add(project.id)')
    )
    check(
      'P9-8h2 解析成功后写回 store 的 project.remote 并持久化（后续判定走快路径）',
      projectsSrc.includes('target.remote = normalized') && /await persist\(\)/.test(projectsSrc)
    )
    check(
      'P9-8h3 ensureAnchorRemote 调 remoteResolveAnchor（不是自己算）',
      projectsSrc.includes('window.electronAPI.remoteResolveAnchor(project.path)')
    )
    const fileTreeSrc = readFileSync(join(root, 'src/renderer/src/composables/useFileTree.ts'), 'utf8')
    const terminalSrc = readFileSync(
      join(root, 'src/renderer/src/components/center/TerminalTab.vue'),
      'utf8'
    )
    const io = readFileSync(join(root, 'src/renderer/src/utils/remoteProjectIo.ts'), 'utf8')
    const loaderSrc = readFileSync(join(root, 'src/renderer/src/plugins/loader.ts'), 'utf8')
    check(
      'P9-8i 文件树 readDir 找不到 remote 时走 ensureAnchorRemote 兜底',
      fileTreeSrc.includes('projectStore.ensureAnchorRemote(project)')
    )
    check(
      'P9-8j 终端 remoteBindingForCwd 找不到 remote 时走 ensureAnchorRemote 兜底（不再是本地 pty）',
      terminalSrc.includes('await projectStore.ensureAnchorRemote(project)') &&
        terminalSrc.includes('await remoteBindingForCwd(cwd)')
    )
    check(
      'P9-8k findRemoteProject 找不到 remote 时触发一次解析（负缓存，不刷 IPC）',
      io.includes('useProjectStore().ensureAnchorRemote(pending)')
    )
    check(
      'P9-8l 插件 addAndActivate（运行期登记）立刻解析远程身份 → 不重启即生效',
      loaderSrc.includes('projectStore.ensureAnchorRemote(proj)')
    )
    check(
      'P9-8m 存量项目在 load() 末尾后台兜底解析（不阻塞首屏）',
      projectsSrc.includes('void resolveAnchorProjects()') &&
        projectsSrc.includes('async function resolveAnchorProjects()')
    )
    // remote:fs-stat 只吞 FS 语义错误：ssh2 的原生英文消息也必须算「连接类错误」上抛
    check(
      'P9-9 isConnectionError 覆盖 ssh2 原生英文消息（Not connected / Channel open failure）',
      /Not connected\|Channel open failure\|No response from server/.test(ipcSrc2),
      'projectIpc.ts 的 isConnectionError 正则'
    )
  }

  /* ==================== P10: 按需自动连接 + 并发去重 + 断开世代 ==================== */
  console.log('\n[P10] 按需自动连接（ensureConnected）+ 并发去重 + 断开世代')
  const { AUTO_CONNECT_COOLDOWN_MS } = poolMod
  check(
    'P10-0 自动连接冷却窗口常量为 30s（预算口径可见）',
    AUTO_CONNECT_COOLDOWN_MS === 30_000,
    String(AUTO_CONNECT_COOLDOWN_MS)
  )

  // 6) 并发去重：同 poolKey 两次并发 connect 只拨一次号
  {
    const { FakeClient, created } = makeFakeClient(hostKey1)
    const store = new MemoryHostKeyStore()
    const pool = new RemoteSshPool({ ClientClass: FakeClient, hostKeys: store, writeSshConfig: false })
    const [a, b] = await Promise.all([pool.connect(baseBinding), pool.connect(baseBinding)])
    check(
      'P10-1 并发去重：同 poolKey 两次并发 connect 只构造 1 个 Client（不双拨）',
      created.length === 1,
      String(created.length)
    )
    check(
      'P10-1b 并发两次拿到的是同一个结果（同一次握手的结论）',
      a.ok === false && b.ok === false && a.code === 'host-key-unknown' && b.code === 'host-key-unknown',
      JSON.stringify([a.code, b.code])
    )
    // 连上之后 ensureConnected 不该再拨号
    const dialsBefore = created.length
    const connected = await pool.connect(baseBinding, { acceptFingerprint: a.hostKey.fingerprint })
    check('P10-1c 带用户确认的指纹重连成功', connected.ok === true, JSON.stringify(connected))
    const ensured = await pool.ensureConnected(baseBinding)
    check(
      'P10-2 ensureConnected：已连接时直接返回，不拨号不重连',
      ensured.ok === true && ensured.dialed === false && created.length === dialsBefore + 1,
      JSON.stringify({ ok: ensured.ok, dialed: ensured.dialed, created: created.length })
    )
    pool.disposeAll()
  }

  // 7) 自动预算：首次自动尝试失败后，冷却窗口内不再拨号
  {
    const { FakeClient, created } = makeFakeClient(hostKey1)
    const store = new MemoryHostKeyStore()
    const pool = new RemoteSshPool({ ClientClass: FakeClient, hostKeys: store, writeSshConfig: false })
    const first = await pool.ensureConnected(baseBinding)
    check(
      'P10-3a 首次按需自动连接真的拨了号（dialed=true）',
      first.ok === false && first.dialed === true && created.length === 1,
      JSON.stringify({ ok: first.ok, dialed: first.dialed, created: created.length })
    )
    const second = await pool.ensureConnected(baseBinding)
    check(
      'P10-3b 冷却窗口内第二次自动尝试被预算抑制（auto-suppressed，不拨号）',
      second.ok === false && second.code === 'auto-suppressed' && second.dialed === false,
      JSON.stringify({ ok: second.ok, code: second.code, dialed: second.dialed })
    )
    check(
      'P10-3c 被抑制时确实没有再构造 Client（不拨号）',
      created.length === 1,
      String(created.length)
    )
    // 手动 connect 成功 → 清零预算，自动路径可以立刻再试
    const manual = await pool.connect(baseBinding, { acceptFingerprint: first.hostKey.fingerprint })
    check('P10-3d 手动 connect 成功', manual.ok === true, JSON.stringify(manual))
    pool.disconnect(baseBinding.poolKey)
    const afterManual = await pool.ensureConnected(baseBinding)
    check(
      'P10-3e 手动连接成功 / 手动断开后预算清零（下次自动路径会重新拨号）',
      afterManual.dialed === true && created.length >= 3,
      JSON.stringify({ dialed: afterManual.dialed, created: created.length })
    )
    pool.disposeAll()
  }

  // 8) 指纹不绕过：TOFU 红线
  {
    // 8a) 指纹存储为空 → 自动路径必须返回 host-key-unknown，且不写指纹、不进池
    const { FakeClient, created } = makeFakeClient(hostKey1)
    const store = new MemoryHostKeyStore()
    const pool = new RemoteSshPool({ ClientClass: FakeClient, hostKeys: store, writeSshConfig: false })
    const ensured = await pool.ensureConnected(baseBinding)
    check(
      'P10-4a 指纹存储为空时 ensureConnected 返回 host-key-unknown（绝不静默接受）',
      ensured.ok === false && ensured.code === 'host-key-unknown' && Boolean(ensured.hostKey?.fingerprint),
      JSON.stringify({ ok: ensured.ok, code: ensured.code, hostKey: ensured.hostKey })
    )
    check(
      'P10-4a2 自动路径未写入任何指纹（store.read 仍为 undefined）',
      store.read('ide.example.com:2222') === undefined,
      String(store.read('ide.example.com:2222'))
    )
    check('P10-4a3 自动路径未把连接放进池（pool.has=false）', pool.has(baseBinding.poolKey) === false)
    pool.disposeAll()

    // 8b) 指纹已变化 → 自动路径必须返回 host-key-changed，且绝不轮换写回
    const store2 = new MemoryHostKeyStore()
    store2.write('ide.example.com:2222', 'SHA256:stale-fingerprint')
    const fake2 = makeFakeClient(hostKey2)
    const pool2 = new RemoteSshPool({
      ClientClass: fake2.FakeClient,
      hostKeys: store2,
      writeSshConfig: false
    })
    const changed = await pool2.ensureConnected(baseBinding)
    check(
      'P10-4b 指纹变化时 ensureConnected 返回 host-key-changed（不静默轮换）',
      changed.ok === false && changed.code === 'host-key-changed',
      JSON.stringify({ ok: changed.ok, code: changed.code })
    )
    check(
      'P10-4b2 指纹变化时存储里的旧指纹原样保留（未被自动轮换写回）',
      store2.read('ide.example.com:2222') === 'SHA256:stale-fingerprint',
      String(store2.read('ide.example.com:2222'))
    )
    check('P10-4b3 指纹变化时连接未进池', pool2.has(baseBinding.poolKey) === false)
    pool2.disposeAll()
    void created
  }

  // 9) disconnect() 期间在途 connect 不得让连接重新进池
  {
    const { FakeClient, created } = makeFakeClient(hostKey1)
    const store = new MemoryHostKeyStore()
    // 预置正确指纹，让握手能走到 ready（in-flight 窗口就是 setImmediate 那一段）
    store.write('ide.example.com:2222', poolMod.fingerprintOf(hostKey1))
    const pool = new RemoteSshPool({ ClientClass: FakeClient, hostKeys: store, writeSshConfig: false })
    const pending = pool.connect(baseBinding)
    // 用户点了「断开」：此刻连接还在握手途中
    pool.disconnect(baseBinding.poolKey)
    const result = await pending
    check(
      'P10-5 断开后在途 connect 不得进池（pool.has=false）',
      pool.has(baseBinding.poolKey) === false,
      JSON.stringify({ ok: result.ok, has: pool.has(baseBinding.poolKey) })
    )
    check(
      'P10-5b 在途 connect 返回「已取消」而不是假装连上',
      result.ok === false && /取消/.test(String(result.error)),
      JSON.stringify({ ok: result.ok, error: result.error })
    )
    check(
      'P10-5c 被取消的 client 已销毁（不泄漏）',
      created.length === 1 && created[0].destroyed === true,
      JSON.stringify({ created: created.length, destroyed: created[0]?.destroyed })
    )
    // 断开之后仍可以重新连接（不会被上一个在途 Promise 挡住）
    const again = await pool.connect(baseBinding)
    check(
      'P10-5d 断开后可以立刻重新连接（旧 in-flight 不挡新请求）',
      again.ok === true && pool.has(baseBinding.poolKey) === true,
      JSON.stringify({ ok: again.ok, has: pool.has(baseBinding.poolKey) })
    )
    pool.disposeAll()
  }


  // 6) connect 的并发去重必须把 options 纳入判定（同 poolKey + options 等价才复用）
  {
    const { connectOptionsSignature } = poolMod
    check(
      'P10-6a connectOptionsSignature：等价 options 同签名，不等价不同签名',
      connectOptionsSignature({}) === connectOptionsSignature({}) &&
        connectOptionsSignature({ acceptFingerprint: 'SHA256:x' }) ===
          connectOptionsSignature({ acceptFingerprint: 'SHA256:x' }) &&
        connectOptionsSignature({}) !== connectOptionsSignature({ acceptFingerprint: 'SHA256:x' }) &&
        connectOptionsSignature({}) !== connectOptionsSignature({ autoRotateHostKey: true }) &&
        connectOptionsSignature({ acceptFingerprint: 'SHA256:x' }) !==
          connectOptionsSignature({ acceptFingerprint: 'SHA256:y' }),
      [
        connectOptionsSignature({}),
        connectOptionsSignature({ acceptFingerprint: 'SHA256:x' }),
        connectOptionsSignature({ autoRotateHostKey: true })
      ].join(' / ')
    )

    // 6b) 用户手动带 acceptFingerprint 的调用不得并入在途的自动拨号
    const { FakeClient, created } = makeFakeClient(hostKey1)
    const store = new MemoryHostKeyStore()
    const pool = new RemoteSshPool({ ClientClass: FakeClient, hostKeys: store, writeSshConfig: false })
    const fp = poolMod.fingerprintOf(hostKey1)
    const autoDial = pool.connect(baseBinding)
    const manualDial = pool.connect(baseBinding, { acceptFingerprint: fp })
    const [autoResult, manualResult] = await Promise.all([autoDial, manualDial])
    check(
      'P10-6b 手动 acceptFingerprint 不并入在途的自动拨号（确认不会被白白吞掉）',
      manualResult.ok === true,
      JSON.stringify({ ok: manualResult.ok, code: manualResult.code, error: manualResult.error })
    )
    check(
      'P10-6c options 不等价时各拨各的（2 次拨号，语义互不污染）',
      created.length === 2,
      String(created.length)
    )
    check(
      'P10-6d 无 options 的那次仍按 TOFU 返回 host-key-unknown（没被手动确认污染）',
      autoResult.ok === false && autoResult.code === 'host-key-unknown',
      JSON.stringify({ ok: autoResult.ok, code: autoResult.code })
    )
    pool.disposeAll()

    // 6e) options 等价时仍然合并成一次拨号（并发去重不能被改坏）
    const fakeEq = makeFakeClient(hostKey1)
    const storeEq = new MemoryHostKeyStore()
    const poolEq = new RemoteSshPool({
      ClientClass: fakeEq.FakeClient,
      hostKeys: storeEq,
      writeSshConfig: false
    })
    const [eq1, eq2] = await Promise.all([
      poolEq.connect(baseBinding, { acceptFingerprint: fp }),
      poolEq.connect(baseBinding, { acceptFingerprint: fp })
    ])
    check(
      'P10-6e options 等价时仍合并成一次拨号（并发去重保持）',
      fakeEq.created.length === 1 && eq1.ok === true && eq2.ok === true,
      JSON.stringify({ created: fakeEq.created.length, eq1: eq1.ok, eq2: eq2.ok })
    )
    poolEq.disposeAll()

    // 6f) RecoverySupervisor 的 autoRotateHostKey 不得并入在途的普通拨号
    const fakeRot = makeFakeClient(hostKey2)
    const storeRot = new MemoryHostKeyStore()
    storeRot.write('ide.example.com:2222', 'SHA256:stale-fingerprint')
    const poolRot = new RemoteSshPool({
      ClientClass: fakeRot.FakeClient,
      hostKeys: storeRot,
      writeSshConfig: false
    })
    const plainDial = poolRot.connect(baseBinding)
    const rotateDial = poolRot.connect(baseBinding, { autoRotateHostKey: true })
    const [plainResult, rotateResult] = await Promise.all([plainDial, rotateDial])
    check(
      'P10-6f autoRotateHostKey 不并入在途的普通拨号（退避重连不会被判 permanentError 提前停）',
      rotateResult.ok === true && plainResult.ok === false && plainResult.code === 'host-key-changed',
      JSON.stringify({ rotate: rotateResult.ok, plain: plainResult.code })
    )
    poolRot.disposeAll()

    // 6g) 并发且 options 不等价的两次拨号都成功时，只允许最后落地的那条进池（另一条必须销毁，不泄漏）
    const fakeBoth = makeFakeClient(hostKey1)
    const storeBoth = new MemoryHostKeyStore()
    storeBoth.write('ide.example.com:2222', poolMod.fingerprintOf(hostKey1))
    const poolBoth = new RemoteSshPool({
      ClientClass: fakeBoth.FakeClient,
      hostKeys: storeBoth,
      writeSshConfig: false
    })
    const [bothA, bothB] = await Promise.all([
      poolBoth.connect(baseBinding),
      poolBoth.connect(baseBinding, { acceptFingerprint: poolMod.fingerprintOf(hostKey1) })
    ])
    check(
      'P10-6g 两条都连上时只保留一条进池，被取代的那条已销毁（不泄漏）',
      bothA.ok === true &&
        bothB.ok === true &&
        poolBoth.has(baseBinding.poolKey) === true &&
        fakeBoth.created.length === 2 &&
        fakeBoth.created.filter((c) => c.destroyed === true).length === 1,
      JSON.stringify({
        created: fakeBoth.created.length,
        destroyed: fakeBoth.created.filter((c) => c.destroyed === true).length
      })
    )
    poolBoth.disposeAll()
  }

  /* ============ P11: 渲染层 store 进 IPC 的对象必须能结构化克隆（DataCloneError 回归） ============ */
  // 以前的渲染层断言全是源码字符串匹配，从不真的跑 store，所以看不见：
  // store 里 `projects = ref<Project[]>([])` 是深 ref，读出来的 `project.remote` 是 Vue 响应式 Proxy，
  // 直接交给 ipcRenderer.invoke 会被 structuredClone 抦下（Electron 文案：An object could not be cloned.）。
  console.log('\n[P11] 渲染层 remoteProject store：进 IPC 的绑定必须深度解包（可 structuredClone）')
  {
    const server = await createServer({
      root,
      configFile: false,
      appType: 'custom',
      logLevel: 'error',
      cacheDir: join(work, 'vite-cache'),
      resolve: {
        alias: {
          '@': join(root, 'src/renderer/src'),
          '@shared': join(root, 'src/shared')
        }
      },
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, watch: null, hmr: false }
    })
    const prevWindow = globalThis.window
    try {
      const { useRemoteProjectStore } = await server.ssrLoadModule(
        '/src/renderer/src/stores/remoteProject.ts'
      )

      // 与真实 projects store 同构的最小 store：深 ref 持有项目列表 + computed 取当前项目。
      const useSelftestProjectStore = defineStore('selftestProjects', () => {
        const projects = ref([])
        const activeProjectId = ref(null)
        const activeProject = computed(
          () => projects.value.find((p) => p.id === activeProjectId.value) ?? null
        )
        return { projects, activeProjectId, activeProject }
      })

      const plainBinding = {
        host: 'ide.example.com',
        port: 2222,
        user: 'root',
        alias: 'mir-remote-ide.example.com-0000aaaa',
        keyPath: '/tmp/mir-selftest-ssh/id_ed25519',
        remotePath: '/root/projects/demo',
        anchorPath: '/tmp/mir-selftest-anchor/aaaa0000bbbb1111cccc',
        poolKey: 'ide.example.com:2222:root:/root/projects/demo',
        // 嵌套对象：浅展开 `{ ...project.remote }` 后这一层仍然是代理
        source: { id: 'target-1', env: 'dev', label: '演示环境' }
      }

      const connectCalls = []
      const statusCalls = []
      globalThis.window = {
        electronAPI: {
          // 与真实 preload 同语义：入参过不了 structuredClone 就在 invoke 时报错。
          remoteConnect: async (binding, options) => {
            let cloneError = null
            try {
              structuredClone(binding)
            } catch (e) {
              cloneError = e
            }
            connectCalls.push({ binding, options, cloneError })
            if (cloneError) throw cloneError
            return {
              ok: true,
              status: {
                poolKey: binding.poolKey,
                connected: true,
                host: binding.host,
                port: binding.port,
                user: binding.user,
                alias: binding.alias
              },
              dirExists: true
            }
          },
          remoteStatus: async (poolKey, binding) => {
            let cloneError = null
            try {
              if (binding !== undefined) structuredClone(binding)
            } catch (e) {
              cloneError = e
            }
            statusCalls.push({ poolKey, binding, cloneError })
            return {
              poolKey,
              connected: false,
              host: 'ide.example.com',
              port: 2222,
              user: 'root',
              alias: 'mir-remote-ide.example.com-0000aaaa'
            }
          },
          remoteDisconnect: async () => true,
          remoteConnectionClosed: () => () => {}
        }
      }

      setActivePinia(createPinia())
      const projectStore = useSelftestProjectStore()
      projectStore.projects.push({
        id: 'p-remote-1',
        name: 'demo',
        path: plainBinding.anchorPath,
        remote: { ...plainBinding, source: { ...plainBinding.source } }
      })
      projectStore.activeProjectId = 'p-remote-1'
      // 关键：像真实调用方（FileTreeRight / TerminalTab）一样，从 store 里取出项目。
      const project = projectStore.activeProject

      check(
        'P11-0 从 Pinia store 取出的 project / project.remote / source 都是响应式代理（前置条件）',
        isProxy(project) && isProxy(project.remote) && isProxy(project.remote.source),
        JSON.stringify({
          project: isProxy(project),
          remote: isProxy(project.remote),
          source: isProxy(project.remote.source)
        })
      )
      // 反事实对照：浅展开不够（嵌套 source 仍是代理），所以修法必须是深度解包
      let shallowCloneOk = true
      let shallowError = ''
      try {
        structuredClone({ ...project.remote })
      } catch (e) {
        shallowCloneOk = false
        shallowError = `${e.name}: ${e.message}`
      }
      check(
        'P11-0b 反事实：浅展开 {...project.remote} 仍然 structuredClone 失败（证明必须深度解包）',
        shallowCloneOk === false,
        shallowCloneOk ? '浅展开居然能克隆（嵌套代理未复现）' : shallowError
      )

      const remoteStore = useRemoteProjectStore()
      const result = await remoteStore.connect(project, { reason: 'auto' })
      const first = connectCalls[0]
      check(
        'P11-1 connect 传给 remoteConnect 的第一个实参可被 structuredClone（无 Vue 代理残留）',
        connectCalls.length === 1 && first.cloneError === null,
        first?.cloneError
          ? `${first.cloneError.name}: ${first.cloneError.message}`
          : `calls=${connectCalls.length}`
      )
      check(
        'P11-1b connect 真的连上了（不再因 DataCloneError 假失败）',
        result.ok === true && remoteStore.isConnected(plainBinding.poolKey) === true,
        JSON.stringify(result)
      )
      let cloned = null
      try {
        cloned = first ? structuredClone(first.binding) : null
      } catch {
        cloned = null
      }
      check(
        'P11-2 收到的绑定与原始绑定逐字段相等（含嵌套 source）',
        cloned !== null && plainDeepEqual(cloned, plainBinding),
        JSON.stringify(cloned)
      )

      // refresh(poolKey, binding) 同样会把绑定送进 IPC（remote:status）
      await remoteStore.refresh(plainBinding.poolKey, project.remote)
      check(
        'P11-3 refresh 传给 remoteStatus 的 binding 同样可 structuredClone',
        statusCalls.length === 1 && statusCalls[0].cloneError === null,
        statusCalls[0]?.cloneError
          ? `${statusCalls[0].cloneError.name}: ${statusCalls[0].cloneError.message}`
          : `calls=${statusCalls.length}`
      )
    } finally {
      globalThis.window = prevWindow
      await server.close()
    }
  }

  /* ============ P12: 交互式认证（keyboard-interactive）+ 推送等待态 + 凭据安全 ============ */
  console.log('\n[P12] 交互式认证：逐轮应答 / 等待态 / 自动路径 auth-required / 凭据安全')
  const authBridgeMod = require(bundle(join(root, 'src/main/remote/authBridge.ts'), join(work, 'authBridge.cjs')))
  const { IpcAuthBridge } = authBridgeMod
  const hopPoolMod = require(bundle(join(root, 'src/main/remote/hopPool.ts'), join(work, 'hopPool.cjs')))
  const { hopPoolKey, resolveHopIdleTtl } = hopPoolMod
  const {
    fingerprintOf,
    connectOptionsSignature: cosSig,
    clampAuthDeadline
  } = poolMod
  const { normalizeHops, HOP_MAX } = remoteProjectMod

  /**
   * 认证型假 ssh2 Client（不真连网）：
   *   - 握手完成 → `emit('handshake')` → 可选 `banner` → 按 `rounds` 逐轮 `emit('keyboard-interactive')`；
   *   - 0-prompt 轮**不 emit**（真实 ssh2 会自己自动应答 USERAUTH_INFO_REQUEST）；
   *   - 每轮必须调 `respond`（= ssh2 的 finish），否则永远不 ready（与真 ssh2 同语义）；
   *   - `silence:true` → 握手后什么都不发（模拟等手机推送确认）；
   *   - `forwardOut` 返回假通道（多跳链的 `sock`）。
   */
  function makeAuthFakeClient(behaviour = {}) {
    const created = []
    const byHost = behaviour.byHost ?? {}
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
    class FakeAuthClient {
      constructor() {
        this.handlers = new Map()
        this.destroyed = false
        this.config = null
        this.ready = false
        this.closeEmitted = false
        this.receivedAnswers = []
        this.interactiveRequested = false
        this.forwardCalls = []
        this.forwardChannels = []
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
        // 建连那一刻 `config.sock` 是不是已经销毁（真 ssh2 在写入路径上有 isWritable(sock) 守卫，
        // 复用已销毁通道会静默丢写入 → 既不报错也不前进）。断言用这个快照，不能用事后的 destroyed。
        this.sockDestroyedAtConnect = config.sock ? config.sock.destroyed === true : null
        const spec = byHost[config.host] ?? behaviour
        this.spec = spec
        const hostKeyBytes = spec.hostKeyBytes ?? Buffer.from('host-key-' + config.host)
        const verify = config.hostVerifier
        setImmediate(() => {
          verify(hostKeyBytes, (ok) => {
            if (!ok) {
              this.emit('error', new Error('Host denied (verification failed)'))
              this.emit('close')
              return
            }
            this.emit('handshake', {})
            if (spec.banner) this.emit('banner', spec.banner)
            if (spec.silence) return
            this.runAuth(spec)
          })
        })
      }
      runAuth(spec) {
        const rounds = spec.rounds ?? []
        const step = (i) => {
          if (this.destroyed) return
          if (i >= rounds.length) {
            this.ready = true
            this.emit('ready')
            return
          }
          const prompts = rounds[i]
          if (!prompts || prompts.length === 0) {
            step(i + 1)
            return
          }
          this.interactiveRequested = true
          const respond = (answers) => {
            const list = Array.isArray(answers) ? [...answers] : []
            this.receivedAnswers.push(list)
            if (spec.expectAnswers && !same(list, spec.expectAnswers[i])) {
              this.emit('error', new Error('All configured authentication methods failed'))
              return
            }
            step(i + 1)
          }
          const listeners = this.handlers.get('keyboard-interactive') ?? []
          // 没挂 listener 时真实 ssh2 只 emit 不消费 → 挂到超时；这里同样什么都不发生。
          if (listeners.length === 0) return
          for (const listener of listeners) listener('', '', '', prompts, respond)
        }
        step(0)
      }
      destroy() {
        this.destroyed = true
        // 贴近真 ssh2 语义：Client.destroy() 会销毁 `this._sock`（= 自定义 sock 时就是
        // 上游 forwardOut 给的那条通道），以及本连接自己开出来的通道。
        // 不联动的话「复用已销毁通道重试」这个缺陷在假 client 上抓不出来。
        if (this.config?.sock && !this.config.sock.destroyed) {
          try {
            this.config.sock.destroy()
          } catch {
            /* 已销毁 */
          }
        }
        for (const channel of this.forwardChannels) {
          if (!channel.destroyed) {
            try {
              channel.destroy()
            } catch {
              /* 已销毁 */
            }
          }
        }
        if (!this.closeEmitted) {
          this.closeEmitted = true
          setImmediate(() => this.emit('close'))
        }
      }
      end() {
        this.destroy()
      }
      forwardOut(srcIP, srcPort, dstIP, dstPort, cb) {
        this.forwardCalls.push({ srcIP, srcPort, dstIP, dstPort })
        const handlers = new Map()
        const channel = {
          destroyed: false,
          on: (event, listener) => {
            handlers.set(event, listener)
            return channel
          },
          destroy: () => {
            channel.destroyed = true
            setImmediate(() => handlers.get('close')?.())
          },
          close: () => channel.destroy()
        }
        this.forwardChannels.push(channel)
        setImmediate(() => cb(null, channel))
      }
    }
    return { FakeAuthClient, created }
  }

  /** 记录型交互桥（模拟界面）：记录问了什么、答了什么，并能造取消 / 挂起。 */
  function makeRecordingBridge(poolKey, options = {}) {
    const events = []
    const asked = { hostKey: [], prompts: [], waiting: [] }
    const controller = new AbortController()
    const queue = [...(options.answers ?? [])]
    return {
      poolKey,
      sessionId: options.sessionId ?? 'test-session',
      interactive: true,
      signal: controller.signal,
      events,
      asked,
      controller,
      async askHostKey(req) {
        asked.hostKey.push(req)
        events.push({ kind: 'host-key', hop: req.hop, promptId: req.promptId, fingerprint: req.fingerprint })
        return options.hostKey === false ? false : true
      },
      async askPrompts(req) {
        asked.prompts.push(req)
        if (options.onAsk) options.onAsk(req)
        events.push({
          kind: 'prompts',
          hop: req.hop,
          promptId: req.promptId,
          prompts: req.prompts,
          deadlineMs: req.deadlineMs,
          cancellable: true
        })
        if (options.cancel) return null
        const next = queue.shift()
        return next ?? req.prompts.map(() => 'x')
      },
      notifyWaiting(req) {
        asked.waiting.push(req)
        events.push({ kind: 'waiting', hop: req.hop, hint: req.hint, cancellable: req.cancellable !== false })
      },
      notifyProgress(event) {
        events.push(event)
      }
    }
  }

  /** 预置指纹的 store（跳板机 / 目标机均按 `host-key-<host>` 口径）。 */
  function seededHostKeys(hosts) {
    const store = new MemoryHostKeyStore()
    for (const [host, port] of hosts) {
      store.write(`${host}:${port}`, fingerprintOf(Buffer.from('host-key-' + host)))
    }
    return store
  }
  const BASE_HOST_KEYS = [
    ['ide.example.com', 2222],
    ['target.example.com', 22],
    ['jump-a.example.com', 22],
    ['jump-b.example.com', 22],
    ['jump-b.example.com', 2222]
  ]

  /**
   * 连接池的所有 timer 都 `unref()`（设计红线：绝不能把 Electron 进程吊住），
   * 所以「只等自管 timer」的用例必须自己挂一个 ref'd 定时器把事件循环撑住，
   * 否则 Node 会以 unsettled top-level await 退出（生产里由 Electron 主进程撑住）。
   */
  async function withKeepAlive(promise) {
    const timer = setInterval(() => {}, 20)
    try {
      return await promise
    } finally {
      clearInterval(timer)
    }
  }

  // 1) 0-prompt 轮 / 单轮 / 两轮（密码 + 6 位 PIN）
  {
    const { FakeAuthClient, created } = makeAuthFakeClient({
      rounds: [[], [{ prompt: 'Password: ', echo: false }]],
      expectAnswers: [null, ['pw-1']]
    })
    const pool = new RemoteSshPool({
      ClientClass: FakeAuthClient,
      hostKeys: seededHostKeys(BASE_HOST_KEYS),
      writeSshConfig: false
    })
    const bridge = makeRecordingBridge(baseBinding.poolKey, { answers: [['pw-1']] })
    const result = await pool.connect(baseBinding, { interactive: true, bridge })
    check(
      'P12-1a 0-prompt 轮 + 单轮密码：逐轮应答通过（ready）',
      result.ok === true && bridge.asked.prompts.length === 1 && created.length === 1,
      JSON.stringify({ ok: result.ok, asked: bridge.asked.prompts.length, error: result.error })
    )
    check(
      'P12-1b 答案原样交给 ssh2 的 finish()（假 client 收到且只收一轮）',
      JSON.stringify(created[0].receivedAnswers) === JSON.stringify([['pw-1']]),
      JSON.stringify(created[0].receivedAnswers)
    )
    const promptEvent = bridge.events.find((e) => e.kind === 'prompts')
    check(
      'P12-1c prompts 事件带 promptId / prompts[{text,echo}] / deadlineMs',
      Boolean(promptEvent?.promptId) &&
        promptEvent.prompts.length === 1 &&
        promptEvent.prompts[0].echo === false &&
        /Password/.test(promptEvent.prompts[0].text) &&
        promptEvent.deadlineMs === 300000,
      JSON.stringify(promptEvent)
    )
    check(
      'P12-1d prompts 事件里没有任何答案字段（只有 prompt 文案与 echo）',
      !JSON.stringify(bridge.events).includes('pw-1'),
      JSON.stringify(bridge.events).slice(0, 300)
    )
    pool.disposeAll()
  }
  {
    const { FakeAuthClient, created } = makeAuthFakeClient({
      rounds: [[{ prompt: 'Password: ', echo: false }], [{ prompt: 'Verification code: ', echo: true }]],
      expectAnswers: [['pw-2'], ['123456']]
    })
    const pool = new RemoteSshPool({
      ClientClass: FakeAuthClient,
      hostKeys: seededHostKeys(BASE_HOST_KEYS),
      writeSshConfig: false
    })
    const seenPending = []
    const bridge = makeRecordingBridge(baseBinding.poolKey, {
      answers: [['pw-2'], ['123456']],
      onAsk: () => seenPending.push(pool.status(baseBinding.poolKey, baseBinding).authPending)
    })
    const result = await pool.connect(baseBinding, { interactive: true, bridge })
    check(
      'P12-2d 等待输入时 status.authPending=prompts，连接结束后清空',
      seenPending.length === 2 && seenPending.every((v) => v === 'prompts') &&
        pool.status(baseBinding.poolKey, baseBinding).authPending === undefined,
      JSON.stringify({ seenPending, after: pool.status(baseBinding.poolKey, baseBinding).authPending })
    )
    check(
      'P12-2a 两轮（密码 + 6 位 PIN）逐轮应答通过',
      result.ok === true && bridge.asked.prompts.length === 2 && created[0].ready === true,
      JSON.stringify({ ok: result.ok, rounds: bridge.asked.prompts.length, error: result.error })
    )
    check(
      'P12-2b 每轮有独立 promptId 且 round 递增（界面只显示「第 N 轮」）',
      bridge.asked.prompts[0].promptId !== bridge.asked.prompts[1].promptId &&
        bridge.asked.prompts[0].round === 1 &&
        bridge.asked.prompts[1].round === 2,
      JSON.stringify(bridge.asked.prompts.map((p) => ({ id: p.promptId, round: p.round })))
    )
    check(
      'P12-2c 第二轮 echo=true（验证码明文）+ 两轮答案都交给了 ssh2',
      bridge.asked.prompts[1].prompts[0].echo === true &&
        JSON.stringify(created[0].receivedAnswers) === JSON.stringify([['pw-2'], ['123456']]),
      JSON.stringify(created[0].receivedAnswers)
    )
    pool.disposeAll()
  }

  // 2) 静默 → waiting → auth-timeout
  {
    const { FakeAuthClient } = makeAuthFakeClient({ silence: true })
    const pool = new RemoteSshPool({
      ClientClass: FakeAuthClient,
      hostKeys: seededHostKeys(BASE_HOST_KEYS),
      writeSshConfig: false,
      authSilenceMs: 15,
      authDeadlineMs: 90
    })
    const bridge = makeRecordingBridge(baseBinding.poolKey)
    const started = Date.now()
    const result = await withKeepAlive(pool.connect(baseBinding, { interactive: true, bridge }))
    const elapsed = Date.now() - started
    check(
      'P12-3a 静默 → waiting 推断态（hint 提示可能是手机推送确认）',
      bridge.asked.waiting.length === 1 && /手机推送确认/.test(bridge.asked.waiting[0].hint ?? ''),
      JSON.stringify(bridge.asked.waiting)
    )
    check(
      'P12-3b waiting 不阻塞连接：最终以 auth-timeout 结束',
      result.ok === false && result.code === 'auth-timeout',
      JSON.stringify({ code: result.code, error: result.error })
    )
    check(
      'P12-3c 人类阶段 deadline 生效（耗时 >= 静默阀值 + 人类阶段 deadline）',
      elapsed >= 90,
      String(elapsed)
    )
    pool.disposeAll()
  }

  // 3) banner 提供 hint（优先于静默推断）
  {
    const { FakeAuthClient } = makeAuthFakeClient({ banner: '请在大象上确认登录', silence: true })
    const pool = new RemoteSshPool({
      ClientClass: FakeAuthClient,
      hostKeys: seededHostKeys(BASE_HOST_KEYS),
      writeSshConfig: false,
      authSilenceMs: 5000,
      authDeadlineMs: 80
    })
    const bridge = makeRecordingBridge(baseBinding.poolKey)
    const result = await withKeepAlive(pool.connect(baseBinding, { interactive: true, bridge }))
    check(
      'P12-4a banner 提供 hint（waiting 事件带 banner 文案）',
      bridge.asked.waiting.length === 1 && bridge.asked.waiting[0].hint === '请在大象上确认登录',
      JSON.stringify(bridge.asked.waiting)
    )
    check('P12-4b banner 之后依然以 auth-timeout 结束（不因启发式中止）', result.code === 'auth-timeout', JSON.stringify(result.code))
    pool.disposeAll()
  }

  // 4) 自动路径返回 auth-required，且**不发起**键盘交互
  {
    const { FakeAuthClient, created } = makeAuthFakeClient({
      rounds: [[{ prompt: 'Password: ', echo: false }]]
    })
    const pool = new RemoteSshPool({
      ClientClass: FakeAuthClient,
      hostKeys: seededHostKeys(BASE_HOST_KEYS),
      writeSshConfig: false
    })
    // 故意传一个交互桥，但 interactive:false → 连接池必须忽略它
    const bridge = makeRecordingBridge(baseBinding.poolKey)
    const result = await pool.connect(baseBinding, { interactive: false, bridge })
    check(
      'P12-5a 自动路径返回 auth-required',
      result.ok === false && result.code === 'auth-required',
      JSON.stringify({ code: result.code, error: result.error })
    )
    check('P12-5b 文案固定以「需要交互认证」开头（recovery 的永久错误口径）', /^需要交互认证/.test(result.error ?? ''), result.error)
    check(
      'P12-5c 自动路径不发起键盘交互（未调用 askPrompts，假 client 只收到空应答）',
      bridge.asked.prompts.length === 0 && JSON.stringify(created[0].receivedAnswers) === JSON.stringify([[]]),
      JSON.stringify({ asked: bridge.asked.prompts.length, answers: created[0].receivedAnswers })
    )
    check('P12-5d 自动路径不进池（不把半成品当已连接）', pool.has(baseBinding.poolKey) === false)
    const recoveryMod2 = require(bundle(join(root, 'src/main/remote/recovery.ts'), join(work, 'recovery2.cjs')))
    check(
      'P12-5e auth-required 文案命中 recovery 的永久错误口径（绝不自动重试）',
      recoveryMod2.isTransientError(new Error(result.error ?? '')) === false,
      result.error
    )
    pool.disposeAll()
  }

  // 5) 答案不进日志 / lastError / 事件 / 绑定
  {
    const SECRET = 'S3cr3t-PIN-918273'
    const logs = []
    const { FakeAuthClient, created } = makeAuthFakeClient({
      rounds: [[{ prompt: 'PIN: ', echo: false }]],
      expectAnswers: [[SECRET]]
    })
    const pool = new RemoteSshPool({
      ClientClass: FakeAuthClient,
      hostKeys: seededHostKeys(BASE_HOST_KEYS),
      writeSshConfig: false,
      log: (message) => logs.push(String(message))
    })
    const bridge = makeRecordingBridge(baseBinding.poolKey, { answers: [[SECRET]] })
    const result = await pool.connect(baseBinding, { interactive: true, bridge })
    check(
      'P12-6a 前置：连接确实靠该答案认证成功（否则下面的断言恒真）',
      result.ok === true && created[0].receivedAnswers[0][0] === SECRET,
      JSON.stringify({ ok: result.ok, got: created[0].receivedAnswers })
    )
    const haystack = JSON.stringify({
      logs,
      error: result.error,
      lastError: result.status.lastError,
      events: bridge.events,
      binding: baseBinding
    })
    check('P12-6b 答案不出现在日志 / 错误文案 / lastError / 事件 / 绑定里', haystack.includes(SECRET) === false, haystack.slice(0, 200))
    pool.disposeAll()
  }

  // 6) IpcAuthBridge：promptId 错配 → stale、一次性、取消、挂起态快照
  {
    const sent = []
    const hop = { index: 0, total: 1, role: 'target', label: 't', host: 't.example.com', port: 22, user: 'root' }
    const bridge = new IpcAuthBridge('ide.example.com:2222:root:/root/projects/demo', 'sess-1', (ev) => sent.push(ev))
    const pending = bridge.askPrompts({
      hop,
      promptId: 'p-1',
      prompts: [{ text: 'Password: ', echo: false }],
      round: 1,
      deadlineMs: 300000
    })
    check(
      'P12-7a askPrompts 发出 prompts 事件（带 promptId / poolKey / sessionId / seq）',
      sent.length === 1 &&
        sent[0].kind === 'prompts' &&
        sent[0].promptId === 'p-1' &&
        sent[0].poolKey === 'ide.example.com:2222:root:/root/projects/demo' &&
        sent[0].sessionId === 'sess-1' &&
        sent[0].seq === 1,
      JSON.stringify(sent)
    )
    check('P12-7b 挂起态快照可恢复（面板重开）', bridge.pendingEvents().length === 1 && bridge.pendingEvents()[0].promptId === 'p-1')
    check(
      'P12-7c promptId 错配 → stale（不泄露、不误答）',
      bridge.hasPrompt('p-其他') === false && bridge.answer({ promptId: 'p-其他', answers: ['x'] }) === false
    )
    check('P12-7d promptId 正确 → 接受一次', bridge.answer({ promptId: 'p-1', answers: ['S3cr3t-Answer'] }) === true)
    check('P12-7e promptId 一次性（重放 → stale）', bridge.answer({ promptId: 'p-1', answers: ['S3cr3t-Answer'] }) === false)
    const answers = await pending
    check('P12-7f 答案原样交回连接池', JSON.stringify(answers) === JSON.stringify(['S3cr3t-Answer']), JSON.stringify(answers))
    check('P12-7g 事件里永不含答案', JSON.stringify(sent).includes('S3cr3t-Answer') === false)
    const cancelled = bridge.askPrompts({ hop, promptId: 'p-2', prompts: [{ text: 'PIN: ', echo: true }], round: 2, deadlineMs: 1 })
    bridge.cancel()
    check('P12-7h 取消后挂起请求落定为 null 且 signal.aborted', (await cancelled) === null && bridge.signal.aborted === true)
    const hostKeyWait = bridge.askHostKey({ hop, promptId: 'hk-1', fingerprint: 'SHA256:x', deadlineMs: 1 })
    check(
      'P12-7i host-key 事件带 fingerprint + 归属（hop）',
      sent[sent.length - 1].kind === 'host-key' &&
        sent[sent.length - 1].fingerprint === 'SHA256:x' &&
        sent[sent.length - 1].hop?.role === 'target',
      JSON.stringify(sent[sent.length - 1])
    )
    bridge.answer({ promptId: 'hk-1', accept: true })
    check('P12-7j host-key 确认答案走 accept 字段', (await hostKeyWait) === true)
  }

  /* ============ P13: 跳板机数据模型 + 锚点向后兼容 ============ */
  console.log('\n[P13] 跳板机数据模型：normalizeHops 拒绝分支 / 锚点向后兼容 / transportKey')
  {
    const good = normalizeHops([{ host: 'jump-a.example.com', label: '跳板A' }], { host: 'target.example.com', port: 22 })
    check(
      'P13-1 合法跳板机归一化（port 缺省 22、label 保留）',
      good?.length === 1 && good[0].port === 22 && good[0].label === '跳板A',
      JSON.stringify(good)
    )
    check('P13-1b 空数组 / undefined → undefined（= 直连）', normalizeHops([]) === undefined && normalizeHops(undefined) === undefined)
    check('P13-2 HOP_MAX 上限为 4', HOP_MAX === 4)
    const rejects = [
      ['>4 跳', () => normalizeHops([1, 2, 3, 4, 5].map((i) => ({ host: 'j' + i + '.example.com' })))],
      ['非法 host（含空格）', () => normalizeHops([{ host: 'bad host' }])],
      ['非法 host（`-` 开头）', () => normalizeHops([{ host: '-oProxyCommand=evil' }])],
      ['非法 host（含换行）', () => normalizeHops([{ host: 'j.example.com\nProxyCommand x' }])],
      ['环路（与目标机 host:port 相同）', () => normalizeHops([{ host: 'target.example.com', port: 22 }], { host: 'target.example.com', port: 22 })],
      ['跳板机重复（同 host:port）', () => normalizeHops([{ host: 'j.example.com' }, { host: 'j.example.com', port: 22 }])],
      ['端口越界', () => normalizeHops([{ host: 'j.example.com', port: 70000 }])],
      ['端口非整数', () => normalizeHops([{ host: 'j.example.com', port: 22.5 }])],
      ['非法 user（含空格）', () => normalizeHops([{ host: 'j.example.com', user: 'bad user' }])],
      ['非法 user（`-` 开头）', () => normalizeHops([{ host: 'j.example.com', user: '-oProxyCommand=x' }])],
      ['keyPath 超长', () => normalizeHops([{ host: 'j.example.com', keyPath: '/' + 'a'.repeat(2000) }])],
      ['非数组', () => normalizeHops({ host: 'j.example.com' })]
    ]
    for (const [name, fn] of rejects) {
      let message = ''
      try {
        fn()
      } catch (error) {
        message = String(error?.message ?? error)
      }
      check('P13-3 拒绝：' + name + '（拒绝而不降级）', message.length > 0 && /跳板机/.test(message), message)
    }
  }
  {
    const legacyText = JSON.stringify({
      version: 1,
      host: 'box.example.com',
      port: 2222,
      user: 'root',
      remotePath: '/root/projects/demo'
    })
    const legacy = parseAnchorDescriptor(legacyText)
    check(
      'P13-4 老锚点（无 hops）仍可读',
      legacy?.host === 'box.example.com' && legacy?.hops === undefined,
      JSON.stringify(legacy)
    )
    const v2Text = anchorDescriptorText({
      host: 'box.example.com',
      port: 2222,
      user: 'root',
      remotePath: '/root/projects/demo',
      hops: [{ host: 'jump-a.example.com', label: '跳板A' }]
    })
    const parsedV2 = parseAnchorDescriptor(v2Text)
    check(
      'P13-5 有 hops 时写 version:2 且可解析回来',
      JSON.parse(v2Text).version === 2 && parsedV2?.hops?.length === 1 && parsedV2.hops[0].host === 'jump-a.example.com',
      v2Text
    )
    const v1Text = anchorDescriptorText({
      host: 'box.example.com',
      port: 2222,
      user: 'root',
      remotePath: '/root/projects/demo'
    })
    check(
      'P13-6 无 hops 时仍是 version:1 且不带 hops 字段（与旧字节形状一致）',
      JSON.parse(v1Text).version === 1 && JSON.parse(v1Text).hops === undefined,
      v1Text
    )
    check(
      'P13-7 描述文件里 hops 非法 → 整体作废（返回 null，不降级）',
      parseAnchorDescriptor(
        JSON.stringify({
          host: 'box.example.com',
          port: 22,
          user: 'root',
          remotePath: '/p',
          hops: [{ host: '-evil' }]
        })
      ) === null
    )
    const migrated = normalizeRemoteBinding({
      host: 'ide.example.com',
      port: 2222,
      user: 'root',
      remotePath: '/root/projects/demo',
      anchorPath: '/fake/home/.mir/remote-projects/aaaa',
      useJumper: true,
      jumperHost: 'jump-a.example.com'
    })
    check(
      'P13-8 老字段 useJumper/jumperHost 迁移成 hops（不再回写老字段）',
      migrated.hops?.length === 1 && migrated.hops[0].host === 'jump-a.example.com' && migrated.jumperHost === undefined,
      JSON.stringify(migrated)
    )
    const hopsAnchor = join(work, 'anchor-with-hops')
    mkdirSync(join(hopsAnchor, '.mir'), { recursive: true })
    writeFileSync(
      join(hopsAnchor, '.mir', 'remote.json'),
      anchorDescriptorText({
        host: 'target.example.com',
        port: 22,
        user: 'root',
        remotePath: '/root/projects/demo',
        hops: [{ host: 'jump-a.example.com', label: '跳板A' }]
      })
    )
    const resolved = resolveAnchorBinding(hopsAnchor, '/fake/home')
    check(
      'P13-9 锚点迁移透传 hops（按目录自描述现算也能恢复多跳绑定）',
      resolved?.hops?.length === 1 && resolved.hops[0].host === 'jump-a.example.com',
      JSON.stringify(resolved?.hops)
    )
  }

  /* ============ P14: 多跳链 / hopPool 复用 / 级联拆除 / 冷却 ============ */
  console.log('\n[P14] 多跳链（假 forwardOut）+ hopPool 复用 + 级联拆除 + 冷却')
  const JUMP_TARGET_KEY_INPUT = {
    host: 'target.example.com',
    port: 22,
    user: 'root',
    remotePath: '/root/projects/demo'
  }
  const jumpBinding = {
    host: 'target.example.com',
    port: 22,
    user: 'root',
    alias: remoteAliasFor(JUMP_TARGET_KEY_INPUT),
    remotePath: '/root/projects/demo',
    anchorPath: '/fake/home/.mir/remote-projects/bbbb',
    hops: [{ host: 'jump-a.example.com', port: 22, user: 'jumpuser', label: '跳板A' }],
    poolKey: remotePoolKey(JUMP_TARGET_KEY_INPUT)
  }
  const HOP_A_KEY = hopPoolKey({ host: 'jump-a.example.com', port: 22, user: 'jumpuser' })
  const fastSupervisor = {
    timer: (cb) => setTimeout(cb, 0),
    clear: (t) => clearTimeout(t),
    random: () => 0.5,
    maxAttempts: 1
  }

  // 多跳建链 + hop 复用 + 上游断级联
  {
    const { FakeAuthClient, created } = makeAuthFakeClient({
      byHost: {
        'jump-a.example.com': { rounds: [[{ prompt: 'Jump password: ', echo: false }]], expectAnswers: [['jpw']] },
        'target.example.com': { rounds: [[{ prompt: 'OTP: ', echo: true }]], expectAnswers: [['123456']] }
      }
    })
    const pool = new RemoteSshPool({
      ClientClass: FakeAuthClient,
      hostKeys: seededHostKeys(BASE_HOST_KEYS),
      writeSshConfig: false,
      supervisor: fastSupervisor
    })
    const bridge = makeRecordingBridge(jumpBinding.poolKey, { answers: [['jpw'], ['123456']] })
    const first = await pool.connect(jumpBinding, { interactive: true, bridge })
    check(
      'P14-1 多跳建链成功（跳板机 + 目标机各一个 client）',
      first.ok === true && created.length === 2,
      JSON.stringify({ ok: first.ok, created: created.length, error: first.error })
    )
    const jumpClient = created.find((c) => c.config?.host === 'jump-a.example.com')
    const targetClient = created.find((c) => c.config?.host === 'target.example.com')
    check(
      'P14-2 目标机的 sock 就是跳板机 forwardOut 的通道',
      Boolean(jumpClient) && Boolean(targetClient) && targetClient.config.sock === jumpClient.forwardChannels[0]
    )
    check(
      'P14-3 forwardOut 参数：127.0.0.1:0 → 目标机 host:port',
      JSON.stringify(jumpClient.forwardCalls[0]) ===
        JSON.stringify({ srcIP: '127.0.0.1', srcPort: 0, dstIP: 'target.example.com', dstPort: 22 }),
      JSON.stringify(jumpClient.forwardCalls[0])
    )
    check('P14-4 跳板机 client keepalive 15s × 3（长连接保活）', jumpClient.config.keepaliveInterval === 15000 && jumpClient.config.keepaliveCountMax === 3)
    check('P14-5 status.via 列出跳板机展示名', JSON.stringify(first.status.via) === JSON.stringify(['跳板A']), JSON.stringify(first.status.via))
    check('P14-6 跳板机自身也需要认证（第一轮 prompt 属于 jump）', bridge.asked.prompts[0].hop.role === 'jump' && bridge.asked.prompts[0].hop.label === '跳板A')

    // hop 复用：断开目标机重连，跳板机零认证
    pool.disconnect(jumpBinding.poolKey)
    const createdBefore = created.length
    const bridge2 = makeRecordingBridge(jumpBinding.poolKey, { answers: [['123456']] })
    const second = await pool.connect(jumpBinding, { interactive: true, bridge: bridge2 })
    const jumpCount = created.filter((c) => c.config?.host === 'jump-a.example.com').length
    check(
      'P14-7 hop 复用：第二次连接不重新拨跳板机（零认证）',
      second.ok === true && jumpCount === 1 && created.length === createdBefore + 1,
      JSON.stringify({ ok: second.ok, jumpCount, created: created.length, error: second.error })
    )
    check(
      'P14-8 第二次只对目标机提问（跳板机不再弹认证）',
      bridge2.asked.prompts.length === 1 && bridge2.asked.prompts[0].hop.role === 'target',
      JSON.stringify(bridge2.asked.prompts.map((p) => p.hop.role))
    )
    check('P14-9 第一次连接总共问了 2 轮（跳板机 + 目标机）', bridge.asked.prompts.length === 2, String(bridge.asked.prompts.length))

    // 上游断 → 下游级联 destroy
    const target2 = created[created.length - 1]
    check('P14-10 上游还活着时下游也活着（前置条件）', target2.destroyed === false && jumpClient.destroyed === false)
    jumpClient.destroy()
    await new Promise((r) => setTimeout(r, 40))
    check('P14-11 上游断 → 下游 client 级联 destroy（不留半开连接）', target2.destroyed === true)
    check('P14-12 上游断后 hopPool 清掉该跳板机', pool.hopPoolRef.has(HOP_A_KEY) === false)
    pool.disposeAll()
  }

  // 冷却窗口：跳板机认证失败后自动路径零拨号
  {
    const { FakeAuthClient, created } = makeAuthFakeClient({
      byHost: {
        'jump-a.example.com': { rounds: [[{ prompt: 'Jump password: ', echo: false }]] },
        'target.example.com': { rounds: [] }
      }
    })
    const pool = new RemoteSshPool({
      ClientClass: FakeAuthClient,
      hostKeys: seededHostKeys(BASE_HOST_KEYS),
      writeSshConfig: false,
      hopAuthCooldownMs: 60_000,
      supervisor: fastSupervisor
    })
    const firstAuto = await pool.connect(jumpBinding)
    check(
      'P14-13 自动路径遇到跳板机要人工 → auth-required',
      firstAuto.ok === false && firstAuto.code === 'auth-required',
      JSON.stringify({ code: firstAuto.code, error: firstAuto.error })
    )
    const dialedBefore = created.length
    const otherKeyInput = { ...JUMP_TARGET_KEY_INPUT, remotePath: '/root/projects/other' }
    const otherBinding = {
      ...jumpBinding,
      remotePath: '/root/projects/other',
      poolKey: remotePoolKey(otherKeyInput)
    }
    const secondAuto = await pool.connect(otherBinding)
    check(
      'P14-14 冷却窗口内另一个项目的自动路径零拨号（不产生新 client）',
      created.length === dialedBefore,
      JSON.stringify({ before: dialedBefore, after: created.length })
    )
    check(
      'P14-15 短路返回仍是 auth-required（文案以「需要交互认证」开头）',
      secondAuto.code === 'auth-required' && /^需要交互认证/.test(secondAuto.error ?? ''),
      secondAuto.error
    )
    pool.disposeAll()
  }

  // auth-failed 重试 3 次（第 4 次终止）+ chain-failed 带 failedAt
  {
    const { FakeAuthClient, created } = makeAuthFakeClient({
      byHost: {
        'jump-a.example.com': { rounds: [[{ prompt: 'Jump password: ', echo: false }]], expectAnswers: [['right-pw']] },
        'target.example.com': { rounds: [] }
      }
    })
    const pool = new RemoteSshPool({
      ClientClass: FakeAuthClient,
      hostKeys: seededHostKeys(BASE_HOST_KEYS),
      writeSshConfig: false,
      supervisor: fastSupervisor
    })
    const bridge = makeRecordingBridge(jumpBinding.poolKey, {
      answers: [['wrong'], ['wrong'], ['wrong'], ['wrong'], ['wrong']]
    })
    const result = await pool.connect(jumpBinding, { interactive: true, bridge })
    const jumpDials = created.filter((c) => c.config?.host === 'jump-a.example.com').length
    check(
      'P14-16 auth-failed 允许重试 3 次（共 4 次拨号）后终止',
      result.ok === false && result.code === 'auth-failed' && jumpDials === 4,
      JSON.stringify({ code: result.code, jumpDials })
    )
    const failed = bridge.events.filter((e) => e.kind === 'chain-failed')
    check(
      'P14-17 chain-failed 带 failedAt（hopIndex 0 / role jump）',
      failed.length === 1 && failed[0].failedAt?.hopIndex === 0 && failed[0].failedAt?.role === 'jump',
      JSON.stringify(failed)
    )
    check('P14-18 失败时错误文案不带任何答案', !JSON.stringify({ e: result.error, s: result.status.lastError }).includes('wrong'))
    pool.disposeAll()
  }

  // 指纹归属 + 跳板机指纹变化永不自动轮换
  {
    const { FakeAuthClient } = makeAuthFakeClient({
      byHost: { 'jump-a.example.com': { rounds: [] }, 'target.example.com': { rounds: [] } }
    })
    const store = new MemoryHostKeyStore()
    store.write('target.example.com:22', fingerprintOf(Buffer.from('host-key-target.example.com')))
    const pool = new RemoteSshPool({ ClientClass: FakeAuthClient, hostKeys: store, writeSshConfig: false })
    const result = await pool.connect(jumpBinding)
    check(
      'P14-19 跳板机指纹未确认 → host-key-unknown 且带 hopIndex/role/label',
      result.code === 'host-key-unknown' &&
        result.hostKey?.hopIndex === 0 &&
        result.hostKey?.role === 'jump' &&
        result.hostKey?.label === '跳板A' &&
        Boolean(result.hostKey?.fingerprint),
      JSON.stringify(result.hostKey)
    )
    pool.disposeAll()

    const store2 = seededHostKeys(BASE_HOST_KEYS)
    store2.write('jump-a.example.com:22', 'SHA256:stale-jump-fp')
    const pool2 = new RemoteSshPool({ ClientClass: FakeAuthClient, hostKeys: store2, writeSshConfig: false })
    const rotated = await pool2.connect(jumpBinding, { autoRotateHostKey: true })
    check(
      'P14-20 跳板机指纹变化永不自动轮换（即使 autoRotateHostKey）',
      rotated.ok === false && rotated.code === 'host-key-changed' && rotated.hostKey?.role === 'jump',
      JSON.stringify({ code: rotated.code, hostKey: rotated.hostKey })
    )
    check('P14-21 跳板机指纹存储未被改写', store2.read('jump-a.example.com:22') === 'SHA256:stale-jump-fp')
    pool2.disposeAll()
  }

  // 交互式路径：指纹确认带归属（先跳板机后目标机）
  {
    const { FakeAuthClient } = makeAuthFakeClient({
      byHost: { 'jump-a.example.com': { rounds: [] }, 'target.example.com': { rounds: [] } }
    })
    const store = new MemoryHostKeyStore()
    const pool = new RemoteSshPool({ ClientClass: FakeAuthClient, hostKeys: store, writeSshConfig: false })
    const bridge = makeRecordingBridge(jumpBinding.poolKey)
    const result = await pool.connect(jumpBinding, { interactive: true, bridge })
    check(
      'P14-22 交互式路径：跳板机 + 目标机指纹都经界面确认',
      result.ok === true && bridge.asked.hostKey.length === 2,
      JSON.stringify({ ok: result.ok, roles: bridge.asked.hostKey.map((h) => h.hop.role), error: result.error })
    )
    check(
      'P14-23 指纹确认带归属（先跳板机 index 0 后目标机 index 1）',
      bridge.asked.hostKey[0].hop.role === 'jump' &&
        bridge.asked.hostKey[0].hop.index === 0 &&
        bridge.asked.hostKey[0].hop.label === '跳板A' &&
        bridge.asked.hostKey[1].hop.role === 'target' &&
        bridge.asked.hostKey[1].hop.index === 1,
      JSON.stringify(bridge.asked.hostKey.map((h) => h.hop))
    )
    check(
      'P14-24 确认后两个指纹都写回存储',
      store.read('jump-a.example.com:22') === fingerprintOf(Buffer.from('host-key-jump-a.example.com')) &&
        store.read('target.example.com:22') === fingerprintOf(Buffer.from('host-key-target.example.com'))
    )
    pool.disposeAll()
  }

  // 跳板机成功但目标机认证失败：hop 保留在 hopPool，重试只从目标机那步开始（R7）
  {
    const { FakeAuthClient, created } = makeAuthFakeClient({
      byHost: {
        'jump-a.example.com': { rounds: [[{ prompt: 'Jump password: ', echo: false }]], expectAnswers: [['jpw']] },
        'target.example.com': { rounds: [[{ prompt: 'OTP: ', echo: true }]], expectAnswers: [['123456']] }
      }
    })
    const pool = new RemoteSshPool({
      ClientClass: FakeAuthClient,
      hostKeys: seededHostKeys(BASE_HOST_KEYS),
      writeSshConfig: false,
      supervisor: fastSupervisor
    })
    const bridge1 = makeRecordingBridge(jumpBinding.poolKey, { answers: [['jpw'], ['wrong-otp']] })
    const failed = await pool.connect(jumpBinding, { interactive: true, bridge: bridge1 })
    check(
      'P14-34 目标机认证失败（跳板机成功）→ 整体失败但 code=auth-failed',
      failed.ok === false && failed.code === 'auth-failed',
      JSON.stringify({ code: failed.code, error: failed.error })
    )
    check(
      'P14-35 跳板机连接保留在 hopPool（不因下游失败而拆）',
      pool.hopPoolRef.has(HOP_A_KEY) === true && created.filter((c) => c.config?.host === 'jump-a.example.com').length === 1,
      JSON.stringify({ has: pool.hopPoolRef.has(HOP_A_KEY), jump: created.filter((c) => c.config?.host === 'jump-a.example.com').length })
    )
    const bridge2 = makeRecordingBridge(jumpBinding.poolKey, { answers: [['123456']] })
    const retried = await pool.connect(jumpBinding, { interactive: true, bridge: bridge2 })
    check(
      'P14-36 重试只从目标机那步开始（跳板机零认证、不再拨号）',
      retried.ok === true &&
        created.filter((c) => c.config?.host === 'jump-a.example.com').length === 1 &&
        bridge2.asked.prompts.length === 1 &&
        bridge2.asked.prompts[0].hop.role === 'target',
      JSON.stringify({ ok: retried.ok, error: retried.error, jump: created.filter((c) => c.config?.host === 'jump-a.example.com').length, asked: bridge2.asked.prompts.length })
    )
    pool.disposeAll()
  }

  // D1 回归：多跳链下 auth-failed 重试必须**每轮重新 forwardOut**（不能复用已销毁通道）
  {
    const { FakeAuthClient, created } = makeAuthFakeClient({
      byHost: {
        'jump-a.example.com': { rounds: [] },
        'target.example.com': {
          rounds: [[{ prompt: 'OTP: ', echo: true }]],
          expectAnswers: [['right-otp']]
        }
      }
    })
    const pool = new RemoteSshPool({
      ClientClass: FakeAuthClient,
      hostKeys: seededHostKeys(BASE_HOST_KEYS),
      writeSshConfig: false,
      supervisor: fastSupervisor
    })
    const bridge = makeRecordingBridge(jumpBinding.poolKey, {
      answers: [['w'], ['w'], ['w'], ['w']]
    })
    const result = await pool.connect(jumpBinding, { interactive: true, bridge })
    const jumpClient = created.find((c) => c.config?.host === 'jump-a.example.com')
    const targets = created.filter((c) => c.config?.host === 'target.example.com')
    check(
      'P14-37 多跳链 target 认证失败重试 4 次（每轮一个新 client）',
      result.ok === false && result.code === 'auth-failed' && targets.length === 4,
      JSON.stringify({ code: result.code, targets: targets.length, error: result.error })
    )
    check(
      'P14-38 每轮重试各产生一次新的 forwardOut（不复用已销毁通道）',
      jumpClient.forwardCalls.length === 4,
      String(jumpClient.forwardCalls.length)
    )
    check(
      'P14-39 每轮拿到的通道互不相同，且建连那一刻都未被销毁',
      new Set(targets.map((t) => t.config.sock)).size === 4 &&
        targets.every((t) => t.sockDestroyedAtConnect === false),
      JSON.stringify(targets.map((t) => t.sockDestroyedAtConnect))
    )
    check(
      'P14-40 失败后没有残留转发通道（hopPool.channels 清零）',
      pool.hopPoolRef.channelCount(HOP_A_KEY) === 0,
      String(pool.hopPoolRef.channelCount(HOP_A_KEY))
    )
    pool.disposeAll()
  }

  // D1 回归（第 2 跳）：中间跳板机认证失败重试同样每轮重新 forwardOut
  {
    const twoHopBinding = {
      ...jumpBinding,
      hops: [
        { host: 'jump-a.example.com', port: 22, user: 'jumpuser', label: '跳板A' },
        { host: 'jump-b.example.com', port: 22, user: 'jumpuser', label: '跳板B' }
      ]
    }
    const { FakeAuthClient, created } = makeAuthFakeClient({
      byHost: {
        'jump-a.example.com': { rounds: [] },
        'jump-b.example.com': {
          rounds: [[{ prompt: 'B password: ', echo: false }]],
          expectAnswers: [['right-b']]
        },
        'target.example.com': { rounds: [] }
      }
    })
    const pool = new RemoteSshPool({
      ClientClass: FakeAuthClient,
      hostKeys: seededHostKeys(BASE_HOST_KEYS),
      writeSshConfig: false,
      supervisor: fastSupervisor
    })
    const bridge = makeRecordingBridge(jumpBinding.poolKey, {
      answers: [['w'], ['w'], ['w'], ['w']]
    })
    const result = await pool.connect(twoHopBinding, { interactive: true, bridge })
    const jumpA = created.find((c) => c.config?.host === 'jump-a.example.com')
    const jumpBs = created.filter((c) => c.config?.host === 'jump-b.example.com')
    check(
      'P14-41 第 2 跳（跳板B）认证失败重试 4 次',
      result.ok === false && result.code === 'auth-failed' && jumpBs.length === 4,
      JSON.stringify({ code: result.code, jumpBs: jumpBs.length, error: result.error })
    )
    check(
      'P14-42 第 2 跳每轮重试各重新 forwardOut 一次（共 4 次，目标都是跳板B）',
      jumpA.forwardCalls.length === 4 &&
        jumpA.forwardCalls.every((c) => c.dstIP === 'jump-b.example.com' && c.dstPort === 22),
      JSON.stringify(jumpA.forwardCalls)
    )
    check(
      'P14-43 第 2 跳每轮通道互不相同，且建连那一刻都未被销毁',
      new Set(jumpBs.map((c) => c.config.sock)).size === 4 &&
        jumpBs.every((c) => c.sockDestroyedAtConnect === false),
      JSON.stringify(jumpBs.map((c) => c.sockDestroyedAtConnect))
    )
    check(
      'P14-44 第 2 跳失败后跳板A 上无残留通道',
      pool.hopPoolRef.channelCount(HOP_A_KEY) === 0,
      String(pool.hopPoolRef.channelCount(HOP_A_KEY))
    )
    pool.disposeAll()
  }

  // D3 回归：跳板机拨号失败（自动路径 auth-required）前已建的通道必须回收
  {
    const twoHopBinding = {
      ...jumpBinding,
      hops: [
        { host: 'jump-a.example.com', port: 22, user: 'jumpuser', label: '跳板A' },
        { host: 'jump-b.example.com', port: 22, user: 'jumpuser', label: '跳板B' }
      ]
    }
    const { FakeAuthClient, created } = makeAuthFakeClient({
      byHost: {
        'jump-a.example.com': { rounds: [] },
        'jump-b.example.com': { rounds: [[{ prompt: 'B password: ', echo: false }]] },
        'target.example.com': { rounds: [] }
      }
    })
    const pool = new RemoteSshPool({
      ClientClass: FakeAuthClient,
      hostKeys: seededHostKeys(BASE_HOST_KEYS),
      writeSshConfig: false,
      supervisor: fastSupervisor
    })
    const result = await pool.connect(twoHopBinding)
    const jumpA = created.find((c) => c.config?.host === 'jump-a.example.com')
    check(
      'P14-45 自动路径：跳板B 需人工 → auth-required',
      result.ok === false && result.code === 'auth-required',
      JSON.stringify({ code: result.code, error: result.error })
    )
    check(
      'P14-46 跳板A 上为跳板B 建的转发通道已回收（不残留半开通道）',
      pool.hopPoolRef.channelCount(HOP_A_KEY) === 0 && jumpA.forwardChannels.every((c) => c.destroyed === true),
      JSON.stringify({
        channels: pool.hopPoolRef.channelCount(HOP_A_KEY),
        destroyed: jumpA.forwardChannels.map((c) => c.destroyed)
      })
    )
    check(
      'P14-47 跳板A 认证成功仍留在 hopPool（不因下游失败被拆）',
      pool.hopPoolRef.has(HOP_A_KEY) === true
    )
    pool.disposeAll()
  }

  // D2 回归：目标机断开后，它在跳板机上开的通道必须从 hopPool 里摘掉（addChannel 只增不删 = 泄漏）
  {
    const { FakeAuthClient, created } = makeAuthFakeClient({
      byHost: {
        'jump-a.example.com': { rounds: [] },
        'target.example.com': { rounds: [] }
      }
    })
    const pool = new RemoteSshPool({
      ClientClass: FakeAuthClient,
      hostKeys: seededHostKeys(BASE_HOST_KEYS),
      writeSshConfig: false,
      supervisor: fastSupervisor
    })
    const first = await pool.connect(jumpBinding)
    check(
      'P14-48 前置：经跳板机连上，跳板机上挂着 1 条转发通道',
      first.ok === true && pool.hopPoolRef.channelCount(HOP_A_KEY) === 1,
      JSON.stringify({ ok: first.ok, channels: pool.hopPoolRef.channelCount(HOP_A_KEY), error: first.error })
    )
    const targetClient = created.find((c) => c.config?.host === 'target.example.com')
    pool.disconnect(jumpBinding.poolKey)
    await new Promise((r) => setTimeout(r, 30))
    check(
      'P14-49 目标机断开后死通道被摘除（hopPool.channels 清零）',
      targetClient.config.sock.destroyed === true && pool.hopPoolRef.channelCount(HOP_A_KEY) === 0,
      JSON.stringify({
        sockDestroyed: targetClient.config.sock.destroyed,
        channels: pool.hopPoolRef.channelCount(HOP_A_KEY)
      })
    )
    check('P14-50 断开目标机不拆跳板机（hop 连接仍在 hopPool）', pool.hopPoolRef.has(HOP_A_KEY) === true)
    pool.disposeAll()
  }

  // 换跳板机必重连（transportKey 含 hops）
  {
    const { FakeAuthClient, created } = makeAuthFakeClient({
      byHost: {
        'jump-a.example.com': { rounds: [] },
        'jump-b.example.com': { rounds: [] },
        'target.example.com': { rounds: [] }
      }
    })
    const pool = new RemoteSshPool({
      ClientClass: FakeAuthClient,
      hostKeys: seededHostKeys(BASE_HOST_KEYS),
      writeSshConfig: false,
      supervisor: fastSupervisor
    })
    const first = await pool.connect(jumpBinding)
    check('P14-25 经跳板机 A 连上', first.ok === true, JSON.stringify(first.error))
    const changed = {
      ...jumpBinding,
      hops: [{ host: 'jump-b.example.com', port: 22, user: 'jumpuser', label: '跳板B' }]
    }
    const second = await pool.connect(changed)
    check(
      'P14-26 换跳板机必重连（transportKey 含 hops）',
      second.ok === true && created.filter((c) => c.config?.host === 'target.example.com').length === 2,
      JSON.stringify({ ok: second.ok, hosts: created.map((c) => c.config?.host), error: second.error })
    )
    check('P14-27 status.via 随绑定更新为跳板B', JSON.stringify(second.status.via) === JSON.stringify(['跳板B']), JSON.stringify(second.status.via))
    const changedPort = {
      ...changed,
      hops: [{ host: 'jump-b.example.com', port: 2222, user: 'jumpuser', label: '跳板B' }]
    }
    const third = await pool.connect(changedPort)
    check(
      'P14-28 改跳板机端口也必重连',
      third.ok === true && created.filter((c) => c.config?.host === 'target.example.com').length === 3,
      JSON.stringify({ ok: third.ok, error: third.error })
    )
    pool.disposeAll()
  }

  // 同 poolKey 并发交互式连接复用 session（只弹一次面板）
  {
    const { FakeAuthClient, created } = makeAuthFakeClient({
      rounds: [[{ prompt: 'Password: ', echo: false }]]
    })
    const pool = new RemoteSshPool({
      ClientClass: FakeAuthClient,
      hostKeys: seededHostKeys(BASE_HOST_KEYS),
      writeSshConfig: false
    })
    const b1 = makeRecordingBridge(baseBinding.poolKey, { answers: [['pw']], sessionId: 's-1' })
    const b2 = makeRecordingBridge(baseBinding.poolKey, { answers: [['pw']], sessionId: 's-2' })
    const [r1, r2] = await Promise.all([
      pool.connect(baseBinding, { interactive: true, bridge: b1 }),
      pool.connect(baseBinding, { interactive: true, bridge: b2 })
    ])
    check(
      'P14-29 同 poolKey 并发交互式连接只拨一次号（session 复用）',
      created.length === 1 && r1.ok === true && r2.ok === true,
      JSON.stringify({ created: created.length, r1: r1.ok, r2: r2.ok })
    )
    check(
      'P14-30 只问了一轮（第二个调用复用同一会话，不重复弹面板）',
      b1.asked.prompts.length === 1 && b2.asked.prompts.length === 0,
      JSON.stringify({ b1: b1.asked.prompts.length, b2: b2.asked.prompts.length })
    )
    pool.disposeAll()
  }

  // 用户取消 → auth-cancelled，且不自动重试
  {
    const { FakeAuthClient, created } = makeAuthFakeClient({
      rounds: [[{ prompt: 'Password: ', echo: false }]]
    })
    const pool = new RemoteSshPool({
      ClientClass: FakeAuthClient,
      hostKeys: seededHostKeys(BASE_HOST_KEYS),
      writeSshConfig: false
    })
    const bridge = makeRecordingBridge(baseBinding.poolKey, { cancel: true })
    const result = await pool.connect(baseBinding, { interactive: true, bridge })
    check(
      'P14-31 用户取消 → auth-cancelled 且不自动重试（只拨一次）',
      result.ok === false && result.code === 'auth-cancelled' && created.length === 1,
      JSON.stringify({ code: result.code, created: created.length })
    )
    check('P14-32 取消后 client 已销毁', created[0].destroyed === true)
    const cancelled = bridge.events.filter((e) => e.kind === 'chain-cancelled')
    check(
      'P14-33 chain-cancelled 事件带 failedAt',
      cancelled.length === 1 && cancelled[0].failedAt?.role === 'target',
      JSON.stringify(cancelled)
    )
    pool.disposeAll()
  }

  /* ============ P15: sshConfig ProxyJump + 常量 + 静态守卫 ============ */
  console.log('\n[P15] sshConfig ProxyJump + hopPool 常量 + 静态守卫')
  {
    const configMod = require(bundle(join(root, 'src/main/remote/sshConfig.ts'), join(work, 'sshConfig2.cjs')))
    const update2 = configMod.updateSSHConfigText
    const base = 'Host other\n  HostName other.example.com\n'
    const noHops = update2(base, { alias: 'mir-remote-t', host: 't.example.com', port: 22, user: 'root' }, '')
    check(
      'P15-1 无 hops 时不写 ProxyJump（stanza 与旧行为一致）',
      noHops.includes('ProxyJump') === false && noHops.includes('Host mir-remote-t'),
      noHops
    )
    const withHops = update2(
      base,
      {
        alias: 'mir-remote-t',
        host: 't.example.com',
        port: 22,
        user: 'root',
        hops: [
          { host: 'jump-a.example.com', port: 2222, user: 'jumpuser' },
          { host: 'jump-b.example.com' }
        ]
      },
      ''
    )
    check(
      'P15-2 hops 非空时追加 ProxyJump（多跳逗号分隔、user@host:port）',
      withHops.includes('  ProxyJump jumpuser@jump-a.example.com:2222,jump-b.example.com:22'),
      withHops
    )
    let message1 = ''
    try {
      update2(base, { alias: 'mir-remote-t', host: 't.example.com', port: 22, user: 'root', hops: [{ host: 'bad host' }] }, '')
    } catch (error) {
      message1 = String(error?.message ?? error)
    }
    check('P15-3 非法跳板机 host 直接拒绝（防换行/空白注入）', /非法 ProxyJump/.test(message1), message1)
    let message2 = ''
    try {
      update2(
        base,
        { alias: 'mir-remote-t', host: 't.example.com', port: 22, user: 'root', hops: [{ host: '-oProxyCommand=x' }] },
        ''
      )
    } catch (error) {
      message2 = String(error?.message ?? error)
    }
    check('P15-4 `-` 开头的跳板机 host 拒绝（防 ssh 选项注入）', /非法 ProxyJump/.test(message2), message2)
    check(
      'P15-5 hopPool 空闲 TTL 缺省 30 分钟、区间夹到 5–120 分钟',
      resolveHopIdleTtl() === 30 * 60_000 &&
        resolveHopIdleTtl(60_000) === 5 * 60_000 &&
        resolveHopIdleTtl(999 * 60_000) === 120 * 60_000,
      JSON.stringify([resolveHopIdleTtl(), resolveHopIdleTtl(60_000), resolveHopIdleTtl(999 * 60_000)])
    )
    check(
      'P15-6 交互式与自动调用的 connectOptionsSignature 不同（不共享 in-flight）',
      cosSig({ interactive: true }) !== cosSig({}) &&
        cosSig({ interactive: true }) === cosSig({ interactive: true }) &&
        cosSig({ interactive: true }) !== cosSig({ acceptFingerprint: 'SHA256:x', interactive: true }),
      JSON.stringify([cosSig({}), cosSig({ interactive: true })])
    )
    check(
      'P15-7 clampAuthDeadline 夹到 30–900 秒',
      clampAuthDeadline(1000) === 30_000 && clampAuthDeadline(10 ** 9) === 900_000,
      JSON.stringify([clampAuthDeadline(1000), clampAuthDeadline(10 ** 9)])
    )
  }
  // 静态守卫（既有断言保留在 remote-agent-exec-selftest 的 P7-6）：src/agent 不得 import ssh2
  {
    const agentDir = join(root, 'src/agent')
    const offenders = []
    let scanned = 0
    if (existsSync(agentDir)) {
      for (const name of readdirSync(agentDir).filter((f) => f.endsWith('.ts'))) {
        const code = readFileSync(join(agentDir, name), 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/(^|[^:])\/\/.*$/gm, '$1')
        scanned += 1
        if (
          /from\s+['"]ssh2['"]/.test(code) ||
          /require\(\s*['"]ssh2['"]\s*\)/.test(code) ||
          /\bRemoteSshPool\b/.test(code)
        ) {
          offenders.push(name)
        }
      }
    }
    check(
      'P15-8 静态守卫：src/agent 不得 import ssh2 / 引用 RemoteSshPool（连接池只在主进程）',
      offenders.length === 0,
      JSON.stringify({ scanned, offenders })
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

console.log(`\n=== remote-project selftest: ${passed} passed, ${failed} failed ===`)
process.exit(failed > 0 ? 1 : 0)

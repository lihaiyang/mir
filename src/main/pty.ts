import * as fs from 'fs'
import { dirname, join } from 'node:path'
import type { IPty } from 'node-pty'
import type { WebContents } from 'electron'
import { app } from 'electron'

interface PtySession {
  proc: IPty
  owner: WebContents | null
  onOwnerDestroyed: (() => void) | null
}

const sessions: Map<string, PtySession> = new Map()

type NodePtyModule = typeof import('node-pty')

let ptyModule: NodePtyModule | null = null
// Absolute path node-pty was actually loaded from — surfaced in spawn error
// messages so "posix_spawnp failed." never again hides a resolution problem.
let ptyLoadedFrom = '<not loaded>'
let ptyModuleDir = '<not loaded>'

/**
 * Load node-pty explicitly from `<appPath>/node_modules/node-pty`.
 *
 * Why not a bare `require('node-pty')`: node-pty's lib/unixTerminal.js derives its
 * spawn-helper path as
 *   path.resolve(__dirname, native.dir + '/spawn-helper').replace('app.asar', 'app.asar.unpacked')
 * That replace() only produces a valid path when `__dirname` sits *inside* app.asar —
 * the asar layer then redirects the unpacked native files under app.asar.unpacked.
 * If NODE_PATH resolution lands on the real `app.asar.unpacked/node_modules/node-pty`
 * copy instead, the replace() rewrites it to `app.asar.unpacked.unpacked/...`, which
 * does not exist → posix_spawnp ENOENT reported as a bare "posix_spawnp failed.".
 * Resolving through app.getAppPath() keeps `__dirname` inside app.asar for both the
 * packaged shell and the hot-updated bundle (app.getAppPath() is still the .asar).
 */
function loadNodePty(): NodePtyModule {
  const candidates: string[] = []
  try {
    const appPath = app.getAppPath()
    if (appPath) candidates.push(join(appPath, 'node_modules', 'node-pty'))
  } catch {
    // app unavailable (e.g. plain-node unit test) — fall through to the implicit path.
  }

  const failures: string[] = []
  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(join(candidate, 'package.json'))) {
        failures.push(`${candidate} (missing)`)
        continue
      }
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require(candidate) as NodePtyModule
      ptyLoadedFrom = candidate
      ptyModuleDir = candidate
      return mod
    } catch (e) {
      failures.push(`${candidate} (${(e as Error).message})`)
      console.error('[pty] failed to load node-pty from', candidate, e)
    }
  }

  // Fallback for layouts where the explicit candidate is not reachable (e.g. an
  // unusual launch mode). Logged loudly: landing here in a packaged build means the
  // asar-relative resolution stopped working and terminal spawn may regress.
  console.warn('[pty] falling back to implicit require("node-pty"); tried:', failures.join(', ') || '<no candidate>')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require('node-pty') as NodePtyModule
  try {
    ptyLoadedFrom = require.resolve('node-pty')
    ptyModuleDir = dirname(dirname(ptyLoadedFrom))
  } catch {
    ptyLoadedFrom = 'node-pty'
    ptyModuleDir = 'node-pty'
  }
  return mod
}

// Loaded lazily: the first PTY is created long after app ready, so app.getAppPath()
// is reliable by then (and device tests / typecheck never pay for the require).
function getPty(): NodePtyModule {
  if (!ptyModule) ptyModule = loadNodePty()
  return ptyModule
}

/** Candidate spawn-helper paths for a node-pty directory (diagnostics only). */
function describePath(p: string): string {
  const parts: string[] = []
  try {
    parts.push(`mode=${(fs.statSync(p).mode & 0o777).toString(8)}`)
  } catch (e) {
    parts.push(`stat=${(e as NodeJS.ErrnoException).code || 'missing'}`)
  }
  // Statting a path inside app.asar answers from the asar header, which hides the
  // fact that the real (unpacked) file is missing on disk — the exact blind spot
  // that made the spawn-helper bug invisible. Always report the on-disk twin too.
  if (p.includes('app.asar')) {
    const diskTwin = p.replace('app.asar', 'app.asar.unpacked')
    try {
      parts.push(`disk=${(fs.statSync(diskTwin).mode & 0o777).toString(8)}`)
    } catch (e) {
      parts.push(`disk=${(e as NodeJS.ErrnoException).code || 'missing'}`)
    }
  }
  return `${p}(${parts.join(',')})`
}

function helperCandidates(nodePtyDir: string): string {
  return [`prebuilds/${process.platform}-${process.arch}/spawn-helper`, 'build/Release/spawn-helper']
    .map((rel) => describePath(join(nodePtyDir, rel)))
    .join(',')
}

/**
 * node-pty's public IPty typings expose neither destroy() nor dispose(), but the
 * UnixTerminal runtime object owns a tty.ReadStream + write queue that must be
 * released explicitly (destroy() closes the read fd and drops the queued writes;
 * kill() alone only signals the shell). Called on both places where a session
 * goes away, so an exited/failed PTY never keeps its master fd open.
 */
function teardownPty(proc: IPty): void {
  const p = proc as IPty & { destroy?: () => void; dispose?: () => void }
  try {
    if (typeof p.destroy === 'function') p.destroy()
    else if (typeof p.dispose === 'function') p.dispose()
  } catch {
    // already torn down / already destroyed
  }
}

function resolveShell(shellPath?: string): string {
  if (shellPath && shellPath.trim()) {
    try {
      if (fs.existsSync(shellPath) && fs.statSync(shellPath).isFile()) return shellPath
    } catch {}
  }
  if (process.platform === 'win32') return 'powershell.exe'
  return process.env.SHELL || '/bin/zsh'
}

// Broadcast to the owning webContents only (guarded), so a destroyed window
// neither throws "Object has been destroyed" nor keeps the closure meaningful.
function safeSend(wc: WebContents | null, channel: string, payload: unknown): void {
  if (wc && !wc.isDestroyed()) {
    wc.send(channel, payload)
  }
}

export function createPtyProcess(id: string, cwd: string, shellPath?: string, sender?: WebContents): void {
  // Same tab id re-created (e.g. restart) — make sure the old process dies.
  closePtyProcess(id)

  const shell = resolveShell(shellPath)
  const env = { ...process.env } as { [key: string]: string }
  // Force UTF-8 so zsh correctly calculates CJK character widths (2 cols each).
  // LC_ALL overrides per-category LC_* and LANG — profile files can't clobber it.
  env.LC_ALL = 'en_US.UTF-8'
  env.LANG = 'en_US.UTF-8'
  env.LC_CTYPE = 'en_US.UTF-8'

  let pty: NodePtyModule
  let proc: IPty
  try {
    pty = getPty()
    proc = pty.spawn(shell, ['-l'], {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd,
      env
    })
  } catch (err) {
    // node-pty collapses every posix_spawn failure into "posix_spawnp failed.";
    // the errno, the shell and the actual node-pty/spawn-helper paths are the only
    // things that make it debuggable — so they go into both the log and the error
    // that propagates to the renderer (which shows it to the user).
    const e = err as NodeJS.ErrnoException
    const detail =
      `shell=${shell} cwd=${cwd} node-pty=${ptyLoadedFrom} ` +
      `spawn-helper=${helperCandidates(ptyModuleDir)} ` +
      `errno=${e?.errno ?? '-'} code=${e?.code ?? '-'} message=${e?.message ?? String(err)}`
    console.error('[pty] spawn failed:', detail, err)
    throw new Error(`Failed to start terminal: ${detail}`)
  }

  // The renderer that asked for this PTY owns it. If that renderer dies
  // (crash / window closed) it can no longer send pty:close — kill the shell
  // ourselves so neither the child process nor the session leaks.
  const owner = sender && !sender.isDestroyed() ? sender : null
  let onOwnerDestroyed: (() => void) | null = null
  if (owner) {
    onOwnerDestroyed = () => closePtyProcess(id)
    owner.once('destroyed', onOwnerDestroyed)
  }

  sessions.set(id, { proc, owner, onOwnerDestroyed })

  proc.onData((data: string) => {
    safeSend(owner, `pty:data:${id}`, data)
  })

  proc.onExit(({ exitCode }) => {
    const s = sessions.get(id)
    if (s) {
      if (s.onOwnerDestroyed && s.owner) {
        s.owner.removeListener('destroyed', s.onOwnerDestroyed)
      }
      sessions.delete(id)
    }
    // Release the pty's tty.ReadStream + queued writes as soon as the child is
    // gone; without this every exited shell keeps its master fd open until the
    // main process quits.
    teardownPty(proc)
    // A destroyed owner may still be ref-counted by Electron briefly; send to
    // it only if alive, otherwise nothing (no other window expects this channel).
    const wc = s?.owner ?? owner
    if (wc && !wc.isDestroyed()) {
      wc.send(`pty:exit:${id}`, exitCode)
    }
  })
}

export function writePtyProcess(id: string, data: string): void {
  const s = sessions.get(id)
  if (!s) {
    // Data for a PTY that never started (spawn failure) or already exited:
    // visible instead of a silent drop, so "terminal echoes nothing" is traceable.
    console.warn(`[pty] write to unknown session id=${id} bytes=${data.length}`)
    return
  }
  s.proc.write(data)
}

export function resizePtyProcess(id: string, cols: number, rows: number): void {
  sessions.get(id)?.proc.resize(cols, rows)
}

export function closePtyProcess(id: string): void {
  const s = sessions.get(id)
  if (!s) return
  if (s.onOwnerDestroyed && s.owner) {
    try { s.owner.removeListener('destroyed', s.onOwnerDestroyed) } catch {}
  }
  try { s.proc.kill() } catch {}
  teardownPty(s.proc)
  sessions.delete(id)
}

// Last-resort sweep: kill every shell on app quit so no zsh orphans survive
// the main process.
export function killAllPtyProcesses(): void {
  for (const id of Array.from(sessions.keys())) {
    closePtyProcess(id)
  }
}

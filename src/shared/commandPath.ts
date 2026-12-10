/**
 * 跨平台 / 打包版命令与 PATH 解析工具（main 进程与 mir-harness 进程共用）。
 *
 * 背景：macOS / Linux 从 GUI（Finder / Dock / 桌面快捷方式）启动打包版 Electron 应用时，
 * 主进程并不会继承用户在 `~/.zshrc`、`~/.bashrc` 中配置的 nvm / homebrew / volta / fnm PATH；
 * `zsh -l -c` 仅读取 `.zprofile` 而不读取 `.zshrc`。因此直接 `spawn('node', ...)` 会报 ENOENT。
 *
 * 本模块提供：
 * 1. `collectAugmentedPathDirs`：组合当前 env.PATH 与常见 bin 目录（homebrew / nvm / volta / fnm / ~/.local/bin 等）；
 * 2. `resolveExecutable`：在给定 env.PATH + 常见 bin 目录中查找可执行文件（兼容 Windows `.exe`/`.cmd`/`.bat` 与 PATHEXT）；
 * 3. `buildAugmentedPathEnv`：构造补全了常见 bin 目录的 PATH 字符串（不覆盖原有顺序，仅追加缺失目录）。
 */
import { accessSync, constants, existsSync, readdirSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { basename, delimiter, isAbsolute, join } from 'node:path'

const WIN_DEFAULT_PATHEXT = ['.EXE', '.CMD', '.BAT', '.COM']

const PATH_MARKER = '__MIR_SHELL_PATH__'
let cachedShellPath: string | null | undefined
let shellPathWarmupPromise: Promise<string | undefined> | null = null

function buildShellPathCandidates(): Array<{ shell: string; args: string[] }> {
  const candidates: Array<{ shell: string; args: string[] }> = []
  const envShell = process.env.SHELL?.trim()
  const addShell = (sh: string): void => {
    const name = basename(sh).replace(/\.exe$/i, '')
    if (name === 'zsh' || name === 'bash' || name === 'ksh') {
      candidates.push({ shell: sh, args: ['-l', '-i', '-c', `printf "${PATH_MARKER}=%s\\n" "$PATH"`] })
    } else if (name === 'fish') {
      candidates.push({ shell: sh, args: ['-l', '-c', `printf "${PATH_MARKER}=%s\\n" (string join : $PATH)`] })
    } else {
      candidates.push({ shell: sh, args: ['-l', '-c', `printf "${PATH_MARKER}=%s\\n" "$PATH"`] })
    }
  }
  if (envShell && existsSync(envShell)) addShell(envShell)
  for (const fallback of ['/bin/zsh', '/bin/bash', '/bin/sh']) {
    if (fallback !== envShell && existsSync(fallback)) addShell(fallback)
  }
  return candidates
}

function extractMarkedPath(stdout: string): string | undefined {
  const lines = stdout.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const idx = lines[i].indexOf(`${PATH_MARKER}=`)
    if (idx >= 0) {
      const extracted = lines[i].slice(idx + PATH_MARKER.length + 1).trim()
      if (extracted) return extracted
    }
  }
  return undefined
}

function probeShellPathAsync(shell: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      shell,
      args,
      {
        encoding: 'utf8',
        timeout: 2000,
        env: {
          ...process.env,
          // 避免部分 oh-my-zsh / p10k / prompt 插件在非 TTY 下交互卡住或等待自动更新
          DISABLE_AUTO_UPDATE: 'true',
          ZSH_DISABLE_COMPFIX: 'true'
        }
      },
      (err, stdout) => {
        if (err || typeof stdout !== 'string') {
          resolve(undefined)
          return
        }
        resolve(extractMarkedPath(stdout))
      }
    )
  })
}

/**
 * 异步预热用户交互式登录 shell 的完整 PATH（读取 `.zprofile` + `.zshrc` / `.bash_profile` + `.bashrc`）。
 * 绝不阻塞主进程事件循环；多次调用复用同一个进行中的 Promise，探测完成后写入进程内缓存。
 * Windows 直接返回 undefined。
 */
export function warmupShellPath(): Promise<string | undefined> {
  if (process.platform === 'win32') return Promise.resolve(undefined)
  if (cachedShellPath !== undefined) return Promise.resolve(cachedShellPath ?? undefined)
  if (shellPathWarmupPromise) return shellPathWarmupPromise

  shellPathWarmupPromise = (async () => {
    const candidates = buildShellPathCandidates()
    for (const cand of candidates) {
      const extracted = await probeShellPathAsync(cand.shell, cand.args)
      if (extracted) {
        cachedShellPath = extracted
        return extracted
      }
    }
    cachedShellPath = null
    return undefined
  })().finally(() => {
    shellPathWarmupPromise = null
  })

  return shellPathWarmupPromise
}

/**
 * 同步获取用户 shell PATH（永不阻塞主进程）：
 * - 若异步预热已完成并命中，直接返回缓存的完整 shell PATH；
 * - 若尚未拿到异步结果，立即触发后台 `warmupShellPath()`，并快速返回 `process.env.PATH` 与 well-known bin 目录的合并结果；
 * - Windows 直接返回 undefined。
 */
export function getShellPath(): string | undefined {
  if (process.platform === 'win32') return undefined
  if (cachedShellPath !== undefined) {
    if (cachedShellPath) return cachedShellPath
    return buildAugmentedPathEnv(process.env) || undefined
  }
  void warmupShellPath()
  return buildAugmentedPathEnv(process.env) || undefined
}

/** 比较两个 semver / 版本目录名（如 v22.21.0 vs v24.11.1），降序排列 */
function compareVersionDesc(a: string, b: string): number {
  const parse = (v: string): number[] =>
    v
      .replace(/^v/i, '')
      .split(/[.-]/)
      .slice(0, 3)
      .map((part) => {
        const n = Number.parseInt(part, 10)
        return Number.isFinite(n) ? n : 0
      })
  const pa = parse(a)
  const pb = parse(b)
  for (let i = 0; i < 3; i += 1) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0)
    if (diff !== 0) return diff
  }
  return b.localeCompare(a)
}

function isExecutableFile(filePath: string, isWin: boolean): boolean {
  try {
    accessSync(filePath, isWin ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

function hasPathSeparator(command: string): boolean {
  return command.includes('/') || command.includes('\\')
}

function listSubdirBins(parentDir: string, suffixParts: string[]): string[] {
  try {
    if (!existsSync(parentDir)) return []
    const entries = readdirSync(parentDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() || e.isSymbolicLink())
      .map((e) => e.name)
      .sort(compareVersionDesc)
    const bins: string[] = []
    for (const entry of entries) {
      const candidate = join(parentDir, entry, ...suffixParts)
      if (existsSync(candidate)) bins.push(candidate)
    }
    return bins
  } catch {
    return []
  }
}

/**
 * 收集补充的常见工具 bin 目录（按优先级排序，仅返回实际存在的目录）。
 * - macOS / Linux: Homebrew、nvm（按版本降序取最新）、fnm、volta、mise/asdf、~/.local/bin、~/.bun/bin、~/.cargo/bin、/usr/local/bin 等
 * - Windows: nvm4w / volta / fnm / scoop / Program Files/nodejs 等常见目录
 */
export function getWellKnownBinDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = env.HOME || env.USERPROFILE || homedir()
  const dirs: string[] = []
  const seen = new Set<string>()
  const add = (dir: string | undefined): void => {
    if (!dir) return
    const trimmed = dir.trim()
    if (!trimmed || seen.has(trimmed)) return
    if (existsSync(trimmed)) {
      seen.add(trimmed)
      dirs.push(trimmed)
    }
  }

  if (process.platform === 'win32') {
    const appData = env.APPDATA || (home ? join(home, 'AppData', 'Roaming') : '')
    const localAppData = env.LOCALAPPDATA || (home ? join(home, 'AppData', 'Local') : '')
    const programFiles = env.ProgramFiles || 'C:\\Program Files'
    const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    add(env.NVM_SYMLINK)
    add(join(programFiles, 'nodejs'))
    add(join(programFilesX86, 'nodejs'))
    add(env.VOLTA_HOME ? join(env.VOLTA_HOME, 'bin') : undefined)
    if (localAppData) {
      add(join(localAppData, 'Volta', 'bin'))
      add(join(localAppData, 'fnm_multishells'))
      add(join(localAppData, 'Programs', 'nodejs'))
    }
    if (appData) {
      add(join(appData, 'npm'))
      add(join(appData, 'nvm'))
    }
    if (home) {
      add(join(home, 'scoop', 'shims'))
      add(join(home, '.local', 'bin'))
      add(join(home, '.cargo', 'bin'))
    }
    return dirs
  }

  // POSIX (macOS / Linux)
  add('/opt/homebrew/bin')
  add('/opt/homebrew/sbin')
  add('/usr/local/bin')
  add('/usr/bin')
  add('/bin')

  // Volta / Mise / asdf / Bun / Cargo / local
  add(env.VOLTA_HOME ? join(env.VOLTA_HOME, 'bin') : undefined)
  if (home) {
    add(join(home, '.volta', 'bin'))
    add(join(home, '.local', 'bin'))
    add(join(home, '.bun', 'bin'))
    add(join(home, '.npm-global', 'bin'))
    add(join(home, '.cargo', 'bin'))
    add(join(home, '.asdf', 'shims'))
    add(join(home, '.local', 'share', 'mise', 'shims'))
    add(join(home, 'bin'))
  }

  // fnm
  const fnmDir = env.FNM_DIR || (home ? join(home, '.local', 'share', 'fnm') : '')
  if (fnmDir) {
    add(join(fnmDir, 'aliases', 'default', 'bin'))
    for (const b of listSubdirBins(join(fnmDir, 'node-versions'), ['installation', 'bin'])) add(b)
  }
  if (home) {
    const legacyFnm = join(home, '.fnm')
    add(join(legacyFnm, 'aliases', 'default', 'bin'))
    for (const b of listSubdirBins(join(legacyFnm, 'node-versions'), ['installation', 'bin'])) add(b)
  }

  // nvm（取最新安装版本优先）
  const nvmDir = env.NVM_DIR || (home ? join(home, '.nvm') : '')
  if (nvmDir) {
    for (const b of listSubdirBins(join(nvmDir, 'versions', 'node'), ['bin'])) add(b)
  }

  // Linux snap / nix / linuxbrew
  if (process.platform === 'linux') {
    add('/home/linuxbrew/.linuxbrew/bin')
    add('/snap/bin')
  }

  return dirs
}

/**
 * 合并当前 PATH 与常见 bin 目录，返回去重后的目录列表（当前 PATH 优先）。
 */
export function collectAugmentedPathDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const pathRaw = env.PATH ?? env.Path ?? ''
  const result: string[] = []
  const seen = new Set<string>()
  const isWin = process.platform === 'win32'

  const push = (dir: string): void => {
    const trimmed = dir.trim()
    if (!trimmed) return
    const key = isWin ? trimmed.toLowerCase() : trimmed
    if (seen.has(key)) return
    seen.add(key)
    result.push(trimmed)
  }

  for (const dir of pathRaw.split(delimiter)) push(dir)
  for (const dir of getWellKnownBinDirs(env)) push(dir)
  return result
}

/**
 * 返回补全常见 bin 目录后的 PATH 字符串（保留原有 PATH 顺序，追加缺失目录）。
 */
export function buildAugmentedPathEnv(env: NodeJS.ProcessEnv = process.env): string {
  return collectAugmentedPathDirs(env).join(delimiter)
}

function getWinExtensions(env: NodeJS.ProcessEnv): string[] {
  const raw = env.PATHEXT || process.env.PATHEXT
  if (!raw) return ['', ...WIN_DEFAULT_PATHEXT]
  const parsed = raw
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
  return ['', ...(parsed.length > 0 ? parsed : WIN_DEFAULT_PATHEXT)]
}

/**
 * 在 `env.PATH`（以及回退的 `process.env.PATH` + 常见 bin 目录）中解析命令路径。
 * - 若 `command` 是绝对路径或包含路径分隔符，直接校验并返回（找不到返回 undefined）。
 * - Windows 下会依次探测 `''` 与 `PATHEXT`（`.EXE`/`.CMD`/`.BAT` 等）。
 * - 找不到时返回 `undefined`。
 */
export function resolveExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const trimmed = command.trim()
  if (!trimmed) return undefined
  const isWin = process.platform === 'win32'
  const exts = isWin ? getWinExtensions(env) : ['']

  if (isAbsolute(trimmed) || hasPathSeparator(trimmed)) {
    for (const ext of exts) {
      const candidate = ext && !trimmed.toLowerCase().endsWith(ext.toLowerCase()) ? `${trimmed}${ext}` : trimmed
      if (isExecutableFile(candidate, isWin)) return candidate
    }
    return undefined
  }

  // 合并 env.PATH 与 process.env.PATH，再追加 shell PATH 与常见 bin 目录
  const mergedEnv: NodeJS.ProcessEnv = { ...process.env }
  const parts: string[] = []
  if (env.PATH) parts.push(env.PATH)
  if (env.Path) parts.push(env.Path)
  if (process.env.PATH && process.env.PATH !== env.PATH) parts.push(process.env.PATH)
  if (process.env.Path && process.env.Path !== env.Path) parts.push(process.env.Path)
  const shellPath = getShellPath()
  if (shellPath) parts.push(shellPath)
  if (parts.length > 0) mergedEnv.PATH = parts.join(delimiter)
  const searchDirs = collectAugmentedPathDirs(mergedEnv)

  for (const dir of searchDirs) {
    for (const ext of exts) {
      const candidate = join(dir, `${trimmed}${ext}`)
      if (isExecutableFile(candidate, isWin)) return candidate
    }
  }
  return undefined
}

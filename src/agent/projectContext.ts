/**
 * MIR Harness 项目感知上下文构建器。
 *
 * 自动读取项目根目录的：
 * - `.mir/rules.md` / `.mir/rules.txt` / `.cursorrules`（项目级 Agent 行为规则）
 * - `package.json` / `Cargo.toml` / `pyproject.toml`（项目元信息与脚本）
 * - 顶层目录结构摘要（忽略 node_modules / .git / out / dist 等）
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { projectMemoryPromptSlice } from '../main/assistant/projectMemory'
import { loadPluginRules } from './pluginContext'

const SKIP_DIRS = new Set(['node_modules', '.git', 'out', 'dist', 'release', '.next', '.cache', 'target', '__pycache__'])
const RULE_FILES = ['.mir/rules.md', '.mir/rules.txt', '.cursorrules', 'AGENTS.md', 'CLAUDE.md']
const MAX_RULE_CHARS = 3000

export function buildProjectContext(cwd: string): string {
  if (!cwd || !existsSync(cwd)) return ''
  const sections: string[] = []

  // 1. 项目概览（顶层文件/目录）
  try {
    const entries = readdirSync(cwd, { withFileTypes: true })
      .filter((e) => !SKIP_DIRS.has(e.name) && !e.name.startsWith('.DS_Store'))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .slice(0, 40)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    if (entries.length > 0) {
      sections.push(`项目顶层结构：\n${entries.join(', ')}`)
    }
  } catch {
    // ignore
  }

  // 2. 项目清单（package.json）
  const pkgPath = join(cwd, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as {
        name?: string
        version?: string
        scripts?: Record<string, string>
        dependencies?: Record<string, string>
        devDependencies?: Record<string, string>
      }
      const info: string[] = []
      if (pkg.name) info.push(`包名: ${pkg.name}${pkg.version ? `@${pkg.version}` : ''}`)
      if (pkg.scripts && Object.keys(pkg.scripts).length > 0) {
        info.push(`脚本: ${Object.keys(pkg.scripts).slice(0, 12).join(', ')}`)
      }
      const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).slice(0, 15)
      if (deps.length > 0) info.push(`主要依赖: ${deps.join(', ')}`)
      if (info.length > 0) sections.push(`package.json 摘要：\n${info.join('\n')}`)
    } catch {
      // ignore
    }
  }

  // 3. 项目级规则文件（.mir/rules.md 等）
  for (const rel of RULE_FILES) {
    const full = join(cwd, rel)
    if (!existsSync(full)) continue
    try {
      const stat = statSync(full)
      if (!stat.isFile()) continue
      const content = readFileSync(full, 'utf-8').trim()
      if (!content) continue
      const clipped = content.length > MAX_RULE_CHARS
        ? `${content.slice(0, MAX_RULE_CHARS)}\n…（规则已截断）`
        : content
      sections.push(`项目规则 (${rel})：\n${clipped}`)
      break
    } catch {
      // ignore
    }
  }

  // 4. 已启用插件声明的 Rules
  for (const pr of loadPluginRules()) {
    sections.push(`插件规则 (${pr.pluginName} · ${pr.relPath})：\n${pr.content}`)
  }

  // 5. 项目级记忆（Mirai project memory，存于 ~/.mir/project-memory/，绝不写进项目仓库）
  //    仅非主会话会走到 buildProjectContext（见 agent.ts systemMessage），主会话不注入项目记忆。
  try {
    const mem = projectMemoryPromptSlice(cwd)
    if (mem.text) {
      sections.push(
        `项目记忆 (Mirai project memory · ${mem.path})：\n${mem.text}${mem.notice ? `\n${mem.notice}` : ''}`
      )
    }
  } catch {
    // ignore：项目记忆读不到不影响其它上下文
  }

  return sections.join('\n\n')
}

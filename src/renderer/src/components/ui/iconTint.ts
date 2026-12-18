/**
 * 图标「柔和彩色」模式的语义分组（设置 → 外观 → 图标配色 = 柔和彩色 时生效）。
 *
 * 分组只决定一个 CSS 变量名（`--icon-hue-<group>`），真正的色值定义在
 * `assets/main.css` 的暗/亮两套主题变量里 —— 组件里不硬编码任何色值。
 * 中性模式（默认）不使用分组，图标只有单一克制的中性色 + 极少量提升（`--icon-lift`）。
 */

export type IconTintGroup = 'nav' | 'dev' | 'action' | 'file' | 'ai' | 'status'

const GROUP_OF_NAME: Record<string, IconTintGroup> = {
  // 导航 / 面板结构
  'chevron-left': 'nav',
  'chevron-right': 'nav',
  'chevron-down': 'nav',
  'chevron-up': 'nav',
  'chevrons-left': 'nav',
  'chevrons-right': 'nav',
  'arrow-up': 'nav',
  'arrow-down': 'nav',
  'arrow-left': 'nav',
  'arrow-right': 'nav',
  search: 'nav',
  home: 'nav',
  'external-link': 'nav',
  'panel-left': 'nav',
  'panel-right': 'nav',
  'panel-top': 'nav',
  columns: 'nav',
  rows: 'nav',
  layout: 'nav',
  maximize: 'nav',
  minimize: 'nav',
  more: 'nav',
  'more-vertical': 'nav',
  command: 'nav',
  keyboard: 'nav',
  settings: 'nav',
  sliders: 'nav',
  wrench: 'nav',
  eye: 'nav',
  'eye-off': 'nav',
  // 开发 / 终端 / 版本控制
  terminal: 'dev',
  'git-branch': 'dev',
  code: 'dev',
  diff: 'dev',
  cpu: 'dev',
  globe: 'dev',
  layers: 'dev',
  // 文件 / 内容
  file: 'file',
  'file-text': 'file',
  'file-plus': 'file',
  folder: 'file',
  'folder-open': 'file',
  'folder-plus': 'file',
  'book-open': 'file',
  copy: 'file',
  edit: 'file',
  bookmark: 'file',
  star: 'file',
  pin: 'file',
  // 动作
  plus: 'action',
  minus: 'action',
  x: 'action',
  check: 'action',
  rotate: 'action',
  refresh: 'action',
  trash: 'action',
  download: 'action',
  upload: 'action',
  send: 'action',
  play: 'action',
  pause: 'action',
  // AI / 智能
  sparkles: 'ai',
  robot: 'ai',
  zap: 'ai',
  activity: 'ai',
  radio: 'ai',
  sun: 'ai',
  // 状态 / 安全
  'alert-triangle': 'status',
  info: 'status',
  'check-circle': 'status',
  'x-circle': 'status',
  shield: 'status',
  timer: 'status',
  bell: 'status',
  plugin: 'status'
}

/**
 * 取某个图标名在「柔和彩色」下应使用的色相变量；未知 name 返回 ''（退回中性提升色）。
 */
export function iconHueVarOf(name: string): string {
  const group = GROUP_OF_NAME[name]
  return group ? `var(--icon-hue-${group})` : ''
}

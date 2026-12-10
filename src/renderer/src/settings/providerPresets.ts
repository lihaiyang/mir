/**
 * 服务商快捷预设（Phase 2 工作流 A）。
 *
 * ⚠️ 纯前端展示数据：**只**用于「模型与接口」页把接口地址一键填好，
 * 不参与配置解析，也不改 `src/shared/harness.ts`（那里是主进程 / agent / 渲染器三端
 * 共用的配置模型，改动会牵连存储格式）。
 *
 * 约定：
 * - `apiBase` 必须是 **OpenAI 兼容**的根地址（MIR Harness 走 `/chat/completions`）；
 * - `keyPlaceholder` 只写示例格式（如 `sk-...`），**绝不能写真实密钥**；
 * - `consoleUrl` 用系统默认浏览器打开，方便用户去申请 Key；
 * - 标签与说明走 `settingsV2.ai.presets.*` i18n key，zh-CN / en 必须齐平。
 */

export interface ProviderPreset {
  id: string
  /** 展示名 i18n key */
  labelKey: string
  /** 补充说明 i18n key（可选） */
  hintKey?: string
  /** OpenAI 兼容根地址；`custom` 项为空串 */
  apiBase: string
  /** API Key 输入框 placeholder（示例格式，不含真实密钥） */
  keyPlaceholder: string
  /** 控制台 / 申请 Key 的地址（可选） */
  consoleUrl?: string
  /** 是否为「自定义」占位项：点击只聚焦输入框，不改写地址 */
  custom?: boolean
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'deepseek',
    labelKey: 'settingsV2.ai.presets.deepseek',
    apiBase: 'https://api.deepseek.com/v1',
    keyPlaceholder: 'sk-...',
    consoleUrl: 'https://platform.deepseek.com/api_keys'
  },
  {
    id: 'openai',
    labelKey: 'settingsV2.ai.presets.openai',
    apiBase: 'https://api.openai.com/v1',
    keyPlaceholder: 'sk-...',
    consoleUrl: 'https://platform.openai.com/api-keys'
  },
  {
    id: 'moonshot',
    labelKey: 'settingsV2.ai.presets.moonshot',
    apiBase: 'https://api.moonshot.cn/v1',
    keyPlaceholder: 'sk-...',
    consoleUrl: 'https://platform.moonshot.cn/console/api-keys'
  },
  {
    id: 'zhipu',
    labelKey: 'settingsV2.ai.presets.zhipu',
    apiBase: 'https://open.bigmodel.cn/api/paas/v4',
    keyPlaceholder: 'xxxxx.xxxxx',
    consoleUrl: 'https://open.bigmodel.cn/usercenter/apikeys'
  },
  {
    id: 'dashscope',
    labelKey: 'settingsV2.ai.presets.dashscope',
    apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    keyPlaceholder: 'sk-...',
    consoleUrl: 'https://bailian.console.aliyun.com/'
  },
  {
    id: 'siliconflow',
    labelKey: 'settingsV2.ai.presets.siliconflow',
    apiBase: 'https://api.siliconflow.cn/v1',
    keyPlaceholder: 'sk-...',
    consoleUrl: 'https://cloud.siliconflow.cn/account/ak'
  },
  {
    id: 'openrouter',
    labelKey: 'settingsV2.ai.presets.openrouter',
    apiBase: 'https://openrouter.ai/api/v1',
    keyPlaceholder: 'sk-or-...',
    consoleUrl: 'https://openrouter.ai/keys'
  },
  {
    id: 'ollama',
    labelKey: 'settingsV2.ai.presets.ollama',
    hintKey: 'settingsV2.ai.presets.ollamaHint',
    apiBase: 'http://127.0.0.1:11434/v1',
    keyPlaceholder: 'ollama',
    consoleUrl: 'https://ollama.com/download'
  },
  {
    id: 'custom',
    labelKey: 'settingsV2.ai.presets.custom',
    apiBase: '',
    keyPlaceholder: 'sk-...',
    custom: true
  }
]

function normalizeBase(value: string): string {
  return value.trim().replace(/\/+$/, '').toLowerCase()
}

/** 当前地址命中的预设（用于高亮 chip）；没有命中返回 `custom` 项。 */
export function matchProviderPreset(apiBase: string): ProviderPreset | undefined {
  const target = normalizeBase(apiBase)
  if (!target) return PROVIDER_PRESETS.find((preset) => preset.custom)
  const hit = PROVIDER_PRESETS.find(
    (preset) => !preset.custom && normalizeBase(preset.apiBase) === target
  )
  return hit ?? PROVIDER_PRESETS.find((preset) => preset.custom)
}

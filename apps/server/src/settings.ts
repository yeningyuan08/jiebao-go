import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export interface Settings {
  deepseekApiKey?: string
}

/** data/settings.json 路径（.gitignore 已含 data/） */
export function settingsPath(root: string): string {
  return path.join(root, 'data', 'settings.json')
}

/** 读取设置；文件不存在或 JSON 损坏时回退空对象不崩 */
export function readSettings(root: string): Settings {
  try {
    const parsed = JSON.parse(readFileSync(settingsPath(root), 'utf8')) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    return parsed as Settings
  } catch {
    return {}
  }
}

/** 合并写入，返回合并后的完整设置；写路径使缓存失效 */
export function writeSettings(root: string, partial: Partial<Settings>): Settings {
  const merged = { ...readSettings(root), ...partial }
  mkdirSync(path.dirname(settingsPath(root)), { recursive: true })
  // M-4：API key 文件仅本人可读写
  writeFileSync(settingsPath(root), JSON.stringify(merged, null, 2) + '\n', { mode: 0o600 })
  invalidateSettingsCache()
  return merged
}

// ---------- 读取缓存（M7 审查 Minor 4：WS 热路径不再每消息 readFileSync 读盘） ----------

let settingsCache: { deepseekApiKey: string | null } | null = null

/** 缓存读盘结果；外部直接改文件不感知，写路径（writeSettings）与手动失效后重读 */
export function readSettingsCached(root: string): { deepseekApiKey: string | null } {
  if (!settingsCache) {
    settingsCache = { deepseekApiKey: getDeepseekApiKey(readSettings(root)) }
  }
  return settingsCache
}

export function invalidateSettingsCache(): void {
  settingsCache = null
}

/** 有效 DeepSeek API key：设置文件优先，DEEPSEEK_API_KEY 环境变量兜底；显式空字符串视为无 key（清空后不再兜底） */
export function getDeepseekApiKey(settings: Settings): string | null {
  const value = settings.deepseekApiKey ?? process.env.DEEPSEEK_API_KEY ?? null
  return value ? value : null
}

/** 掩码：仅保留末 4 位（sk-…xxxx）；≤4 字符不泄尾缀（'sk-…'）；非 sk- 前缀不伪造（…xxxx）；无 key 返回 null */
export function maskApiKey(key: string | null | undefined): string | null {
  if (!key) return null
  if (key.length <= 4) return 'sk-…'
  return key.startsWith('sk-') ? `sk-…${key.slice(-4)}` : `…${key.slice(-4)}`
}

/** POST /api/settings 请求体大小上限（超出 413，M4 Minor 5） */
export const SETTINGS_BODY_LIMIT = 1024

export type SettingsBodyResult = { value: Partial<Settings> } | { status: number; error: string }

/**
 * POST /api/settings 请求体解析（M4 Minor 5 修正）：白名单过滤（只接受
 * deepseekApiKey 键，未知键静默丢弃）、大小上限（413）、非字符串值拒绝（400）。
 */
export function parseSettingsBody(body: string): SettingsBodyResult {
  if (Buffer.byteLength(body, 'utf8') > SETTINGS_BODY_LIMIT) {
    return { status: 413, error: '请求体过大' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return { status: 400, error: '请求体不是合法 JSON' }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { status: 400, error: '请求体须为 JSON 对象' }
  }
  const record = parsed as Record<string, unknown>
  if (!('deepseekApiKey' in record)) return { value: {} }
  const key = record['deepseekApiKey']
  if (typeof key !== 'string') return { status: 400, error: 'deepseekApiKey 须为字符串' }
  return { value: { deepseekApiKey: key } } // 白名单：未知键丢弃
}

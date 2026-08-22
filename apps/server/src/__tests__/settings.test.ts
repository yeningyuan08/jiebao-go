import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  SETTINGS_BODY_LIMIT,
  getDeepseekApiKey,
  invalidateSettingsCache,
  maskApiKey,
  parseSettingsBody,
  readSettingsCached,
  settingsPath,
  writeSettings,
} from '../settings.js'

beforeEach(() => {
  invalidateSettingsCache() // 模块级缓存：用例间隔离
})

describe('maskApiKey（M4 Minor 4 修正）', () => {
  it('无 key 返回 null', () => {
    expect(maskApiKey(null)).toBeNull()
    expect(maskApiKey(undefined)).toBeNull()
    expect(maskApiKey('')).toBeNull()
  })

  it('常规 sk- 前缀 key 仅保留末 4 位', () => {
    expect(maskApiKey('sk-abcdef123456')).toBe('sk-…3456')
  })

  it('≤4 字符 key 不泄尾缀（整串泄漏修复）', () => {
    expect(maskApiKey('abc')).toBe('sk-…')
    expect(maskApiKey('abcd')).toBe('sk-…')
  })

  it('非 sk- 前缀 key 前缀通用化（不伪造 sk-）', () => {
    expect(maskApiKey('deepseek-12345678')).toBe('…5678')
  })
})

describe('parseSettingsBody（M4 Minor 5 修正：白名单 + 大小上限）', () => {
  it('合法对象 → 仅保留白名单键 deepseekApiKey（未知键丢弃）', () => {
    const r = parseSettingsBody('{"deepseekApiKey":"sk-test-1234","junk":1,"other":"x"}')
    expect(r).toEqual({ value: { deepseekApiKey: 'sk-test-1234' } })
  })

  it('超过大小上限 → 413', () => {
    const huge = JSON.stringify({ deepseekApiKey: 'x'.repeat(SETTINGS_BODY_LIMIT + 100) })
    expect(parseSettingsBody(huge)).toEqual({ status: 413, error: '请求体过大' })
  })

  it('坏 JSON → 400；非对象 → 400', () => {
    expect(parseSettingsBody('{broken')).toEqual({ status: 400, error: '请求体不是合法 JSON' })
    expect(parseSettingsBody('[1,2]')).toEqual({ status: 400, error: '请求体须为 JSON 对象' })
    expect(parseSettingsBody('null')).toEqual({ status: 400, error: '请求体须为 JSON 对象' })
  })

  it('deepseekApiKey 非字符串值拒绝', () => {
    expect(parseSettingsBody('{"deepseekApiKey":123}')).toEqual({ status: 400, error: 'deepseekApiKey 须为字符串' })
    expect(parseSettingsBody('{"deepseekApiKey":null}')).toEqual({ status: 400, error: 'deepseekApiKey 须为字符串' })
  })

  it('无 deepseekApiKey 键（空对象/仅未知键）→ 空 value（无害合并）', () => {
    expect(parseSettingsBody('{}')).toEqual({ value: {} })
    expect(parseSettingsBody('{"junk":1}')).toEqual({ value: {} })
  })

  it('空字符串 key 允许（清空 key 场景）', () => {
    expect(parseSettingsBody('{"deepseekApiKey":""}')).toEqual({ value: { deepseekApiKey: '' } })
  })
})

describe('settings 缓存（M7 审查 Minor 4：WS 热路径不再每消息读盘）', () => {
  it('readSettingsCached 缓存读盘结果；writeSettings 写路径失效重读', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'jiebao-settings-'))
    try {
      writeSettings(root, { deepseekApiKey: 'sk-a' }) // 初始写（建目录）
      expect(readSettingsCached(root).deepseekApiKey).toBe('sk-a')
      // 外部改文件（不经写路径）：缓存不变（证明不重复读盘）
      writeFileSync(settingsPath(root), JSON.stringify({ deepseekApiKey: 'sk-b' }))
      expect(readSettingsCached(root).deepseekApiKey).toBe('sk-a')
      // 写路径（POST /api/settings）→ 缓存失效重读
      writeSettings(root, { deepseekApiKey: 'sk-c' })
      expect(readSettingsCached(root).deepseekApiKey).toBe('sk-c')
      expect(invalidateSettingsCache()).toBeUndefined() // 手动失效可用
      expect(readSettingsCached(root).deepseekApiKey).toBe('sk-c')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  // Windows 无 POSIX 权限位（0o600 语义由用户目录 ACL 承担），仅 POSIX 平台断言
  it.skipIf(process.platform === 'win32')(
    'writeSettings 落盘权限 0o600（M-4：API key 文件仅本人可读写）',
    () => {
      const root = mkdtempSync(path.join(tmpdir(), 'jiebao-settings-'))
      try {
        writeSettings(root, { deepseekApiKey: 'sk-secret' })
        const mode = statSync(settingsPath(root)).mode & 0o777
        expect(mode).toBe(0o600)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
  )
})

describe('getDeepseekApiKey', () => {
  it('设置文件优先；显式空字符串视为无 key（清空后不再兜底环境变量）', () => {
    const prev = process.env.DEEPSEEK_API_KEY
    process.env.DEEPSEEK_API_KEY = 'sk-from-env'
    try {
      expect(getDeepseekApiKey({ deepseekApiKey: 'sk-from-file' })).toBe('sk-from-file')
      expect(getDeepseekApiKey({ deepseekApiKey: '' })).toBeNull() // 显式清空：拦截 env 兜底
      expect(getDeepseekApiKey({})).toBe('sk-from-env')
      expect(getDeepseekApiKey({})).not.toBeNull()
    } finally {
      if (prev === undefined) delete process.env.DEEPSEEK_API_KEY
      else process.env.DEEPSEEK_API_KEY = prev
    }
  })
})

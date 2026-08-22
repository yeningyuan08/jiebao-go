import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveKatagoBinary, resolveKatagoBinaryOrDefault } from '../config.js'

/** 临时目录池，用例结束统一清理 */
let dirs: string[] = []

function tempRoot(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), 'jiebao-config-'))
  dirs.push(d)
  return d
}

afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
  dirs = []
})

describe('resolveKatagoBinary（跨平台解析优先级）', () => {
  it('环境变量 KATAGO_BIN 指向存在的文件时优先采用', () => {
    const root = tempRoot()
    const exe = path.join(root, 'my-katago.exe')
    writeFileSync(exe, 'fake')
    const result = resolveKatagoBinary(root, {
      platform: 'win32',
      env: { KATAGO_BIN: exe },
      probeOnPath: () => false,
    })
    expect(result).toBe(exe)
  })

  it('环境变量指向不存在的文件时忽略，改用项目本地 engine 目录', () => {
    const root = tempRoot()
    const exeDir = path.join(root, 'engine')
    mkdirSync(exeDir, { recursive: true })
    const exe = path.join(exeDir, 'katago.exe')
    writeFileSync(exe, 'fake')
    const result = resolveKatagoBinary(root, {
      platform: 'win32',
      env: { KATAGO_BIN: path.join(root, 'missing.exe') },
      probeOnPath: () => false,
    })
    expect(result).toBe(exe)
  })

  it('env 与本地都没有时走 PATH 探测', () => {
    const root = tempRoot()
    const result = resolveKatagoBinary(root, {
      platform: 'win32',
      env: {},
      probeOnPath: (cmd) => cmd === 'katago.exe',
    })
    expect(result).toBe('katago.exe')
  })

  it('macOS 走 engine/katago 与 PATH 上的 katago 命名', () => {
    const root = tempRoot()
    const exeDir = path.join(root, 'engine')
    mkdirSync(exeDir, { recursive: true })
    writeFileSync(path.join(exeDir, 'katago'), 'fake')
    const result = resolveKatagoBinary(root, {
      platform: 'darwin',
      env: {},
      probeOnPath: () => false,
    })
    expect(result).toBe(path.join(root, 'engine', 'katago'))
  })

  it('Windows 全部缺失时抛 setup-windows 指引错误', () => {
    const root = tempRoot()
    expect(() =>
      resolveKatagoBinary(root, { platform: 'win32', env: {}, probeOnPath: () => false }),
    ).toThrow(/setup-windows\.mjs/)
  })

  it('macOS 全部缺失时抛 brew 指引错误', () => {
    const root = tempRoot()
    expect(() =>
      resolveKatagoBinary(root, { platform: 'darwin', env: {}, probeOnPath: () => false }),
    ).toThrow(/brew install katago/)
  })
})

describe('resolveKatagoBinaryOrDefault（宽松版）', () => {
  it('解析失败时退回平台默认命令名而不抛错', () => {
    const root = tempRoot()
    expect(
      resolveKatagoBinaryOrDefault(root, {
        platform: 'win32',
        env: {},
        probeOnPath: () => false,
      }),
    ).toBe('katago.exe')
    expect(
      resolveKatagoBinaryOrDefault(root, {
        platform: 'darwin',
        env: {},
        probeOnPath: () => false,
      }),
    ).toBe('katago')
  })
})

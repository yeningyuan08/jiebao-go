import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { KatagoOptions } from './katago.js'

/** 项目根：从本模块位置向上找含 "workspaces" 字段的 package.json 的目录 */
export function resolveProjectRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url))
  for (;;) {
    const pkgPath = path.join(dir, 'package.json')
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { workspaces?: unknown }
        if (pkg.workspaces) return dir
      } catch {
        // 坏 JSON 忽略，继续向上
      }
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error('找不到项目根目录（含 workspaces 字段的 package.json）')
}

/** data/analysis.cfg 不存在时从 scripts/analysis.cfg.example 复制；返回路径 */
export function ensureAnalysisConfig(root: string): string {
  const target = path.join(root, 'data', 'analysis.cfg')
  if (!existsSync(target)) {
    const example = path.join(root, 'scripts', 'analysis.cfg.example')
    if (!existsSync(example)) {
      throw new Error(`缺少配置模板: ${example}，请运行 scripts/benchmark.sh 初始化`)
    }
    mkdirSync(path.dirname(target), { recursive: true })
    copyFileSync(example, target)
  }
  return target
}

/**
 * 模型路径解析：preferred 或默认（data/models/kata1-b20c256x2-*.bin.gz 第一个；
 * 没有则 kata1-b18*.bin.gz；再没有抛错）。
 */
export function resolveModelPath(root: string, preferred?: string): string {
  const candidates: string[] = []
  if (preferred) candidates.push(preferred)
  const dir = path.join(root, 'data', 'models')
  const list = existsSync(dir) ? readdirSync(dir) : []
  const firstWith = (prefix: string) => list.find((f) => f.startsWith(prefix))
  const b20 = firstWith('kata1-b20c256x2-')
  if (b20) candidates.push(path.join(dir, b20))
  const b18 = firstWith('kata1-b18')
  if (b18) candidates.push(path.join(dir, b18))
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(
    `未找到 KataGo 权重（data/models/kata1-b20c256x2-*.bin.gz 或 kata1-b18*.bin.gz），` +
      `请运行 scripts/download-model.sh`,
  )
}

/** 服务端默认引擎选项 */
export function defaultEngineOptions(root: string): KatagoOptions {
  return {
    modelPath: resolveModelPath(root),
    configPath: ensureAnalysisConfig(root),
    log: (line) => console.error(`[katago] ${line}`),
  }
}

/**
 * katago 版本探测：解析版本行与 "Using Metal backend"；找不到命令抛友好错误。
 * 注意：同步实现（spawnSync），裁决保留——调用方 `await probeKatago()` 亦兼容（await 同步值）。
 */
export function probeKatago(): { version: string; backend: string } {
  const result = spawnSync('katago', ['version'], { encoding: 'utf8' })
  if (result.error) {
    throw new Error('找不到 katago 命令，请确认已安装并加入 PATH（brew install katago）')
  }
  const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  const versionMatch = /KataGo v([\d.]+)/.exec(text)
  const backendMatch = /Using (.+?) backend/.exec(text)
  return {
    version: versionMatch?.[1] ?? 'unknown',
    backend: backendMatch?.[1]?.trim() ?? 'unknown',
  }
}

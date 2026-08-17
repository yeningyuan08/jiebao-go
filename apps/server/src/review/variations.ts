import { pointToSgf } from '@jiebao/shared'
import type { Color, Move, MoveAnalysis } from '@jiebao/shared'
import { variationQuery } from '../engine/queries.js'
import { currentPlayerFromRootInfo, parseTopMoves, turnColorAtTurn } from './analyzer.js'
import type { AnalyzerContext } from './analyzer.js'
import type { EngineLike } from '../game/scoring.js'

export interface VariationData {
  candidates: MoveAnalysis['topMoves']
  partial: false
}

/** 变着查询超时：200 visits 可能超过默认对弈超时 */
const VARIATION_TIMEOUT_MS = 30_000
/** 同 path 缓存 TTL */
export const VARIATION_CACHE_TTL_MS = 30_000
/**
 * 只在结束时报告：KataGo 1.17.2 校验 reportDuringSearchEvery 必须 0.001..1e6（0 会被拒），
 * 取上限值 = 任何现实搜索时长内都不会有中间帧 → 单帧最终响应（简报 reportEvery 0 的意图）。
 */
const REPORT_EVERY_FINAL_ONLY = 1_000_000

/** 缓存键：path 序列化（颜色+坐标；pass 记 '-'） */
export function variationCacheKey(path: Move[]): string {
  return path
    .map((m) => `${m.color}${m.point ? `${m.point.x},${m.point.y}` : '-'}`)
    .join(';')
}

/**
 * 变着探索：path = 根到目标节点的主谱前缀（含目标手）；turn = path.length（契约：当前局面）。
 * avoidMoves = 末手（其颜色+坐标）；末手为 pass 时不 avoid（无可排除坐标）。
 * reportEvery 取上限值 = 只在结束时报告单帧（避免 reportDuringSearchEvery 多帧分派干扰
 * M1 单帧匹配），partial 恒 false。缓存：同 key 30s 内复用；cache 传 undefined 不缓存。
 */
export async function runVariation(
  engine: EngineLike,
  ctx: AnalyzerContext,
  path: Move[],
  cache?: Map<string, { at: number; data: VariationData }>,
): Promise<VariationData> {
  const key = variationCacheKey(path)
  const cached = cache?.get(key)
  if (cached && Date.now() - cached.at < VARIATION_CACHE_TTL_MS) return cached.data

  const last = path[path.length - 1]
  const avoidMoves: Array<[Color, string]> =
    last && last.point ? [[last.color, pointToSgf(last.point, ctx.size)]] : []
  const moves = path.map(
    (m): [Color, string] => [m.color, m.point ? pointToSgf(m.point, ctx.size) : ''],
  )
  const initialStones = ctx.initialStones?.map(
    ({ color, point }): [Color, string] => [color, pointToSgf(point, ctx.size)],
  )
  const resp = await engine.query(
    variationQuery({
      size: ctx.size,
      moves,
      rules: ctx.rules,
      komi: ctx.komi,
      turn: path.length,
      avoidMoves,
      reportEvery: REPORT_EVERY_FINAL_ONLY,
      ...(initialStones && initialStones.length > 0
        ? { initialStones, initialPlayer: ctx.initialPlayer ?? 'W' }
        : {}),
    }),
    VARIATION_TIMEOUT_MS,
  )
  const data = parseVariationResponse(resp, ctx, path)
  cache?.set(key, { at: Date.now(), data })
  return data
}

/** 变着响应 → VariationData：候选 = 帧 moveInfos 前 3（KataGo 1.17 无嵌套 moveInfos，黑视角归一化） */
export function parseVariationResponse(
  resp: Record<string, unknown>,
  ctx: AnalyzerContext,
  path: Move[],
): VariationData {
  const rootColor = currentPlayerFromRootInfo(resp.rootInfo, ctx)
  const turnColor = turnColorAtTurn(ctx, path.length, rootColor)
  const candidates = parseTopMoves(resp.moveInfos, turnColor, ctx.size, 3)
  return { candidates, partial: false }
}

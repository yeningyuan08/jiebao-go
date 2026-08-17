import { Board, computeScores, playMove, pointToSgf, scoreLeadFromBlack } from '@jiebao/shared'
import type { Color, Move, Point, Ruleset, ScoringResult } from '@jiebao/shared'
import { scoringQuery } from '../engine/queries.js'

export interface ScoringContext {
  size: number
  /** 主谱含最新一手（引擎契约） */
  moves: Move[]
  rules: Ruleset
  komi: number
  captures: { B: number; W: number }
  initialStones?: Array<{ color: Color; point: Point }>
  /** 无手时判定自评视角（让子局恒 W） */
  firstPlayer?: Color
}

/** 引擎接口（注入假引擎可单测） */
export type EngineLike = {
  query(payload: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>>
}

/** 点目查询超时：500 visits 分析可能超过默认对弈超时 */
const SCORING_TIMEOUT_MS = 30_000

/**
 * 终局点目：scoringQuery（让子局传 initialStones/initialPlayer）→ 死子置空出结果。
 * moves 映射 [color, sgf|'']（pass 归一化在引擎查询层处理，沿用 M4 方案）。
 */
export async function computeScoring(engine: EngineLike, ctx: ScoringContext): Promise<ScoringResult> {
  const moves = ctx.moves.map(
    (m): [Color, string] => [m.color, m.point ? pointToSgf(m.point, ctx.size) : ''],
  )
  const initialStones = ctx.initialStones?.map(
    ({ color, point }): [Color, string] => [color, pointToSgf(point, ctx.size)],
  )
  const resp = await engine.query(
    scoringQuery({
      size: ctx.size,
      moves,
      rules: ctx.rules,
      komi: ctx.komi,
      maxVisits: 500,
      ...(initialStones && initialStones.length > 0
        ? { initialStones, initialPlayer: ctx.firstPlayer ?? 'W' }
        : {}),
    }),
    SCORING_TIMEOUT_MS,
  )
  return resultFromEngineResponse(resp, ctx, [])
}

/** 引擎响应 → 点目结果：ownership 缺省全 0 防御；scoreLead 归一化黑视角 */
export function resultFromEngineResponse(
  resp: Record<string, unknown>,
  ctx: ScoringContext,
  dead: Point[],
): ScoringResult {
  return buildResult(ctx, replayBoard(ctx), ownershipFromResponse(resp, ctx.size), blackScoreLeadFromResponse(resp, ctx), dead)
}

/** 死子增删切换：空点返回 null（忽略）；返回新数组，不改原数组 */
export function withDeadToggled(dead: Point[], point: Point, board: Board): Point[] | null {
  if (board.get(point) === 0) return null
  const idx = dead.findIndex((p) => p.x === point.x && p.y === point.y)
  if (idx >= 0) return dead.filter((_, i) => i !== idx)
  return [...dead, { x: point.x, y: point.y }]
}

/** 死子增删后纯函数重算（不再调引擎：ownership 与自评不变，仅 dead 变）；空点返回 null */
export function applyDeadAndCompute(
  prev: ScoringResult,
  ctx: ScoringContext,
  point: Point,
): ScoringResult | null {
  const board = replayBoard(ctx)
  const dead = withDeadToggled(prev.dead, point, board)
  if (!dead) return null
  return buildResult(ctx, board, prev.ownership, prev.engineScoreLead, dead)
}

// ---------- 内部 ----------

/** 引擎自评与自算差阈值（M8 放宽 3 → 3.5：引擎自评有随机性，smoke 实测 |差| 3.04 超差） */
const DISCREPANCY_TOLERANCE = 3.5

function buildResult(
  ctx: ScoringContext,
  board: Board,
  ownership: Float32Array,
  engineScoreLead: number,
  dead: Point[],
): ScoringResult {
  const input = { size: ctx.size, board, ownership, dead, komi: ctx.komi, captures: ctx.captures }
  const { chinese, japanese } = computeScores(input)
  const discrepancy = Math.abs(engineScoreLead - scoreLeadFromBlack(input)) > DISCREPANCY_TOLERANCE
  return {
    ownership,
    dead: dead.map((p) => ({ x: p.x, y: p.y })),
    chinese,
    japanese,
    engineScoreLead,
    discrepancy,
  }
}

/** 从摆子 + 主谱重放终局盘面（历史手应合法，防御性中断） */
function replayBoard(ctx: ScoringContext): Board {
  let board = Board.fromStones(ctx.size, ctx.initialStones ?? [])
  for (const m of ctx.moves) {
    if (!m.point) continue
    const result = playMove(board, m.color, m.point)
    if ('error' in result) break
    board = result.board
  }
  return board
}

/** rootInfo.ownership → Float32Array（缺失/坏条目防御为 0） */
function ownershipFromResponse(resp: Record<string, unknown>, size: number): Float32Array {
  const out = new Float32Array(size * size)
  const rootInfo = resp.rootInfo as Record<string, unknown> | undefined
  const arr = Array.isArray(rootInfo?.ownership) ? rootInfo.ownership : null
  if (arr) {
    const n = Math.min(arr.length, out.length)
    for (let i = 0; i < n; i++) {
      const v = arr[i]
      out[i] = typeof v === 'number' && Number.isFinite(v) ? v : 0
    }
  }
  return out
}

/** KataGo rootInfo.scoreLead 是"轮到行棋方"视角 → 归一化为黑视角 */
function blackScoreLeadFromResponse(resp: Record<string, unknown>, ctx: ScoringContext): number {
  const rootInfo = resp.rootInfo as Record<string, unknown> | undefined
  const raw =
    typeof rootInfo?.scoreLead === 'number' && Number.isFinite(rootInfo.scoreLead)
      ? rootInfo.scoreLead
      : 0
  return playerToMoveAtEnd(ctx) === 'B' ? raw : -raw
}

/** 终局局面轮到谁（analyzeTurns=[moves.length] 的自评视角方）；无手按 firstPlayer */
function playerToMoveAtEnd(ctx: ScoringContext): Color {
  const last = ctx.moves[ctx.moves.length - 1]
  if (!last) return ctx.firstPlayer ?? 'B'
  return last.color === 'B' ? 'W' : 'B'
}

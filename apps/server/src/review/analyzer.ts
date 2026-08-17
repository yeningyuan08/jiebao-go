import { pointToSgf, sgfToPoint } from '@jiebao/shared'
import type { Color, Move, MoveAnalysis, Point, Ruleset } from '@jiebao/shared'
import { reviewQuery, toBlackWinrate } from '../engine/queries.js'

/** 引擎接口（复盘注入假引擎可单测）：queryFrames 收集多 turn 查询的全部帧 */
export type EngineLike = {
  queryFrames(payload: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>[]>
}

export interface AnalyzerContext {
  size: number
  /** 主谱含最新一手（引擎契约） */
  moves: Move[]
  rules: Ruleset
  komi: number
  initialStones?: Array<{ color: Color; point: Point }>
  /** 让子/摆子局首手颜色（供 initialPlayer；moves 为空时亦需） */
  initialPlayer?: Color
}

/** TopMove = MoveAnalysis.topMoves 元素（候选/变着共用） */
export type TopMove = MoveAnalysis['topMoves'][number]

/** M8 两档复盘参数：quick 100 visits/8 批、full 250 visits/4 批 */
export interface ReviewOptions {
  maxVisits: number
  /** 批数（批大小 = ceil(局面数 / batches)，批数不超过局面数） */
  batches: number
}

/** 完整档批数（splitTurns 缺省） */
const DEFAULT_BATCHES = 4
/** 批查询超时缩放（审查 Minor 2 公式沿用，M8 实测修正：入参改为累计局面数、
 * 上限提至 240s——KataGo 对并发批排队/争用处理，批超时须覆盖排队等待；
 * 19 路 300 手完整档冷跑实测 ~178s，120s 上限会误杀末批） */
const TIMEOUT_PER_TURN_MS = 1_500
const TIMEOUT_MARGIN_MS = 20_000
const TIMEOUT_CAP_MS = 240_000

/** 累计局面数（含排队等待）→ 批查询超时（每局面 1.5s + 20s 余量，上限 240s） */
export function reviewBatchTimeoutMs(turnCount: number): number {
  return Math.min(TIMEOUT_CAP_MS, TIMEOUT_MARGIN_MS + TIMEOUT_PER_TURN_MS * turnCount)
}

/**
 * 局面总数（= moves.length+1）→ 分批：批数 = batchCount（缺省 4，即完整档），
 * 批大小 = ceil(n / batchCount)，批数不超过局面数（不产生空批）。
 */
export function splitTurns(totalPositions: number, batchCount = DEFAULT_BATCHES): number[][] {
  if (totalPositions <= 0) return []
  const turns = Array.from({ length: totalPositions }, (_, i) => i)
  const count = Math.min(batchCount, totalPositions)
  const size = Math.ceil(totalPositions / count)
  const batches: number[][] = []
  for (let i = 0; i < totalPositions; i += size) batches.push(turns.slice(i, i + size))
  return batches
}

/**
 * 局面 t 的行棋方：t=0 用首手颜色（让子局为 W；rootInfo.currentPlayer 是终局面行棋方，
 * 奇数手对局时不能用于 t=0）；t≥1 为 moves[t-1] 的对手。
 */
export function turnColorAtTurn(ctx: AnalyzerContext, t: number, rootCurrentPlayer: Color): Color {
  if (t === 0) return ctx.moves.length > 0 ? ctx.moves[0]!.color : rootCurrentPlayer
  return ctx.moves[t - 1]!.color === 'B' ? 'W' : 'B'
}

/** rootInfo.currentPlayer → Color（缺失时摆子局惯例 W，否则 B） */
export function currentPlayerFromRootInfo(rootInfo: unknown, ctx: AnalyzerContext): Color {
  const c = (rootInfo as Record<string, unknown> | undefined)?.currentPlayer
  if (c === 'B' || c === 'W') return c
  return ctx.initialStones && ctx.initialStones.length > 0 ? 'W' : 'B'
}

/** scoreLead 行棋方视角 → 黑视角 */
function toBlackScoreLead(turnColor: Color, lead: number): number {
  return turnColor === 'B' ? lead : -lead
}

function numOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

/** 坐标/pass → Move；非法坐标返回 null */
function moveFromCoord(coord: unknown, color: Color, size: number): Move | null {
  if (coord === 'pass') return { color, point: null }
  if (typeof coord !== 'string') return null
  try {
    return { color, point: sgfToPoint(coord, size) }
  } catch {
    return null
  }
}

/** pv 坐标还原（pass 保留为 point null；非法项跳过），颜色自首色交替 */
function parsePv(raw: unknown, firstColor: Color, size: number): Move[] {
  if (!Array.isArray(raw)) return []
  const out: Move[] = []
  let color = firstColor
  for (const entry of raw) {
    const move = moveFromCoord(entry, color, size)
    if (!move) continue
    out.push(move)
    color = color === 'B' ? 'W' : 'B'
  }
  return out
}

/**
 * KataGo 嵌套 moveInfos → TopMove[]：坐标还原、黑视角归一化、pv 颜色交替、pass 保留；
 * 截前 limit 个，非法项跳过。
 */
export function parseTopMoves(raw: unknown, turnColor: Color, size: number, limit: number): TopMove[] {
  if (!Array.isArray(raw)) return []
  const out: TopMove[] = []
  for (const entry of raw.slice(0, limit)) {
    const rec = entry as Record<string, unknown>
    const move = moveFromCoord(rec?.move, turnColor, size)
    if (!move) continue
    out.push({
      move,
      winrateFromBlack: toBlackWinrate(turnColor, numOr(rec.winrate, 0.5)),
      scoreLead: toBlackScoreLead(turnColor, numOr(rec.scoreLead, 0)),
      pv: parsePv(rec.pv, turnColor === 'B' ? 'W' : 'B', size),
    })
  }
  return out
}

/**
 * 单批帧数组 → MoveAnalysis[]（KataGo 多 turn 查询每局面一帧，按帧级 turnNumber 对齐）。
 * winrateFromBlackAfter = 该局面帧 rootInfo.winrate（行棋方视角）→ 黑视角；
 * topMoves = 帧 moveInfos 前 5（KataGo 1.17 无嵌套 moveInfos，帧 moveInfos 即候选列表）；
 * winrateFromBlackBefore = 上一局面 After（t=0 取自身 After）。批内自足；跨批首局面
 * 从 results 取前批末局面（解析按批序链式进行，前批必先就绪）。
 */
export function parseBatchResponse(
  frames: Array<Record<string, unknown>>,
  turns: number[],
  ctx: AnalyzerContext,
  results: ReadonlyArray<MoveAnalysis | undefined>,
): MoveAnalysis[] {
  const rootColor = currentPlayerFromRootInfo(
    frames.find((f) => f.turnNumber === 0)?.rootInfo,
    ctx,
  )
  const out: MoveAnalysis[] = []
  // 前一批末局面的 After（跨批 Before）；批内随解析推进
  let prevAfter: number | undefined =
    turns[0]! > 0 ? results[turns[0]! - 1]?.winrateFromBlackAfter : undefined
  for (const t of turns) {
    const frame = frames.find((f) => f.turnNumber === t)
    const turnColor = turnColorAtTurn(ctx, t, rootColor)
    let after: number
    let scoreLead: number
    let topMoves: TopMove[]
    if (frame) {
      const root = (frame.rootInfo as Record<string, unknown> | undefined) ?? {}
      const infos = Array.isArray(frame.moveInfos) ? (frame.moveInfos as Array<Record<string, unknown>>) : []
      after = toBlackWinrate(turnColor, numOr(root.winrate, numOr(infos[0]?.winrate, 0.5)))
      scoreLead = toBlackScoreLead(turnColor, numOr(root.scoreLead, numOr(infos[0]?.scoreLead, 0)))
      topMoves = parseTopMoves(infos, turnColor, ctx.size, 5)
    } else {
      // 该局面帧缺失（引擎异常）：占位防御，不中断复盘
      after = 0.5
      scoreLead = 0
      topMoves = []
    }
    out.push({
      moveNumber: t,
      // t=0 为初始局面节点：move=null（M8 shared MoveAnalysis.move 已改可空）
      move: t === 0 ? null : (ctx.moves[t - 1] ?? null),
      winrateFromBlackBefore: prevAfter ?? after,
      winrateFromBlackAfter: after,
      scoreLead,
      topMoves,
    })
    prevAfter = after
  }
  return out
}

function buildReviewQuery(ctx: AnalyzerContext, turns: number[], maxVisits: number): Record<string, unknown> {
  const moves = ctx.moves.map(
    (m): [Color, string] => [m.color, m.point ? pointToSgf(m.point, ctx.size) : ''],
  )
  const initialStones = ctx.initialStones?.map(
    ({ color, point }): [Color, string] => [color, pointToSgf(point, ctx.size)],
  )
  return reviewQuery({
    size: ctx.size,
    moves,
    rules: ctx.rules,
    komi: ctx.komi,
    turns,
    maxVisits,
    ...(initialStones && initialStones.length > 0
      ? { initialStones, initialPlayer: ctx.initialPlayer ?? 'W' }
      : {}),
  })
}

/**
 * 分批并发复盘：turns=[0..moves.length]（每手一个局面，含最新一手）。
 * opts 决定 visits 与批数（M8 两档：quick 100/8、full 250/4）。
 * 查询全部并发发出（引擎单进程串行处理，批按序返回）；解析与广播按批序链式进行，
 * 保证跨批 Before 正确、progress 单调递增。每批完成 → onBatch → onProgress(done,total)。
 * isStale()（代际检查）置位立即中止，静默返回 null；引擎错误向上抛（由会话层报 review_failed）。
 */
export async function runAnalysis(
  engine: EngineLike,
  ctx: AnalyzerContext,
  opts: ReviewOptions,
  onProgress: (done: number, total: number) => void,
  onBatch: (batch: MoveAnalysis[]) => void,
  isStale: () => boolean,
): Promise<MoveAnalysis[] | null> {
  if (isStale()) return null
  const batches = splitTurns(ctx.moves.length + 1, opts.batches)
  const total = ctx.moves.length + 1
  const results: Array<MoveAnalysis | undefined> = new Array(total)
  let done = 0
  let aborted = false

  // 批按序提交、按序完成：每批超时按「累计局面数」缩放（含排队等待，M8 实测修正）
  let cumulativeTurns = 0
  const responses = batches.map((turns) => {
    cumulativeTurns += turns.length
    if (isStale()) return null
    const p = engine.queryFrames(
      buildReviewQuery(ctx, turns, opts.maxVisits),
      reviewBatchTimeoutMs(cumulativeTurns),
    )
    // 中止后不再 await 的晚到 reject 被观察（链式 await 仍能正常收到 reject；无 handler 会成为 unhandledRejection）
    p.catch(() => {})
    return p
  })
  let chain: Promise<void> = Promise.resolve()
  for (let i = 0; i < batches.length; i++) {
    const turns = batches[i]!
    chain = chain.then(async () => {
      if (isStale()) {
        aborted = true
        return
      }
      const frames = await responses[i]!
      if (isStale()) {
        aborted = true
        return
      }
      const batch = parseBatchResponse(frames, turns, ctx, results)
      for (const a of batch) results[a.moveNumber] = a
      done += batch.length
      onBatch(batch)
      onProgress(done, total)
    })
  }
  await chain
  if (aborted || isStale()) return null
  return results as MoveAnalysis[]
}

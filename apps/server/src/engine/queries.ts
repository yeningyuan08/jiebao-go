import { DIFFICULTIES } from '@jiebao/shared'
import type { Color, Difficulty, Ruleset } from '@jiebao/shared'

type MoveSpec = Array<[Color, string | 'pass']>

/**
 * 统一 pass 表示：KataGo 1.17 只接受 "pass" 字样（实测空串被拒 "Could not parse
 * board location"），上游传 ''（空坐标约定）或 'pass' 都归一化为 'pass'。
 */
function normalizeMoves(moves: MoveSpec): Array<[Color, string]> {
  return moves.map(([color, coord]) => [color, coord === '' || coord === 'pass' ? 'pass' : coord])
}

interface BaseParams {
  size: number
  moves: MoveSpec
  rules: Ruleset
  komi: number
}

function baseQuery(p: BaseParams): Record<string, unknown> {
  return {
    moves: normalizeMoves(p.moves),
    rules: p.rules,
    komi: p.komi,
    boardXSize: p.size,
    boardYSize: p.size,
  }
}

/**
 * 对弈查询：分析当前局面（turn = 已落子数，空盘为 0）。
 * 不请求 ownership/policy（低延迟）。
 * 让子局：initialStones + initialPlayer W + komi 0.5 + whiteHandicapBonus N（KataGo 惯例）。
 */
export function playQuery(p: BaseParams & {
  maxVisits: number
  initialStones?: Array<[Color, string]>
  initialPlayer?: Color
}): Record<string, unknown> {
  const q: Record<string, unknown> = {
    ...baseQuery(p),
    analyzeTurns: [p.moves.length],
    maxVisits: p.maxVisits,
    analysisPVLen: 12,
  }
  if (p.initialStones && p.initialStones.length > 0) {
    q.initialStones = p.initialStones
    // 让子恒白：显式传 B 一律忽略（裁决）
    q.initialPlayer = 'W'
    q.komi = 0.5
    q.whiteHandicapBonus = 'N'
  }
  return q
}

/** 复盘查询：逐回合分析 + ownership（M6 分批调用）。让子局附加规则同 playQuery */
export function reviewQuery(p: BaseParams & {
  turns: number[]
  maxVisits?: number
  initialStones?: Array<[Color, string]>
  initialPlayer?: Color
}): Record<string, unknown> {
  const q: Record<string, unknown> = {
    ...baseQuery(p),
    analyzeTurns: p.turns,
    maxVisits: p.maxVisits ?? 250,
    includeOwnership: true,
    analysisPVLen: 8,
    // 多 turn 查询每局面一帧（M1 层多帧收集）；取上限值避免搜索中间帧（KataGo 1.17.2 校验 0.001..1e6）
    reportDuringSearchEvery: 1_000_000,
  }
  if (p.initialStones && p.initialStones.length > 0) {
    q.initialStones = p.initialStones
    // 让子恒白：显式传 B 一律忽略（裁决）
    q.initialPlayer = 'W'
    q.komi = 0.5
    q.whiteHandicapBonus = 'N'
  }
  return q
}

/**
 * 变着探索：单回合分析 + avoidMoves + 搜索过程回报。让子局附加规则同 playQuery。
 * reportEvery → reportDuringSearchEvery（KataGo 1.17.2 校验 0.001..1e6，0 会被拒；
 * 单帧最终响应传大值，见 review/variations.ts）。
 */
export function variationQuery(p: BaseParams & {
  turn: number
  maxVisits?: number
  avoidMoves: Array<[Color, string]>
  reportEvery?: number
  initialStones?: Array<[Color, string]>
  initialPlayer?: Color
}): Record<string, unknown> {
  const q: Record<string, unknown> = {
    ...baseQuery(p),
    analyzeTurns: [p.turn],
    maxVisits: p.maxVisits ?? 200,
    includeOwnership: true,
    // KataGo 1.17.2：avoidMoves 为 {player, moves:[], untilDepth} 字典列表（[color, sgf] 元组会被拒）
    avoidMoves: p.avoidMoves.map(([player, move]) => ({ player, moves: [move], untilDepth: 1 })),
    reportDuringSearchEvery: p.reportEvery ?? 0.3,
  }
  if (p.initialStones && p.initialStones.length > 0) {
    q.initialStones = p.initialStones
    // 让子恒白：显式传 B 一律忽略（裁决）
    q.initialPlayer = 'W'
    q.komi = 0.5
    q.whiteHandicapBonus = 'N'
  }
  return q
}

/** 终局点目查询：ownership + 低 PV 长度；让子局传 initialStones + initialPlayer（komi 按传入口径，不覆写） */
export function scoringQuery(
  p: BaseParams & { maxVisits?: number; initialStones?: Array<[Color, string]>; initialPlayer?: Color },
): Record<string, unknown> {
  const q: Record<string, unknown> = {
    ...baseQuery(p),
    analyzeTurns: [p.moves.length],
    maxVisits: p.maxVisits ?? 500,
    includeOwnership: true,
    analysisPVLen: 1,
  }
  if (p.initialStones && p.initialStones.length > 0) {
    q.initialStones = p.initialStones
    // 让子恒白：显式传 B 一律忽略（裁决）
    q.initialPlayer = 'W'
  }
  return q
}

/** moveInfos 的 winrate 是行棋方视角 → 黑视角 */
export function toBlackWinrate(turnColor: Color, winrate: number): number {
  return turnColor === 'B' ? winrate : 1 - winrate
}

/** moveInfos 的 scoreLead 是行棋方视角 → 黑视角（M-3：engine.move 下发前归一化） */
export function toBlackScoreLead(turnColor: Color, scoreLead: number): number {
  return turnColor === 'B' ? scoreLead : -scoreLead
}

/** 难度档位 → visits；custom 需显式传入 */
export function visitsForLevel(level: Difficulty, customVisits?: number): number {
  if (level === 'custom') {
    if (customVisits == null) throw new Error('custom 档位需提供 customVisits')
    return customVisits
  }
  return DIFFICULTIES[level].maxVisits
}

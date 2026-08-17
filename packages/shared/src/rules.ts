import { Board } from './board.js'
import type { Color, Point } from './types.js'

export type PlayError = 'occupied' | 'suicide' | 'ko'

export type PlayResult = { board: Board; captured: Point[] } | { error: PlayError }

/**
 * 先手方派生（围棋惯例，统一规则）：
 * - 无摆子：黑先（执白时洁宝先落一子）
 * - 摆子局：对手（引擎）先行——让子局（执黑）白先；自由摆子+执白黑先
 */
export function firstPlayerFor(playerColor: Color, stonesCount: number): Color {
  return stonesCount > 0 ? (playerColor === 'B' ? 'W' : 'B') : 'B'
}

/**
 * 落子合法性校验：
 * 1) 该点非空 → occupied
 * 2) 落子提子后己方群无气 → suicide（先提对方则不算自杀）
 * 3) 提供 koPosition 且结果局面与之相同 → ko
 */
export function playMove(
  board: Board,
  color: Color,
  point: Point,
  koPosition?: Board,
): PlayResult {
  if (board.hasStone(point)) return { error: 'occupied' }

  const { board: next, captured } = board.play(color, point)
  const group = next.groupAt(point)
  if (next.libertiesOfGroup(group).length === 0) {
    return { error: 'suicide' }
  }
  if (koPosition && next.equals(koPosition)) {
    return { error: 'ko' }
  }
  return { board: next, captured }
}

/**
 * 摆子模式合法性：无轮替/不提子，但禁止摆出零气群
 * （保证局面可被 KataGo initialStones 接受）。
 * 校验落子后所有相邻群（己方合并群 + 各相邻对方群）都至少有一气——
 * 摆子不提子，填入对方群最后一气会留下零气对方群，属非法初始局面。
 */
export function isLegalSetupPlacement(board: Board, color: Color, point: Point): boolean {
  if (board.hasStone(point)) return false
  // 重建盘面模拟落子（board.play 会提子，不能用于摆子模拟）
  const stones: Array<{ color: Color; point: Point }> = []
  for (let y = 0; y < board.size; y++) {
    for (let x = 0; x < board.size; x++) {
      const p = { x, y }
      if (board.hasStone(p)) {
        stones.push({ color: board.get(p) === 1 ? 'B' : 'W', point: p })
      }
    }
  }
  stones.push({ color, point })
  const next = Board.fromStones(board.size, stones)

  // 己方合并群
  if (next.libertiesOfGroup(next.groupAt(point)).length === 0) return false
  // 相邻对方群（落子只影响相邻群的气）
  const me = color === 'B' ? 1 : 2
  const opponent = (3 - me) as 1 | 2
  for (const n of board.neighbors(point)) {
    if (board.get(n) === opponent) {
      if (next.libertiesOfGroup(next.groupAt(n)).length === 0) return false
    }
  }
  return true
}

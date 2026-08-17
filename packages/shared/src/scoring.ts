import type { Board } from './board.js'
import type { Point } from './types.js'

export interface ScoreInput {
  size: number
  /** 终局局面（含死子，尚未移除） */
  board: Board
  /** size*size，y*size+x 索引，-1..1，黑正白负（KataGo 输出） */
  ownership: Float32Array
  /** 死子集合（双方，用户标记） */
  dead: Point[]
  komi: number
  /** 对局提子计数（日本规则用） */
  captures: { B: number; W: number }
}

export interface ScoreResult {
  black: number
  white: number
  komi: number
  /** 如 "黑胜 3.5 子" / "白胜 2.5 目" / "和棋" */
  result: string
}

const NEUTRAL_EPSILON = 0.05

function sign(v: number): 1 | -1 | 0 {
  if (v > NEUTRAL_EPSILON) return 1
  if (v < -NEUTRAL_EPSILON) return -1
  return 0
}

/** 数值 → 结果字符串（最多两位小数，去掉多余零） */
function formatScore(v: number): string {
  const rounded = Math.round(v * 100) / 100
  return String(rounded)
}

function formatResult(diff: number, unit: string): string {
  if (Math.abs(diff) < 1e-9) return '和棋'
  return diff > 0 ? `黑胜 ${formatScore(diff)} ${unit}` : `白胜 ${formatScore(-diff)} ${unit}`
}

/**
 * 中日双计分（纯函数，死子标记变化即重算）：
 * 1) 死子区域翻转：从每颗死子出发 flood fill，沿"归属 == 死子颜色"的空点扩散，
 *    整片空点归属翻转为对方颜色（解决死子眼位归属）；死子腾空点归吃子方。
 * 2) 中国数子法：黑 = 活黑子数 + 归属黑空点数
 * 3) 日本数目法：黑 = 归属黑空点数 + 白方死子数 + 提子数
 * 4) |ownership| < 0.05 视为中立（单官/双活，不计点）
 */
export function computeScores(input: ScoreInput): { chinese: ScoreResult; japanese: ScoreResult } {
  const { size, board, ownership, dead, komi, captures } = input

  // 有效归属（死子翻转后的结果）
  const eff = new Float32Array(ownership)
  const deadIdx = new Set<number>()
  for (const p of dead) {
    const idx = p.y * size + p.x
    const color = board.get(p) // 1 黑 2 白
    if (color === 0) continue // dead 集合中指向空点的条目忽略（非子点无法判定死子颜色）
    deadIdx.add(idx)
    const deadSign = color === 1 ? 1 : -1
    const capturerSign = -deadSign
    eff[idx] = capturerSign // 死子腾空点归吃子方

    // flood fill：沿归属 == 死子颜色的空点扩散
    const visited = new Uint8Array(size * size)
    visited[idx] = 1
    const stack: number[] = [idx]
    while (stack.length > 0) {
      const cur = stack.pop()!
      const cx = cur % size
      const cy = Math.floor(cur / size)
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const x = cx + dx
        const y = cy + dy
        if (x < 0 || x >= size || y < 0 || y >= size) continue
        const nIdx = y * size + x
        if (visited[nIdx] === 1) continue
        visited[nIdx] = 1
        if (board.get({ x, y }) === 0 && sign(ownership[nIdx]!) === deadSign) {
          eff[nIdx] = capturerSign
          stack.push(nIdx)
        }
      }
    }
  }

  // 中国数子法
  let chineseBlack = 0
  let chineseWhite = 0
  // 日本数目法
  let japaneseBlack = 0
  let japaneseWhite = 0
  let deadWhite = 0
  let deadBlack = 0

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = y * size + x
      const cell = board.get({ x, y })
      const isDead = deadIdx.has(idx)
      if (cell !== 0 && !isDead) {
        // 活子：中国规则计子，日本规则不计
        if (cell === 1) chineseBlack++
        else chineseWhite++
        continue
      }
      if (isDead) {
        if (cell === 1) deadBlack++
        else deadWhite++
      }
      // 中国规则：腾空的死子点与空点都按归属计地
      const s = sign(eff[idx]!)
      if (s === 1) chineseBlack++
      else if (s === -1) chineseWhite++
      // 日本规则：空点与死子腾空点都计地（标准数目：提掉死子后腾空点成为包围方领地，
      // 死子另作俘虏，两者各计一次）；活子点不计
      if (cell === 0 || isDead) {
        if (s === 1) japaneseBlack++
        else if (s === -1) japaneseWhite++
      }
    }
  }

  japaneseBlack += deadWhite + captures.B
  japaneseWhite += deadBlack + captures.W

  const chinese: ScoreResult = {
    black: chineseBlack,
    white: chineseWhite,
    komi,
    result: formatResult(chineseBlack - chineseWhite - komi, '子'),
  }
  const japanese: ScoreResult = {
    black: japaneseBlack,
    white: japaneseWhite,
    komi,
    result: formatResult(japaneseBlack - japaneseWhite - komi, '目'),
  }
  return { chinese, japanese }
}

/** 黑 − 白 − 贴目（中国数子口径，与 KataGo 面积评估一致） */
export function scoreLeadFromBlack(input: ScoreInput): number {
  const { chinese } = computeScores(input)
  return chinese.black - chinese.white - chinese.komi
}

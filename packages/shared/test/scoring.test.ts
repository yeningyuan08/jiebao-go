import { describe, expect, it } from 'vitest'
import { Board } from '../src/board.js'
import { computeScores, scoreLeadFromBlack } from '../src/scoring.js'
import type { ScoreInput } from '../src/scoring.js'

const SIZE = 9

/** 行优先二维数组 → Float32Array（y*size+x 索引） */
function ownershipFromRows(rows: number[][]): Float32Array {
  const size = rows.length
  const out = new Float32Array(size * size)
  rows.forEach((row, y) => row.forEach((v, x) => (out[y * size + x] = v)))
  return out
}

/** 全盘常数 ownership */
function constantOwnership(size: number, value: number): Float32Array {
  return new Float32Array(size * size).fill(value)
}

function makeInput(partial: Partial<ScoreInput>): ScoreInput {
  return {
    size: SIZE,
    board: new Board(SIZE),
    ownership: constantOwnership(SIZE, 0),
    dead: [],
    komi: 7.5,
    captures: { B: 0, W: 0 },
    ...partial,
  }
}

describe('computeScores 中日双计分', () => {
  it('一块死子（眼位翻转为对方）+ 单官 + 常规领地：与手算一致', () => {
    // 黑活子 (0,0)(1,0)(0,1) 共 3；白活子右下角 4 颗
    const board = Board.fromStones(SIZE, [
      { color: 'B', point: { x: 0, y: 0 } },
      { color: 'B', point: { x: 1, y: 0 } },
      { color: 'B', point: { x: 0, y: 1 } },
      { color: 'W', point: { x: 7, y: 7 } },
      { color: 'W', point: { x: 8, y: 7 } },
      { color: 'W', point: { x: 7, y: 8 } },
      { color: 'W', point: { x: 8, y: 8 } },
      // 黑空内的两块死白子，眼 (4,3)(4,4) 归属白
      { color: 'W', point: { x: 3, y: 3 } },
      { color: 'W', point: { x: 3, y: 4 } },
    ])
    const rows: number[][] = []
    for (let y = 0; y < SIZE; y++) {
      const row: number[] = []
      for (let x = 0; x < SIZE; x++) {
        if (y === 5) row.push(0) // 单官带
        else if (x === 8 && y === 6) row.push(-1) // 白角地 1 目
        else if ((x === 4 && y === 3) || (x === 4 && y === 4)) row.push(-1) // 死子眼位
        else row.push(1)
      }
      rows.push(row)
    }
    const input = makeInput({ board, ownership: ownershipFromRows(rows), dead: [{ x: 3, y: 3 }, { x: 3, y: 4 }], komi: 7.5 })

    const { chinese, japanese } = computeScores(input)
    // 中国：黑 = 3 活子 + 62 空 + 2 翻转眼 + 2 死子腾空点 = 67；白 = 4 活子 + 1 空 = 5
    expect(chinese.black).toBe(67)
    expect(chinese.white).toBe(5)
    expect(chinese.result).toBe('黑胜 54.5 子')
    // 日本：黑 = 62 空 + 2 腾空点 + 2 死白俘虏 = 66；白 = 1 空 = 1
    expect(japanese.black).toBe(66)
    expect(japanese.white).toBe(1)
    expect(japanese.result).toBe('黑胜 57.5 目')
  })

  it('双活（ownership≈0 区域）不计目、不崩', () => {
    const board = Board.fromStones(SIZE, [
      { color: 'B', point: { x: 4, y: 4 } },
      { color: 'W', point: { x: 5, y: 4 } },
    ])
    const ownership = constantOwnership(SIZE, 0)
    ownership[3 * SIZE + 3] = 0.04
    ownership[3 * SIZE + 5] = -0.04
    const { chinese, japanese } = computeScores(makeInput({ board, ownership, komi: 0 }))
    expect(chinese.black).toBe(1)
    expect(chinese.white).toBe(1)
    expect(chinese.result).toBe('和棋')
    expect(japanese.black).toBe(0)
    expect(japanese.white).toBe(0)
    expect(japanese.result).toBe('和棋')
  })

  it('贴 7.5/6.5 半目必然分出胜负；整数贴目可能出现和棋', () => {
    // 空盘半目贴目
    const empty = computeScores(makeInput({ komi: 7.5 }))
    expect(empty.chinese.result).toBe('白胜 7.5 子')
    expect(computeScores(makeInput({ komi: 6.5 })).chinese.result).toBe('白胜 6.5 子')

    // 构造整数贴目和棋：黑 2 子 2 空 = 4，白 1 子 3 空 = 4
    const board = Board.fromStones(SIZE, [
      { color: 'B', point: { x: 0, y: 0 } },
      { color: 'B', point: { x: 1, y: 0 } },
      { color: 'W', point: { x: 2, y: 0 } },
    ])
    const ownership = constantOwnership(SIZE, 0)
    ownership[1 * SIZE + 0] = 1 // (0,1)
    ownership[1 * SIZE + 1] = 1 // (1,1)
    ownership[2 * SIZE + 1] = -1 // (1,2)
    ownership[3 * SIZE + 0] = -1 // (0,3)
    ownership[3 * SIZE + 1] = -1 // (1,3)
    const draw = computeScores(makeInput({ board, ownership, komi: 0 }))
    expect(draw.chinese.black).toBe(4)
    expect(draw.chinese.white).toBe(4)
    expect(draw.chinese.result).toBe('和棋')
  })

  it('死子相连的大眼（2 目眼）整个翻转，flood 穿越眼位传播', () => {
    // 仅一颗死白子 (3,3)，眼 (3,4)(4,4) 归属白；(4,4) 需经 (3,4) 穿越到达
    const board = Board.fromStones(SIZE, [{ color: 'W', point: { x: 3, y: 3 } }])
    const ownership = constantOwnership(SIZE, 1)
    ownership[4 * SIZE + 3] = -1
    ownership[4 * SIZE + 4] = -1
    const { chinese, japanese } = computeScores(
      makeInput({ board, ownership, dead: [{ x: 3, y: 3 }], komi: 0 }),
    )
    // 中国：黑 = 80 空 + 1 死子腾空点 = 81（整盘皆黑）；白 = 0
    expect(chinese.black).toBe(81)
    expect(chinese.white).toBe(0)
    // 日本：黑 = 80 空 + 1 腾空点 + 1 死白俘虏 = 82；白 = 0
    expect(japanese.black).toBe(82)
    expect(japanese.white).toBe(0)
  })

  it('死黑子眼位对称翻转为白', () => {
    const board = Board.fromStones(SIZE, [{ color: 'B', point: { x: 3, y: 3 } }])
    const ownership = constantOwnership(SIZE, -1)
    ownership[4 * SIZE + 3] = 1
    const { chinese, japanese } = computeScores(
      makeInput({ board, ownership, dead: [{ x: 3, y: 3 }], komi: 0 }),
    )
    // 中国：白 = 80 空 + 1 腾空点 = 81；黑 = 0
    expect(chinese.white).toBe(81)
    expect(chinese.black).toBe(0)
    // 日本：白 = 80 空 + 1 腾空点 + 1 死黑俘虏 = 82；黑 = 0
    expect(japanese.white).toBe(82)
    expect(japanese.black).toBe(0)
  })

  it('dead 中指向空点的条目被忽略', () => {
    const board = Board.fromStones(SIZE, [{ color: 'W', point: { x: 3, y: 3 } }])
    const ownership = constantOwnership(SIZE, 1)
    ownership[4 * SIZE + 3] = -1
    const clean = computeScores(makeInput({ board, ownership, dead: [{ x: 3, y: 3 }], komi: 0 }))
    const bogus = computeScores(
      makeInput({ board, ownership, dead: [{ x: 3, y: 3 }, { x: 5, y: 5 }], komi: 0 }),
    )
    expect(bogus).toEqual(clean)
  })

  it('captures 只影响日本规则不影响中国规则', () => {
    const board = Board.fromStones(SIZE, [
      { color: 'B', point: { x: 0, y: 0 } },
      { color: 'W', point: { x: 8, y: 8 } },
    ])
    const ownership = constantOwnership(SIZE, 1)
    ownership[8 * SIZE + 7] = -1
    const base = makeInput({ board, ownership, komi: 7.5 })
    const withCaptures = makeInput({ board, ownership, komi: 7.5, captures: { B: 2, W: 1 } })

    const a = computeScores(base)
    const b = computeScores(withCaptures)
    // 中国完全不受 captures 影响
    expect(b.chinese).toEqual(a.chinese)
    // 日本：黑 +2 白 +1
    expect(b.japanese.black).toBe(a.japanese.black + 2)
    expect(b.japanese.white).toBe(a.japanese.white + 1)
    // 日本差距因此 +1
    expect(b.japanese.result).not.toBe(a.japanese.result)
  })

  it('scoreLeadFromBlack 等于黑 − 白 − 贴目（中国数子口径）', () => {
    const board = Board.fromStones(SIZE, [
      { color: 'B', point: { x: 0, y: 0 } },
      { color: 'B', point: { x: 1, y: 0 } },
      { color: 'W', point: { x: 8, y: 8 } },
    ])
    const ownership = constantOwnership(SIZE, 1)
    ownership[8 * SIZE + 7] = -1
    const input = makeInput({ board, ownership, komi: 7.5 })
    const { chinese } = computeScores(input)
    expect(scoreLeadFromBlack(input)).toBeCloseTo(chinese.black - chinese.white - 7.5)
  })
})

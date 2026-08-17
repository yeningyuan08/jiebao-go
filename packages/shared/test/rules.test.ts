import { describe, expect, it } from 'vitest'
import { Board } from '../src/board.js'
import { isLegalSetupPlacement, playMove } from '../src/rules.js'

const SIZE = 19

describe('playMove 合法性', () => {
  it('角部被三子围住落子 → suicide', () => {
    const board = Board.fromStones(SIZE, [
      { color: 'W', point: { x: 1, y: 0 } },
      { color: 'W', point: { x: 0, y: 1 } },
    ])
    const result = playMove(board, 'B', { x: 0, y: 0 })
    expect(result).toEqual({ error: 'suicide' })
  })

  it('边线自杀 → suicide', () => {
    const board = Board.fromStones(SIZE, [
      { color: 'W', point: { x: 1, y: 5 } },
      { color: 'W', point: { x: 0, y: 4 } },
      { color: 'W', point: { x: 0, y: 6 } },
    ])
    expect(playMove(board, 'B', { x: 0, y: 5 })).toEqual({ error: 'suicide' })
  })

  it('落子提掉对方最后一气、己方棋也因此有气 → 合法', () => {
    // 白 (1,0) 只剩一气 (1,1)，黑落 (1,1) 提白，黑群得到气
    const board = Board.fromStones(SIZE, [
      { color: 'W', point: { x: 1, y: 0 } },
      { color: 'B', point: { x: 0, y: 0 } },
      { color: 'B', point: { x: 2, y: 0 } },
    ])
    const result = playMove(board, 'B', { x: 1, y: 1 })
    expect(result).not.toHaveProperty('error')
    if (!('error' in result)) {
      expect(result.captured).toEqual([{ x: 1, y: 0 }])
      expect(result.board.get({ x: 1, y: 1 })).toBe(1)
      expect(result.board.get({ x: 1, y: 0 })).toBe(0)
    }
  })

  it('非空点 → occupied', () => {
    const board = Board.fromStones(SIZE, [{ color: 'B', point: { x: 0, y: 0 } }])
    expect(playMove(board, 'W', { x: 0, y: 0 })).toEqual({ error: 'occupied' })
  })

  it('正常落子 → 返回新盘面 + 正确提子数', () => {
    const board = Board.fromStones(SIZE, [{ color: 'B', point: { x: 3, y: 3 } }])
    const result = playMove(board, 'W', { x: 10, y: 10 })
    expect(result).not.toHaveProperty('error')
    if (!('error' in result)) {
      expect(result.captured).toEqual([])
      expect(result.board.get({ x: 10, y: 10 })).toBe(2)
      // 原盘面不可变
      expect(board.get({ x: 10, y: 10 })).toBe(0)
    }
  })
})

describe('playMove 劫', () => {
  // P: 白 (0,1)(1,0)，黑 (1,1)(0,2)；黑提 (0,0) 吃白 (0,1) → Q；
  // 白立即回提 (0,1) 会恢复 P → ko
  function koPosition(): Board {
    return Board.fromStones(SIZE, [
      { color: 'W', point: { x: 0, y: 1 } },
      { color: 'W', point: { x: 1, y: 0 } },
      { color: 'B', point: { x: 1, y: 1 } },
      { color: 'B', point: { x: 0, y: 2 } },
    ])
  }

  it('简单劫：黑提劫合法', () => {
    const P = koPosition()
    const result = playMove(P, 'B', { x: 0, y: 0 })
    expect(result).not.toHaveProperty('error')
    if (!('error' in result)) {
      expect(result.captured).toEqual([{ x: 0, y: 1 }])
    }
  })

  it('简单劫：白立即回提 → ko', () => {
    const P = koPosition()
    const Q = playMove(P, 'B', { x: 0, y: 0 })
    if ('error' in Q) throw new Error('setup 失败')
    expect(playMove(Q.board, 'W', { x: 0, y: 1 }, P)).toEqual({ error: 'ko' })
  })

  it('白隔一手后再提 → 合法（局面不再重复）', () => {
    const P = koPosition()
    const Q = playMove(P, 'B', { x: 0, y: 0 })
    if ('error' in Q) throw new Error('setup 失败')
    // 白脱先
    const tenuki = playMove(Q.board, 'W', { x: 10, y: 10 })
    if ('error' in tenuki) throw new Error('setup 失败')
    // 黑应一手
    const response = playMove(tenuki.board, 'B', { x: 11, y: 10 })
    if ('error' in response) throw new Error('setup 失败')
    // 白此时回提，koPosition 传 Q：结果局面 ≠ Q → 合法
    const recapture = playMove(response.board, 'W', { x: 0, y: 1 }, Q.board)
    expect(recapture).not.toHaveProperty('error')
    if (!('error' in recapture)) {
      expect(recapture.captured).toEqual([{ x: 0, y: 0 }])
    }
  })

  it('koPosition 与结果局面不同 → 不受劫限制', () => {
    const P = koPosition()
    const Q = playMove(P, 'B', { x: 0, y: 0 })
    if ('error' in Q) throw new Error('setup 失败')
    // 结果局面与 P 不同 → 不判 ko
    const other = playMove(Q.board, 'W', { x: 5, y: 5 }, P)
    expect(other).not.toHaveProperty('error')
  })
})

describe('isLegalSetupPlacement', () => {
  it('空点且落子后群有气 → true', () => {
    const board = new Board(SIZE)
    expect(isLegalSetupPlacement(board, 'B', { x: 0, y: 0 })).toBe(true)
    expect(isLegalSetupPlacement(board, 'W', { x: 9, y: 9 })).toBe(true)
  })

  it('非空点 → false', () => {
    const board = Board.fromStones(SIZE, [{ color: 'B', point: { x: 0, y: 0 } }])
    expect(isLegalSetupPlacement(board, 'W', { x: 0, y: 0 })).toBe(false)
  })

  it('摆出零气群 → false', () => {
    const board = Board.fromStones(SIZE, [
      { color: 'W', point: { x: 1, y: 0 } },
      { color: 'W', point: { x: 0, y: 1 } },
    ])
    expect(isLegalSetupPlacement(board, 'B', { x: 0, y: 0 })).toBe(false)
  })

  it('摆子模式下落子与己方群相连有气 → true', () => {
    const board = Board.fromStones(SIZE, [{ color: 'B', point: { x: 1, y: 1 } }])
    expect(isLegalSetupPlacement(board, 'B', { x: 1, y: 2 })).toBe(true)
  })

  it('摆子填入对方群最后一气（不提子会留下零气对方群）→ false', () => {
    // 白 (1,0) 唯一气是 (1,1)，黑摆入 (1,1) 会让白群零气
    const board = Board.fromStones(SIZE, [
      { color: 'W', point: { x: 1, y: 0 } },
      { color: 'B', point: { x: 0, y: 0 } },
      { color: 'B', point: { x: 2, y: 0 } },
    ])
    expect(isLegalSetupPlacement(board, 'B', { x: 1, y: 1 })).toBe(false)
  })

  it('摆子后对方相邻群仍有气 → true（相邻摆点 B(2,1)，覆盖真分支）', () => {
    // 白 (1,1) 的气含 (2,1)；黑摆 (2,1) 与白相邻但白群仍有三气 → 放行
    const board = Board.fromStones(SIZE, [{ color: 'W', point: { x: 1, y: 1 } }])
    expect(isLegalSetupPlacement(board, 'B', { x: 2, y: 1 })).toBe(true)
  })
})

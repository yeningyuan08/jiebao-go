import { describe, expect, it } from 'vitest'
import { Board } from '../src/board.js'

const SIZE = 19

describe('Board 基础存取', () => {
  it('new Board 全空', () => {
    const b = new Board(SIZE)
    expect(b.size).toBe(SIZE)
    expect(b.isEmpty({ x: 0, y: 0 })).toBe(true)
    expect(b.hasStone({ x: 18, y: 18 })).toBe(false)
    expect(b.get({ x: 5, y: 5 })).toBe(0)
  })

  it('fromStones 摆放棋子', () => {
    const b = Board.fromStones(SIZE, [
      { color: 'B', point: { x: 0, y: 0 } },
      { color: 'W', point: { x: 18, y: 18 } },
    ])
    expect(b.get({ x: 0, y: 0 })).toBe(1)
    expect(b.get({ x: 18, y: 18 })).toBe(2)
    expect(b.get({ x: 1, y: 1 })).toBe(0)
  })

  it('get/hasStone/isEmpty 越界抛 RangeError', () => {
    const b = new Board(SIZE)
    expect(() => b.get({ x: -1, y: 0 })).toThrow(RangeError)
    expect(() => b.hasStone({ x: 19, y: 0 })).toThrow(RangeError)
    expect(() => b.isEmpty({ x: 0, y: 19 })).toThrow(RangeError)
  })

  it('neighbors 返回边界内邻点（角 2 个）', () => {
    const b = new Board(SIZE)
    expect(b.neighbors({ x: 0, y: 0 })).toEqual([
      { x: 1, y: 0 },
      { x: 0, y: 1 },
    ])
    expect(b.neighbors({ x: 9, y: 9 })).toHaveLength(4)
  })
})

describe('Board 气与群', () => {
  it('角部单子气数 2', () => {
    const b = Board.fromStones(SIZE, [{ color: 'B', point: { x: 0, y: 0 } }])
    expect(b.libertiesOfGroup(b.groupAt({ x: 0, y: 0 }))).toHaveLength(2)
  })

  it('边线单子气数 3', () => {
    const b = Board.fromStones(SIZE, [{ color: 'B', point: { x: 5, y: 0 } }])
    expect(b.libertiesOfGroup(b.groupAt({ x: 5, y: 0 }))).toHaveLength(3)
  })

  it('中央单子气数 4', () => {
    const b = Board.fromStones(SIZE, [{ color: 'B', point: { x: 9, y: 9 } }])
    expect(b.libertiesOfGroup(b.groupAt({ x: 9, y: 9 }))).toHaveLength(4)
  })

  it('一字棋筋（二连子）气数 6', () => {
    const b = Board.fromStones(SIZE, [
      { color: 'B', point: { x: 2, y: 2 } },
      { color: 'B', point: { x: 3, y: 2 } },
    ])
    const group = b.groupAt({ x: 2, y: 2 })
    expect(group).toHaveLength(2)
    expect(b.libertiesOfGroup(group)).toHaveLength(6)
  })

  it('弯四群气数 9', () => {
    const b = Board.fromStones(SIZE, [
      { color: 'B', point: { x: 2, y: 2 } },
      { color: 'B', point: { x: 2, y: 3 } },
      { color: 'B', point: { x: 3, y: 2 } },
      { color: 'B', point: { x: 4, y: 2 } },
    ])
    const group = b.groupAt({ x: 3, y: 2 })
    expect(group).toHaveLength(4)
    expect(b.libertiesOfGroup(group)).toHaveLength(9)
  })

  it('groupAt 含该点自身，空点抛错', () => {
    const b = Board.fromStones(SIZE, [
      { color: 'B', point: { x: 2, y: 2 } },
      { color: 'B', point: { x: 3, y: 2 } },
    ])
    expect(b.groupAt({ x: 3, y: 2 })).toContainEqual({ x: 3, y: 2 })
    expect(() => b.groupAt({ x: 0, y: 0 })).toThrow(Error)
  })
})

describe('Board play 提子', () => {
  it('提一子：白子被吃后棋盘更新并返回 captured', () => {
    // 白 (1,0) 只剩一气 (1,1)，黑落 (1,1) 提子
    const b = Board.fromStones(SIZE, [
      { color: 'W', point: { x: 1, y: 0 } },
      { color: 'B', point: { x: 0, y: 0 } },
      { color: 'B', point: { x: 2, y: 0 } },
    ])
    const { board, captured } = b.play('B', { x: 1, y: 1 })
    expect(captured).toEqual([{ x: 1, y: 0 }])
    expect(board.get({ x: 1, y: 0 })).toBe(0)
    expect(board.get({ x: 1, y: 1 })).toBe(1)
  })

  it('提多子：两子白棋同时被提', () => {
    const b = Board.fromStones(SIZE, [
      { color: 'W', point: { x: 1, y: 1 } },
      { color: 'W', point: { x: 2, y: 1 } },
      { color: 'B', point: { x: 1, y: 0 } },
      { color: 'B', point: { x: 1, y: 2 } },
      { color: 'B', point: { x: 2, y: 2 } },
      { color: 'B', point: { x: 0, y: 1 } },
      { color: 'B', point: { x: 3, y: 1 } },
    ])
    const { board, captured } = b.play('B', { x: 2, y: 0 })
    expect(captured).toHaveLength(2)
    expect(captured).toContainEqual({ x: 1, y: 1 })
    expect(captured).toContainEqual({ x: 2, y: 1 })
    expect(board.get({ x: 1, y: 1 })).toBe(0)
    expect(board.get({ x: 2, y: 1 })).toBe(0)
  })

  it('自填后对方成提：落子填满白棋最后一气', () => {
    // 白 (3,3) 唯一气是 (4,3)，黑落 (4,3) 提白
    const b = Board.fromStones(SIZE, [
      { color: 'W', point: { x: 3, y: 3 } },
      { color: 'B', point: { x: 3, y: 2 } },
      { color: 'B', point: { x: 2, y: 3 } },
      { color: 'B', point: { x: 3, y: 4 } },
    ])
    const { board, captured } = b.play('B', { x: 4, y: 3 })
    expect(captured).toEqual([{ x: 3, y: 3 }])
    expect(board.get({ x: 3, y: 3 })).toBe(0)
    expect(board.get({ x: 4, y: 3 })).toBe(1)
  })

  it('一子落点同时提掉两个独立群（双叫吃收气）', () => {
    // 白 (1,1) 与 (3,1) 各自只剩一气 (2,1)，黑落 (2,1) 同时提两群
    const b = Board.fromStones(SIZE, [
      { color: 'W', point: { x: 1, y: 1 } },
      { color: 'W', point: { x: 3, y: 1 } },
      { color: 'B', point: { x: 1, y: 0 } },
      { color: 'B', point: { x: 1, y: 2 } },
      { color: 'B', point: { x: 0, y: 1 } },
      { color: 'B', point: { x: 3, y: 0 } },
      { color: 'B', point: { x: 3, y: 2 } },
      { color: 'B', point: { x: 4, y: 1 } },
    ])
    const { board, captured } = b.play('B', { x: 2, y: 1 })
    expect(captured).toHaveLength(2)
    expect(captured).toContainEqual({ x: 1, y: 1 })
    expect(captured).toContainEqual({ x: 3, y: 1 })
    expect(board.get({ x: 1, y: 1 })).toBe(0)
    expect(board.get({ x: 3, y: 1 })).toBe(0)
    expect(board.get({ x: 2, y: 1 })).toBe(1)
  })

  it('play 不可变：原盘面不受影响', () => {
    const b = Board.fromStones(SIZE, [{ color: 'B', point: { x: 9, y: 9 } }])
    b.play('W', { x: 0, y: 0 })
    expect(b.get({ x: 0, y: 0 })).toBe(0)
    expect(b.get({ x: 9, y: 9 })).toBe(1)
  })

  it('play 不做自杀校验（rules 职责）：自填后无气也照常落子', () => {
    const b = Board.fromStones(SIZE, [
      { color: 'B', point: { x: 1, y: 0 } },
      { color: 'B', point: { x: 0, y: 1 } },
    ])
    const { board, captured } = b.play('B', { x: 0, y: 0 })
    expect(captured).toEqual([])
    expect(board.get({ x: 0, y: 0 })).toBe(1)
  })

  it('play 在非空点抛错', () => {
    const b = Board.fromStones(SIZE, [{ color: 'B', point: { x: 0, y: 0 } }])
    expect(() => b.play('W', { x: 0, y: 0 })).toThrow(Error)
  })
})

describe('Board serialize/equals', () => {
  it('serialize 逐格拼接，空盘全 0', () => {
    const b = new Board(3)
    expect(b.serialize()).toBe('0|0|0|0|0|0|0|0|0')
  })

  it('equals 相同局面相等，不同不相等', () => {
    const a = Board.fromStones(SIZE, [{ color: 'B', point: { x: 0, y: 0 } }])
    const b = Board.fromStones(SIZE, [{ color: 'B', point: { x: 0, y: 0 } }])
    const c = Board.fromStones(SIZE, [{ color: 'B', point: { x: 1, y: 0 } }])
    const d = new Board(9)
    expect(a.equals(b)).toBe(true)
    expect(a.equals(c)).toBe(false)
    expect(a.equals(d)).toBe(false)
  })
})

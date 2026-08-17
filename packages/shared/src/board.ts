import type { Color, Point } from './types.js'

/** 0 空 1 黑 2 白 */
export type Cell = 0 | 1 | 2

const COLOR_VALUE: Record<Color, Cell> = { B: 1, W: 2 }

export class Board {
  readonly size: number
  private cells: Uint8Array

  constructor(size: number) {
    this.size = size
    this.cells = new Uint8Array(size * size)
  }

  static fromStones(size: number, stones: Array<{ color: Color; point: Point }>): Board {
    const board = new Board(size)
    for (const { color, point } of stones) {
      board.set(point, COLOR_VALUE[color])
    }
    return board
  }

  private index(p: Point): number {
    if (!Number.isInteger(p.x) || !Number.isInteger(p.y)) {
      throw new RangeError(`非法坐标: (${p.x}, ${p.y})`)
    }
    if (p.x < 0 || p.x >= this.size || p.y < 0 || p.y >= this.size) {
      throw new RangeError(`坐标越界: (${p.x}, ${p.y})，棋盘大小 ${this.size}`)
    }
    return p.y * this.size + p.x
  }

  private set(p: Point, value: Cell): void {
    this.cells[this.index(p)] = value
  }

  /** 0 空 1 黑 2 白 */
  get(p: Point): Cell {
    return this.cells[this.index(p)] as Cell
  }

  hasStone(p: Point): boolean {
    return this.get(p) !== 0
  }

  isEmpty(p: Point): boolean {
    return this.get(p) === 0
  }

  /** 边界内四邻点 */
  neighbors(p: Point): Point[] {
    this.index(p) // 越界校验
    const result: Point[] = []
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const x = p.x + dx
      const y = p.y + dy
      if (x >= 0 && x < this.size && y >= 0 && y < this.size) {
        result.push({ x, y })
      }
    }
    return result
  }

  /** 该点所在连通群（含自身），该点需有子 */
  groupAt(p: Point): Point[] {
    const color = this.get(p)
    if (color === 0) throw new Error(`(${p.x}, ${p.y}) 处无子`)
    const seen = new Uint8Array(this.size * this.size)
    const group: Point[] = []
    const stack: Point[] = [p]
    seen[this.index(p)] = 1
    while (stack.length > 0) {
      const cur = stack.pop()!
      group.push(cur)
      for (const n of this.neighbors(cur)) {
        const idx = this.index(n)
        if (seen[idx] === 0 && this.cells[idx] === color) {
          seen[idx] = 1
          stack.push(n)
        }
      }
    }
    return group
  }

  /** 整群的气（去重后的空邻点，按索引排序保证确定性） */
  libertiesOfGroup(group: Point[]): Point[] {
    const seen = new Uint8Array(this.size * this.size)
    const liberties: Point[] = []
    for (const p of group) {
      for (const n of this.neighbors(p)) {
        const idx = this.index(n)
        if (this.cells[idx] === 0 && seen[idx] === 0) {
          seen[idx] = 1
          liberties.push(n)
        }
      }
    }
    liberties.sort((a, b) => a.y * this.size + a.x - (b.y * this.size + b.x))
    return liberties
  }

  /**
   * 不可变落子：返回含提子的新盘面。
   * 不校验合法性（自杀/劫由 rules 层负责），但正确移除对方无气群。
   */
  play(color: Color, p: Point): { board: Board; captured: Point[] } {
    if (this.hasStone(p)) {
      throw new Error(`(${p.x}, ${p.y}) 已有棋子`)
    }
    const board = new Board(this.size)
    board.cells = new Uint8Array(this.cells) // 拷贝实现不可变
    const me = COLOR_VALUE[color]
    const opponent = (3 - me) as Cell
    board.set(p, me)

    const captured: Point[] = []
    for (const n of this.neighbors(p)) {
      if (board.get(n) === opponent) {
        const group = board.groupAt(n)
        if (board.libertiesOfGroup(group).length === 0) {
          for (const g of group) {
            board.set(g, 0)
            captured.push(g)
          }
        }
      }
    }
    captured.sort((a, b) => a.y * this.size + a.x - (b.y * this.size + b.x))
    return { board, captured }
  }

  /** 逐格拼接（"0|1|2|..."），用于劫判定/哈希 */
  serialize(): string {
    return Array.from(this.cells).join('|')
  }

  equals(other: Board): boolean {
    return this.size === other.size && this.serialize() === other.serialize()
  }
}

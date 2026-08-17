import { pointToSgf, sgfToPoint } from './coords.js'
import type { Color, Move, Point } from './types.js'

export interface MoveAnalysis {
  moveNumber: number
  /** moveNumber=0（初始局面）时为 null */
  move: Move | null
  /** 0..1 */
  winrateFromBlackBefore: number
  winrateFromBlackAfter: number
  /** 黑视角目差 */
  scoreLead: number
  topMoves: Array<{ move: Move; winrateFromBlack: number; scoreLead: number; pv: Move[] }>
}

export interface GameNode {
  /** crypto.randomUUID() */
  id: string
  /** null = 根（初始局面，含 setup stones） */
  move: Move | null
  parentId: string | null
  children: GameNode[]
  analysis?: MoveAnalysis
  /** 洁宝逐手点评（终局后填充） */
  comment?: string
}

export class GameTree {
  root: GameNode
  /** 初始摆子（让子/摆子，根局面组成部分） */
  readonly initialStones: Array<{ color: Color; point: Point }>
  readonly size: number
  private nodes: Map<string, GameNode> = new Map()

  constructor(initialStones: Array<{ color: Color; point: Point }> = [], size = 19) {
    this.initialStones = initialStones
    this.size = size
    this.root = { id: crypto.randomUUID(), move: null, parentId: null, children: [] }
    this.nodes.set(this.root.id, this.root)
  }

  get(id: string): GameNode | undefined {
    return this.nodes.get(id)
  }

  /** 变着探索挂分支用 */
  addChild(parentId: string, move: Move): GameNode {
    const parent = this.nodes.get(parentId)
    if (!parent) throw new Error(`父节点不存在: ${parentId}`)
    const node: GameNode = {
      id: crypto.randomUUID(),
      move,
      parentId,
      children: [],
    }
    parent.children.push(node)
    this.nodes.set(node.id, node)
    return node
  }

  /** 根到最深主谱（沿首子链） */
  mainline(): GameNode[] {
    const line: GameNode[] = []
    let cur: GameNode | undefined = this.root
    while (cur) {
      line.push(cur)
      cur = cur.children[0]
    }
    return line
  }

  /** 根到该节点路径，未知 id 返回空数组 */
  pathTo(id: string): GameNode[] {
    const path: GameNode[] = []
    let cur = this.nodes.get(id)
    while (cur) {
      path.push(cur)
      cur = cur.parentId ? this.nodes.get(cur.parentId) : undefined
    }
    return path.reverse()
  }

  /** 主谱序列化为 SGF 坐标串（"B Q16;W D4;..."，pass 用 "B " 空坐标） */
  serialize(): string {
    return this.mainline()
      .slice(1)
      .map((n) => {
        const move = n.move!
        const coord = move.point ? pointToSgf(move.point, this.size) : ''
        return `${move.color} ${coord}`
      })
      .join(';')
  }

  /** 从 serialize 输出重建主谱 */
  static deserialize(data: string, size: number): GameTree {
    const tree = new GameTree([], size)
    if (data === '') return tree
    let parentId = tree.root.id
    for (const token of data.split(';')) {
      const trimmed = token.trim()
      if (trimmed === '') continue
      const [color, coord] = trimmed.split(/\s+/)
      if (color !== 'B' && color !== 'W') {
        throw new Error(`非法序列化数据: "${trimmed}"`)
      }
      const move: Move =
        coord === undefined || coord === ''
          ? { color: color as Color, point: null }
          : { color: color as Color, point: sgfToPoint(coord, size) }
      parentId = tree.addChild(parentId, move).id
    }
    return tree
  }
}

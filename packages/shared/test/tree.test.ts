import { describe, expect, it } from 'vitest'
import { GameTree } from '../src/game-tree.js'

describe('GameTree 结构', () => {
  it('根节点 move 为 null、parentId 为 null、id 非空', () => {
    const tree = new GameTree()
    expect(tree.root.move).toBeNull()
    expect(tree.root.parentId).toBeNull()
    expect(typeof tree.root.id).toBe('string')
    expect(tree.root.id.length).toBeGreaterThan(0)
    expect(tree.get(tree.root.id)).toBe(tree.root)
  })

  it('addChild 挂载节点并建立父子关系', () => {
    const tree = new GameTree()
    const child = tree.addChild(tree.root.id, { color: 'B', point: { x: 15, y: 3 } })
    expect(child.parentId).toBe(tree.root.id)
    expect(child.move).toEqual({ color: 'B', point: { x: 15, y: 3 } })
    expect(tree.root.children).toContain(child)
    expect(tree.get(child.id)).toBe(child)
    expect(tree.get('nonexistent')).toBeUndefined()
  })

  it('addChild 到不存在的父节点抛错', () => {
    const tree = new GameTree()
    expect(() => tree.addChild('nope', { color: 'B', point: null })).toThrow(Error)
  })

  it('mainline 沿首子链返回根到最深主谱', () => {
    const tree = new GameTree()
    const a = tree.addChild(tree.root.id, { color: 'B', point: { x: 15, y: 3 } })
    const b = tree.addChild(a.id, { color: 'W', point: { x: 3, y: 15 } })
    const c = tree.addChild(b.id, { color: 'B', point: null })
    expect(tree.mainline()).toEqual([tree.root, a, b, c])
  })

  it('分支挂载：mainline 只沿首子链', () => {
    const tree = new GameTree()
    const a = tree.addChild(tree.root.id, { color: 'B', point: { x: 15, y: 3 } })
    tree.addChild(tree.root.id, { color: 'B', point: { x: 3, y: 3 } }) // 第二分支
    const b = tree.addChild(a.id, { color: 'W', point: { x: 3, y: 15 } })
    expect(tree.root.children).toHaveLength(2)
    expect(tree.mainline()).toEqual([tree.root, a, b])
  })

  it('pathTo 返回根到该节点路径', () => {
    const tree = new GameTree()
    const a = tree.addChild(tree.root.id, { color: 'B', point: { x: 15, y: 3 } })
    const b = tree.addChild(a.id, { color: 'W', point: { x: 3, y: 15 } })
    expect(tree.pathTo(b.id)).toEqual([tree.root, a, b])
    expect(tree.pathTo(tree.root.id)).toEqual([tree.root])
    expect(tree.pathTo('nonexistent')).toEqual([])
  })

  it('构造函数保留初始摆子', () => {
    const stones = [{ color: 'B' as const, point: { x: 0, y: 0 } }]
    const tree = new GameTree(stones)
    expect(tree.initialStones).toEqual(stones)
  })
})

describe('GameTree 序列化', () => {
  it('serialize 生成 SGF 坐标串，pass 为空坐标', () => {
    const tree = new GameTree()
    const a = tree.addChild(tree.root.id, { color: 'B', point: { x: 15, y: 3 } })
    const b = tree.addChild(a.id, { color: 'W', point: { x: 3, y: 15 } })
    tree.addChild(b.id, { color: 'B', point: null })
    expect(tree.serialize()).toBe('B Q16;W D4;B ')
  })

  it('deserialize 重建主谱（含 pass）', () => {
    const tree = GameTree.deserialize('B Q16;W D4;B ', 19)
    const mainline = tree.mainline()
    expect(mainline).toHaveLength(4)
    expect(mainline[1]!.move).toEqual({ color: 'B', point: { x: 15, y: 3 } })
    expect(mainline[2]!.move).toEqual({ color: 'W', point: { x: 3, y: 15 } })
    expect(mainline[3]!.move).toEqual({ color: 'B', point: null })
    expect(mainline[0]!.move).toBeNull()
  })

  it('serialize/deserialize 往返一致', () => {
    const tree = new GameTree()
    const a = tree.addChild(tree.root.id, { color: 'B', point: { x: 2, y: 2 } })
    const b = tree.addChild(a.id, { color: 'W', point: { x: 16, y: 16 } })
    tree.addChild(b.id, { color: 'B', point: null })
    const data = tree.serialize()
    expect(GameTree.deserialize(data, 19).serialize()).toBe(data)
  })

  it('空串 deserialize 得到只有根节点的树', () => {
    const tree = GameTree.deserialize('', 19)
    expect(tree.mainline()).toEqual([tree.root])
  })

  it('非法数据抛错', () => {
    expect(() => GameTree.deserialize('X Q16', 19)).toThrow(Error)
    expect(() => GameTree.deserialize('B Z99', 19)).toThrow(Error)
  })

  it('9 路棋盘序列化使用对应坐标范围', () => {
    const tree = new GameTree([], 9)
    tree.addChild(tree.root.id, { color: 'B', point: { x: 8, y: 0 } })
    expect(tree.serialize()).toBe('B J9')
  })
})

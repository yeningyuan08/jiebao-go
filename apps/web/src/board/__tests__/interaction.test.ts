import { describe, expect, it } from 'vitest'
import {
  BOARD_PADDING,
  BOARD_VIEWBOX,
  clientToVertex,
  vertexKey,
  vertexToViewBox,
} from '../interaction'
import type { BoardGeometry } from '../interaction'
import type { Point } from '@jiebao/shared'

const geo = (size: 9 | 13 | 19): BoardGeometry => ({ size, viewBox: BOARD_VIEWBOX })

/** 棋盘内容区边长（viewBox 单位） */
const content = BOARD_VIEWBOX - 2 * BOARD_PADDING

/** 单格间距 */
const cell = (size: 9 | 13 | 19) => content / (size - 1)

/** 构造把 viewBox 恰好铺满的 DOMRect（支持缩放与非零偏移） */
function rectFor(scale = 1, left = 0, top = 0): DOMRect {
  return {
    left,
    top,
    width: BOARD_VIEWBOX * scale,
    height: BOARD_VIEWBOX * scale,
    right: left + BOARD_VIEWBOX * scale,
    bottom: top + BOARD_VIEWBOX * scale,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect
}

/** viewBox 坐标 → 屏幕坐标 */
function toClient(v: { x: number; y: number }, rect: DOMRect): { x: number; y: number } {
  return {
    x: rect.left + (v.x / BOARD_VIEWBOX) * rect.width,
    y: rect.top + (v.y / BOARD_VIEWBOX) * rect.height,
  }
}

const STAR_POINTS: Record<9 | 13 | 19, Point[]> = {
  9: [
    { x: 2, y: 2 },
    { x: 6, y: 2 },
    { x: 2, y: 6 },
    { x: 6, y: 6 },
    { x: 4, y: 4 },
  ],
  13: [
    { x: 3, y: 3 },
    { x: 9, y: 3 },
    { x: 3, y: 9 },
    { x: 9, y: 9 },
    { x: 6, y: 6 },
  ],
  19: [
    { x: 3, y: 3 },
    { x: 9, y: 3 },
    { x: 15, y: 3 },
    { x: 3, y: 9 },
    { x: 9, y: 9 },
    { x: 15, y: 9 },
    { x: 3, y: 15 },
    { x: 9, y: 15 },
    { x: 15, y: 15 },
  ],
}

describe('vertexToViewBox', () => {
  it.each([9, 13, 19] as const)('%i 路角点落在留白内侧', (size) => {
    const g = geo(size)
    expect(vertexToViewBox({ x: 0, y: 0 }, g)).toEqual({ x: BOARD_PADDING, y: BOARD_PADDING })
    const br = vertexToViewBox({ x: size - 1, y: size - 1 }, g)
    expect(br.x).toBeCloseTo(BOARD_VIEWBOX - BOARD_PADDING, 10)
    expect(br.y).toBeCloseTo(BOARD_VIEWBOX - BOARD_PADDING, 10)
  })

  it.each([9, 13, 19] as const)('%i 路边点沿轴线分布且留白对称', (size) => {
    const g = geo(size)
    // 上边中点：x 位于内容区中点，y 贴顶部留白
    const top = vertexToViewBox({ x: (size - 1) / 2, y: 0 }, g)
    expect(top.x).toBeCloseTo(BOARD_VIEWBOX / 2, 10)
    expect(top.y).toBeCloseTo(BOARD_PADDING, 10)
    // 左边中点
    const left = vertexToViewBox({ x: 0, y: (size - 1) / 2 }, g)
    expect(left.x).toBeCloseTo(BOARD_PADDING, 10)
    expect(left.y).toBeCloseTo(BOARD_VIEWBOX / 2, 10)
  })

  it.each([9, 13, 19] as const)('%i 路天元位于 viewBox 正中', (size) => {
    const g = geo(size)
    const tengen = vertexToViewBox({ x: (size - 1) / 2, y: (size - 1) / 2 }, g)
    expect(tengen.x).toBeCloseTo(BOARD_VIEWBOX / 2, 10)
    expect(tengen.y).toBeCloseTo(BOARD_VIEWBOX / 2, 10)
  })

  it('相邻交叉点间距等于内容区除以 size-1', () => {
    const g = geo(19)
    const a = vertexToViewBox({ x: 0, y: 0 }, g)
    const b = vertexToViewBox({ x: 1, y: 0 }, g)
    expect(b.x - a.x).toBeCloseTo(content / 18, 10)
  })

  it('viewBox 参数参与换算（非 1000 时内容区按比例缩放）', () => {
    const g: BoardGeometry = { size: 9, viewBox: 500 }
    expect(vertexToViewBox({ x: 0, y: 0 }, g)).toEqual({ x: BOARD_PADDING, y: BOARD_PADDING })
    const br = vertexToViewBox({ x: 8, y: 8 }, g)
    expect(br.x).toBeCloseTo(500 - BOARD_PADDING, 10)
  })
})

describe('vertexKey', () => {
  it('格式为 "x,y"', () => {
    expect(vertexKey({ x: 3, y: 4 })).toBe('3,4')
    expect(vertexKey({ x: 0, y: 18 })).toBe('0,18')
  })
})

describe('clientToVertex', () => {
  it.each([9, 13, 19] as const)('%i 路角点/边点/星位往返换算还原', (size) => {
    const g = geo(size)
    const rect = rectFor(1, 0, 0)
    const mid = (size - 1) / 2
    const points: Point[] = [
      { x: 0, y: 0 },
      { x: size - 1, y: 0 },
      { x: 0, y: size - 1 },
      { x: size - 1, y: size - 1 },
      { x: mid, y: 0 },
      { x: 0, y: mid },
      { x: size - 1, y: mid },
      { x: mid, y: size - 1 },
      { x: mid, y: mid },
      ...STAR_POINTS[size],
    ]
    for (const p of points) {
      const v = vertexToViewBox(p, g)
      const c = toClient(v, rect)
      expect(clientToVertex(c.x, c.y, g, rect)).toEqual(p)
    }
  })

  it('rect 带非零偏移（rect.x=100）与缩放时换算仍正确', () => {
    const g = geo(19)
    const rect = rectFor(0.5, 100, 40)
    for (const p of STAR_POINTS[19]) {
      const v = vertexToViewBox(p, g)
      const c = toClient(v, rect)
      expect(clientToVertex(c.x, c.y, g, rect)).toEqual(p)
    }
  })

  it('点击偏离交叉点超过 0.35 格返回 null', () => {
    const g = geo(9)
    const rect = rectFor()
    const p = { x: 4, y: 4 }
    const v = vertexToViewBox(p, g)
    const c = toClient(v, rect)
    expect(clientToVertex(c.x + cell(9) * 0.5, c.y, g, rect)).toBeNull()
    expect(clientToVertex(c.x, c.y + cell(9) * 0.5, g, rect)).toBeNull()
  })

  it('吸附边界：恰好 0.35 格吸附，略超即拒绝', () => {
    const g = geo(9)
    const rect = rectFor()
    const p = { x: 4, y: 4 }
    const v = vertexToViewBox(p, g)
    const c = toClient(v, rect)
    expect(clientToVertex(c.x + cell(9) * 0.35, c.y, g, rect)).toEqual(p)
    expect(clientToVertex(c.x, c.y - cell(9) * 0.35, g, rect)).toEqual(p)
    expect(clientToVertex(c.x + cell(9) * 0.3501, c.y, g, rect)).toBeNull()
    expect(clientToVertex(c.x, c.y - cell(9) * 0.3501, g, rect)).toBeNull()
  })

  it('单轴在线上、另一轴偏离超 0.35 格返回 null', () => {
    const g = geo(13)
    const rect = rectFor()
    const p = { x: 6, y: 6 }
    const v = vertexToViewBox(p, g)
    const c = toClient(v, rect)
    expect(clientToVertex(c.x, c.y + cell(13) * 0.4, g, rect)).toBeNull()
    expect(clientToVertex(c.x - cell(13) * 0.4, c.y, g, rect)).toBeNull()
  })

  it('点击棋盘外留白（距边缘超 0.35 格）返回 null', () => {
    const g = geo(9)
    const rect = rectFor()
    const corner = vertexToViewBox({ x: 0, y: 0 }, g)
    const c = toClient(corner, rect)
    expect(clientToVertex(c.x - cell(9) * 0.4, c.y, g, rect)).toBeNull()
    expect(clientToVertex(c.x, c.y - cell(9) * 0.4, g, rect)).toBeNull()
    // 留白深处（天元正上方、网格之外）
    const tengen = vertexToViewBox({ x: 4, y: 0 }, g)
    const m = toClient(tengen, rect)
    expect(clientToVertex(m.x, m.y - cell(9), g, rect)).toBeNull()
  })
})

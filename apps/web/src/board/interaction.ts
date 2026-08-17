import type { Point } from '@jiebao/shared'

/** SVG viewBox 边长（固定 1000，含坐标留白；棋盘内容区边长 = viewBox − 2×BOARD_PADDING） */
export const BOARD_VIEWBOX = 1000
/** 棋盘内容区四周的坐标标注留白（viewBox 单位） */
export const BOARD_PADDING = 60

export interface BoardGeometry {
  size: number // 9 | 13 | 19
  viewBox: number // SVG viewBox 边长（含坐标留白）
}

/** 单格间距（viewBox 单位） */
function cellSize(geo: BoardGeometry): number {
  return (geo.viewBox - 2 * BOARD_PADDING) / (geo.size - 1)
}

/** 吸附半径（格数），点击距最近交叉点 ≤ 该值即吸附，否则视为无效点击 */
const SNAP_CELLS = 0.35
/** 浮点容差（viewBox 单位，约 2e-11 格，忽略不计） */
const EPS = 1e-9

/** 交叉点 → viewBox 坐标（含留白偏移） */
export function vertexToViewBox(p: Point, geo: BoardGeometry): { x: number; y: number } {
  const cell = cellSize(geo)
  return { x: BOARD_PADDING + p.x * cell, y: BOARD_PADDING + p.y * cell }
}

/** Set/Map 键，格式 "x,y" */
export function vertexKey(p: Point): string {
  return `${p.x},${p.y}`
}

/**
 * 屏幕坐标 → 交叉点。用 getBoundingClientRect 与 viewBox 按比例换算；
 * 距最近交叉点 ≤ 0.35 格时吸附，否则（含棋盘外留白）返回 null。
 */
export function clientToVertex(
  clientX: number,
  clientY: number,
  geo: BoardGeometry,
  rect: DOMRect,
): Point | null {
  if (rect.width <= 0 || rect.height <= 0) return null
  const cell = cellSize(geo)
  // 屏幕 → viewBox 坐标 → 棋盘内容区坐标（去留白）
  const fx = ((clientX - rect.left) / rect.width) * geo.viewBox - BOARD_PADDING
  const fy = ((clientY - rect.top) / rect.height) * geo.viewBox - BOARD_PADDING
  // Math.round 对 (-0.5, 0) 区间得到 -0，归一化为 0
  const x = Math.round(fx / cell)
  const y = Math.round(fy / cell)
  if (x < 0 || x >= geo.size || y < 0 || y >= geo.size) return null
  const dx = Math.abs(fx - x * cell)
  const dy = Math.abs(fy - y * cell)
  if (dx > cell * SNAP_CELLS + EPS || dy > cell * SNAP_CELLS + EPS) return null
  return { x: x === 0 ? 0 : x, y: y === 0 ? 0 : y }
}

import { memo } from 'react'
import type { ReactNode } from 'react'
import { pointToLabel } from '@jiebao/shared'
import type { Board, Color, Point } from '@jiebao/shared'
import { BOARD_PADDING, BOARD_VIEWBOX, vertexToViewBox } from './interaction'
import type { BoardGeometry } from './interaction'

export type BoardSize = 9 | 13 | 19

/** 星位表（含天元） */
const STAR_POINTS: Record<BoardSize, ReadonlyArray<readonly [number, number]>> = {
  9: [
    [2, 2],
    [6, 2],
    [2, 6],
    [6, 6],
    [4, 4],
  ],
  13: [
    [3, 3],
    [9, 3],
    [3, 9],
    [9, 9],
    [6, 6],
  ],
  19: [
    [3, 3],
    [9, 3],
    [15, 3],
    [3, 9],
    [9, 9],
    [15, 9],
    [3, 15],
    [9, 15],
    [15, 15],
  ],
}

function geoFor(size: BoardSize): BoardGeometry {
  return { size, viewBox: BOARD_VIEWBOX }
}

/** 单格间距（viewBox 单位） */
function cellFor(size: BoardSize): number {
  return (BOARD_VIEWBOX - 2 * BOARD_PADDING) / (size - 1)
}

/** 各交叉点的 viewBox 坐标轴（xs[i]/ys[j] 即点 (i,j)） */
function axesFor(size: BoardSize): { xs: number[]; ys: number[] } {
  const geo = geoFor(size)
  return {
    xs: Array.from({ length: size }, (_, i) => vertexToViewBox({ x: i, y: 0 }, geo).x),
    ys: Array.from({ length: size }, (_, i) => vertexToViewBox({ x: 0, y: i }, geo).y),
  }
}

interface StoneProps {
  v: { x: number; y: number }
  r: number
  color: Color
  opacity?: number
  shadow?: boolean
}

/** 单颗棋子（含落影与渐变质感），虚子用 opacity + shadow=false */
function Stone({ v, r, color, opacity = 1, shadow = false }: StoneProps) {
  const fill = `url(#jiebao-stone-${color === 'B' ? 'black' : 'white'})`
  return (
    <g>
      {shadow && <circle cx={v.x} cy={v.y + r * 0.15} r={r} fill="rgba(0,0,0,0.25)" />}
      <circle
        cx={v.x}
        cy={v.y}
        r={r}
        fill={fill}
        fillOpacity={opacity}
        stroke={color === 'W' ? '#8a8272' : 'none'}
        strokeWidth={color === 'W' ? Math.max(1.2, r * 0.07) : 0}
        strokeOpacity={opacity}
      />
    </g>
  )
}

/** 网格层：网格线、星位点、坐标标注（木纹底色由 CSS 提供） */
export const GridLayer = memo(function GridLayer({
  size,
  coordLabels,
}: {
  size: BoardSize
  coordLabels: 'letters' | 'numbers'
}) {
  const { xs, ys } = axesFor(size)
  const cell = cellFor(size)
  // letters：列用 A–T（跳过 I）、行用数字；numbers：列与行都用数字
  const colLabel = (i: number) =>
    coordLabels === 'letters' ? pointToLabel({ x: i, y: 0 }, size).h : String(i + 1)
  const rowLabel = (j: number) => String(pointToLabel({ x: 0, y: j }, size).v)
  const coord = BOARD_PADDING * 0.45
  return (
    <g>
      {xs.map((x, i) => (
        <line key={`v${i}`} className="board-line" x1={x} y1={ys[0]} x2={x} y2={ys[size - 1]} />
      ))}
      {ys.map((y, j) => (
        <line key={`h${j}`} className="board-line" x1={xs[0]} y1={y} x2={xs[size - 1]} y2={y} />
      ))}
      {STAR_POINTS[size].map(([sx, sy]) => (
        <circle key={`s${sx}-${sy}`} className="board-star" cx={xs[sx]} cy={ys[sy]} r={Math.max(3, cell * 0.1)} />
      ))}
      {xs.map((x, i) => (
        <text key={`c${i}`} className="board-coord" x={x} y={coord}>
          {colLabel(i)}
        </text>
      ))}
      {ys.map((y, j) => (
        <text key={`r${j}`} className="board-coord" x={coord} y={y}>
          {rowLabel(j)}
        </text>
      ))}
    </g>
  )
})

/** 石子层：渐变黑/白子（radialGradient 立体质感），落子只重绘本层 */
export const StonesLayer = memo(function StonesLayer({
  size,
  board,
}: {
  size: BoardSize
  board: Board
}) {
  const { xs, ys } = axesFor(size)
  const r = cellFor(size) * 0.47
  const stones: ReactNode[] = []
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const c = board.get({ x, y })
      if (c === 0) continue
      stones.push(
        <Stone key={`${x},${y}`} v={{ x: xs[x], y: ys[y] }} r={r} color={c === 1 ? 'B' : 'W'} />,
      )
    }
  }
  return (
    <g>
      {/* 渐变定义无条件渲染：MarkLayer 的虚子也引用它们 */}
      <defs>
        <radialGradient id="jiebao-stone-black" cx="0.35" cy="0.3" r="0.75">
          <stop offset="0%" stopColor="#4a4a4a" />
          <stop offset="40%" stopColor="#242424" />
          <stop offset="100%" stopColor="#101010" />
        </radialGradient>
        <radialGradient id="jiebao-stone-white" cx="0.35" cy="0.3" r="0.75">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="60%" stopColor="#f5f0e8" />
          <stop offset="100%" stopColor="#d8d1c0" />
        </radialGradient>
      </defs>
      {stones}
    </g>
  )
})

/** 热区层：空点按 alpha=|ownership| 渲染领地色块（黑正白负） */
export const HeatmapLayer = memo(function HeatmapLayer({
  size,
  board,
  ownership,
}: {
  size: BoardSize
  board: Board
  ownership: Float32Array | null
}) {
  if (!ownership) return null
  const { xs, ys } = axesFor(size)
  const cell = cellFor(size)
  const blocks: ReactNode[] = []
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const o = ownership[y * size + x]
      if (o === 0 || board.get({ x, y }) !== 0) continue
      const alpha = Math.min(1, Math.abs(o))
      const fill = o > 0 ? `rgba(16, 14, 10, ${alpha})` : `rgba(250, 248, 242, ${alpha})`
      blocks.push(
        <rect
          key={`${x},${y}`}
          className="board-heat"
          x={xs[x] - cell / 2}
          y={ys[y] - cell / 2}
          width={cell}
          height={cell}
          fill={fill}
        />,
      )
    }
  }
  return <g>{blocks}</g>
})

/** 标记层：最后落子红点、死子红叉、变化虚子、建议色块、hover 虚子、禁入点红圈 */
export const MarkLayer = memo(function MarkLayer({
  size,
  lastMove,
  deadMarks,
  ghostStones,
  suggestionPoints,
  hover,
  forbiddenFlash,
}: {
  size: BoardSize
  lastMove: Point | null
  deadMarks: Set<string>
  ghostStones: Array<{ point: Point; color: Color; opacity: number }>
  suggestionPoints: Point[]
  hover: Point | null
  forbiddenFlash: Point | null
}) {
  const { xs, ys } = axesFor(size)
  const cell = cellFor(size)
  const r = cell * 0.47
  const marks: ReactNode[] = []
  if (lastMove) {
    marks.push(
      <circle
        key="last-move"
        className="board-last-move"
        cx={xs[lastMove.x]}
        cy={ys[lastMove.y]}
        r={cell * 0.15}
      />,
    )
  }
  for (const key of deadMarks) {
    const [x, y] = key.split(',').map(Number)
    const d = cell * 0.32
    marks.push(
      <g key={`dead-${key}`} className="board-dead-mark" strokeWidth={cell * 0.1}>
        <line x1={xs[x] - d} y1={ys[y] - d} x2={xs[x] + d} y2={ys[y] + d} />
        <line x1={xs[x] - d} y1={ys[y] + d} x2={xs[x] + d} y2={ys[y] - d} />
      </g>,
    )
  }
  for (const { point, color, opacity } of ghostStones) {
    marks.push(
      <Stone key={`ghost-${point.x},${point.y}`} v={{ x: xs[point.x], y: ys[point.y] }} r={r} color={color} opacity={opacity} />,
    )
  }
  for (const p of suggestionPoints) {
    marks.push(
      <rect
        key={`sug-${p.x},${p.y}`}
        className="board-suggestion"
        x={xs[p.x] - cell * 0.3}
        y={ys[p.y] - cell * 0.3}
        width={cell * 0.6}
        height={cell * 0.6}
        rx={cell * 0.12}
      />,
    )
  }
  if (hover) {
    marks.push(
      <circle key="hover" className="board-hover" cx={xs[hover.x]} cy={ys[hover.y]} r={cell * 0.44} />,
    )
  }
  if (forbiddenFlash) {
    marks.push(
      <g key={`forbidden-flash-${forbiddenFlash.x}-${forbiddenFlash.y}`} className="shake">
        <circle
          className="forbidden-hint"
          cx={xs[forbiddenFlash.x]}
          cy={ys[forbiddenFlash.y]}
          r={cell * 0.44}
          strokeWidth={cell * 0.09}
        />
      </g>,
    )
  }
  return <g>{marks}</g>
})

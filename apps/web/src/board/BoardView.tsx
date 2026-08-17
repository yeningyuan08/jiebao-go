import { useCallback, useMemo, useRef } from 'react'
import type { MouseEvent } from 'react'
import type { Board, Color, Phase, Point } from '@jiebao/shared'
import { BOARD_VIEWBOX, clientToVertex } from './interaction'
import type { BoardGeometry } from './interaction'
import { GridLayer, HeatmapLayer, MarkLayer, StonesLayer } from './overlays'
import type { BoardSize } from './overlays'
import './board.css'

export interface BoardViewProps {
  size: BoardSize
  board: Board
  phase: Phase
  lastMove: Point | null
  /** vertexKey 集合，scoring 模式红叉标记 */
  deadMarks: Set<string>
  /** size*size，-1..1 黑正白负（null 不渲染热区） */
  ownership: Float32Array | null
  /** 变化图虚子 */
  ghostStones: Array<{ point: Point; color: Color; opacity: number }>
  /** 建议点色块（变着候选） */
  suggestionPoints: Point[]
  /** hover 虚子 */
  hover: Point | null
  interactive: boolean
  coordLabels: 'letters' | 'numbers'
  /** 禁入点红圈 + 抖动动画，由父组件在收到非法反馈时短暂设置 */
  forbiddenFlash: Point | null
  onPointClick: (p: Point) => void
  onPointHover: (p: Point | null) => void
}

/** 非 scoring 阶段传给 MarkLayer 的空集合（引用稳定，保 memo 生效） */
const EMPTY_DEAD: Set<string> = new Set()

/**
 * 自绘 SVG 棋盘：四层渲染且各自 React.memo（落子只重绘石子层）。
 * hover 状态由父组件管理，本组件只做换算回调。
 */
export function BoardView({
  size,
  board,
  phase,
  lastMove,
  deadMarks,
  ownership,
  ghostStones,
  suggestionPoints,
  hover,
  interactive,
  coordLabels,
  forbiddenFlash,
  onPointClick,
  onPointHover,
}: BoardViewProps) {
  const svgRef = useRef<SVGSVGElement | null>(null)
  const geo = useMemo<BoardGeometry>(() => ({ size, viewBox: BOARD_VIEWBOX }), [size])

  const handleClick = useCallback(
    (e: MouseEvent<SVGSVGElement>) => {
      const svg = svgRef.current
      if (!svg) return
      const p = clientToVertex(e.clientX, e.clientY, geo, svg.getBoundingClientRect())
      if (p) onPointClick(p)
    },
    [geo, onPointClick],
  )

  const handleMove = useCallback(
    (e: MouseEvent<SVGSVGElement>) => {
      const svg = svgRef.current
      if (!svg) return
      onPointHover(clientToVertex(e.clientX, e.clientY, geo, svg.getBoundingClientRect()))
    },
    [geo, onPointHover],
  )

  const handleLeave = useCallback(() => onPointHover(null), [onPointHover])

  const interactionHandlers = interactive
    ? { onClick: handleClick, onMouseMove: handleMove, onMouseLeave: handleLeave }
    : {}

  return (
    <svg
      ref={svgRef}
      viewBox={`0 0 ${BOARD_VIEWBOX} ${BOARD_VIEWBOX}`}
      className={interactive ? 'board-view interactive' : 'board-view'}
      role="img"
      aria-label={`${size} 路围棋棋盘`}
      {...interactionHandlers}
    >
      <GridLayer size={size} coordLabels={coordLabels} />
      <StonesLayer size={size} board={board} />
      <HeatmapLayer size={size} board={board} ownership={ownership} />
      <MarkLayer
        size={size}
        lastMove={lastMove}
        deadMarks={phase === 'scoring' ? deadMarks : EMPTY_DEAD}
        ghostStones={ghostStones}
        suggestionPoints={suggestionPoints}
        hover={hover}
        forbiddenFlash={forbiddenFlash}
      />
    </svg>
  )
}

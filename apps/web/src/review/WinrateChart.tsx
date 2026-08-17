import { useMemo, useState } from 'react'
import type { MouseEvent } from 'react'
import type { MoveAnalysis } from '@jiebao/shared'

const VIEW_W = 640
const VIEW_H = 300
const PAD_L = 54
const PAD_R = 14
const PAD_T = 14
const PAD_B = 26
/** |Δwinrate| 超过该值视为胜负翻转点（供讲解引用） */
const FLIP_THRESHOLD = 0.1

interface Point {
  n: number
  x: number
  y: number
  winrate: number
  scoreLead: number
}

interface Props {
  /** 按 moveNumber 索引（分析分批到达，可能暂有空洞） */
  analyses: Array<MoveAnalysis | undefined>
  /** 终局手数（0..total 横轴） */
  total: number
  selected: number
  onSelect: (n: number) => void
}

/**
 * 自绘 SVG 黑胜率曲线（无图表库）：横轴手数、纵轴 0-100%；
 * 相邻 |Δ|>10% 的点画翻转点圆点；悬停 tooltip（手数+胜率+目差）；点击选手中。
 */
export function WinrateChart({ analyses, total, selected, onSelect }: Props) {
  const plotW = VIEW_W - PAD_L - PAD_R
  const plotH = VIEW_H - PAD_T - PAD_B
  const xFor = (n: number) => PAD_L + (total === 0 ? 0 : (n / total) * plotW)
  const yFor = (w: number) => PAD_T + (1 - w) * plotH

  const points = useMemo<Array<Point | null>>(
    () =>
      analyses.map((a, i) =>
        a
          ? {
              n: i,
              x: xFor(i),
              y: yFor(a.winrateFromBlackAfter),
              winrate: a.winrateFromBlackAfter,
              scoreLead: a.scoreLead,
            }
          : null,
      ),
    [analyses, total], // eslint-disable-line react-hooks/exhaustive-deps
  )
  const defined = useMemo(() => points.filter((p): p is Point => p !== null), [points])
  const flips = useMemo(() => {
    const out: Point[] = []
    for (let i = 1; i < points.length; i++) {
      const prev = points[i - 1]
      const cur = points[i]
      if (prev && cur && Math.abs(cur.winrate - prev.winrate) > FLIP_THRESHOLD) out.push(cur)
    }
    return out
  }, [points])

  const [hover, setHover] = useState<Point | null>(null)

  /** 视口像素 → 最近的定义点（无则 null） */
  const nearestPoint = (clientX: number, el: SVGSVGElement): Point | null => {
    const rect = el.getBoundingClientRect()
    const vx = PAD_L + ((clientX - rect.left) / rect.width) * VIEW_W
    let best: Point | null = null
    let bestDist = Infinity
    for (const p of defined) {
      const d = Math.abs(p.x - vx)
      if (d < bestDist) {
        bestDist = d
        best = p
      }
    }
    return best
  }

  const handleMove = (e: MouseEvent<SVGSVGElement>) => {
    setHover(nearestPoint(e.clientX, e.currentTarget))
  }

  const handleClick = (e: MouseEvent<SVGSVGElement>) => {
    const p = nearestPoint(e.clientX, e.currentTarget)
    if (p) onSelect(p.n)
  }

  const polyline = defined.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
  const selectedPoint = points[selected] ?? null
  // HTML 浮层提示（固定字号，不随 SVG 缩放）；靠右/靠上时翻转方向防溢出
  const tipPctX = hover ? Math.min(Math.max((hover.x / VIEW_W) * 100, 2), 98) : 0
  const tipPctY = hover ? Math.min(Math.max((hover.y / VIEW_H) * 100, 2), 98) : 0
  const tipClass = `winrate-tip${hover && tipPctX > 72 ? ' winrate-tip-left' : ''}${
    hover && tipPctY < 16 ? ' winrate-tip-below' : ''
  }`

  return (
    <div className="review-chart-wrap">
      <svg
        className="review-chart"
        viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
        role="img"
        aria-label="黑胜率曲线"
        onMouseMove={handleMove}
        onMouseLeave={() => setHover(null)}
        onClick={handleClick}
      >
        {/* 纵轴 0-100% 网格与标签 */}
        {[0, 0.25, 0.5, 0.75, 1].map((w) => (
          <g key={w}>
            <line
              className="review-grid-line"
              x1={PAD_L}
              y1={yFor(w)}
              x2={VIEW_W - PAD_R}
              y2={yFor(w)}
            />
            <text className="review-axis-label" x={PAD_L - 6} y={yFor(w) + 4} textAnchor="end">
              {Math.round(w * 100)}%
            </text>
          </g>
        ))}
        {/* 横轴手数刻度（0 与终局必标，中间抽 3 个） */}
        {Array.from(new Set([0, Math.round(total / 3), Math.round((2 * total) / 3), total])).map(
          (n) => (
            <text key={n} className="review-axis-label" x={xFor(n)} y={VIEW_H - 8} textAnchor="middle">
              {n}
            </text>
          ),
        )}
        {defined.length === 0 ? (
          <text className="review-axis-label" x={VIEW_W / 2} y={VIEW_H / 2} textAnchor="middle">
            分析中…
          </text>
        ) : (
          <>
            <polyline className="winrate-line" points={polyline} />
            {flips.map((p) => (
              <circle key={`flip-${p.n}`} className="winrate-flip" cx={p.x} cy={p.y} r={5} />
            ))}
            {selectedPoint && <circle className="winrate-selected" cx={selectedPoint.x} cy={selectedPoint.y} r={6} />}
          </>
        )}
      </svg>
      {hover && (
        <div
          className={tipClass}
          style={{ left: `${tipPctX}%`, top: `${tipPctY}%` }}
          role="tooltip"
        >
          <div>第 {hover.n} 手 · 黑胜率 {Math.round(hover.winrate * 100)}%</div>
          <div>
            黑目差 {hover.scoreLead > 0 ? '+' : ''}
            {hover.scoreLead.toFixed(1)}
          </div>
        </div>
      )}
    </div>
  )
}

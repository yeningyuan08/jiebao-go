import type { Point } from '@jiebao/shared'
import { pointToLabel } from '@jiebao/shared'
import { useGameStore } from '../state/store'

/** 引擎自评文案（黑视角目差 → 黑好/白好 × 目） */
function leadText(lead: number): string {
  if (lead > 0) return `黑好 ${lead.toFixed(1)} 目`
  if (lead < 0) return `白好 ${(-lead).toFixed(1)} 目`
  return '均势'
}

/** 坐标 → "Q16" 样式标签 */
function moveLabel(p: Point, size: number): string {
  const l = pointToLabel(p, size)
  return `${l.h}${l.v}`
}

/**
 * 变着面板（phase='review'）：在终局面请求变着候选（AI 未选择的下法），
 * 点击候选把其 pv 前 N 手作为虚子叠加到棋盘；「回到实战」清除。
 */
export function VariationsPanel() {
  const gameState = useGameStore((s) => s.gameState)
  const selectedMove = useGameStore((s) => s.selectedMove)
  const variation = useGameStore((s) => s.variation)
  const requestVariation = useGameStore((s) => s.requestVariation)
  const applyVariationCandidate = useGameStore((s) => s.applyVariationCandidate)
  const clearVariation = useGameStore((s) => s.clearVariation)

  const moves = gameState?.moves ?? []
  const total = moves.length
  const atEnd = selectedMove === total
  const applied = variation?.appliedCandidateIndex ?? null

  if (!atEnd) {
    return <p className="game-hint">回到终局后可查看变着（AI 未选择的下法）</p>
  }

  return (
    <div className="variations-panel">
      <div className="game-actions">
        <button className="btn" onClick={() => requestVariation(moves)}>
          查看变着
        </button>
        {applied !== null && (
          <button className="btn" onClick={clearVariation}>
            回到实战
          </button>
        )}
      </div>

      {variation && variation.candidates.length === 0 && (
        <p className="game-hint">变着分析中…</p>
      )}
      {variation && variation.candidates.length > 0 && (
        <div className="review-candidates">
          {variation.candidates.map((c, i) => (
            <button
              key={i}
              type="button"
              className={applied === i ? 'review-candidate active' : 'review-candidate'}
              onClick={() => applyVariationCandidate(i)}
            >
              <span className="review-candidate-move">
                {c.move.point ? moveLabel(c.move.point, gameState!.config.boardSize) : '虚手'}
                <span className="review-candidate-color">{c.move.color === 'B' ? '（黑）' : '（白）'}</span>
              </span>
              <span className="review-candidate-stat">
                黑胜率 {Math.round(c.winrateFromBlack * 100)}% · {leadText(c.scoreLead)}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

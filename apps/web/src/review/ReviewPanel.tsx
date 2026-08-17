import { useCallback, useMemo, useState } from 'react'
import type { Color, Move, Point } from '@jiebao/shared'
import { pointToLabel } from '@jiebao/shared'
import { BoardView } from '../board/BoardView'
import { CommentaryPanel } from '../llm/CommentaryPanel'
import { replayBoard, useGameStore } from '../state/store'
import { VariationsPanel } from './VariationsPanel'
import { WinrateChart } from './WinrateChart'

/** 引用稳定的空常量（保 BoardView 各层 memo 生效） */
const EMPTY_DEAD: Set<string> = new Set()

/** 黑视角目差文案 */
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

/** 变着虚子（候选 pv 前 N 手，N≤6；pass 无坐标跳过） */
function ghostStonesOf(pv: Move[]): Array<{ point: Point; color: Color; opacity: number }> {
  const out: Array<{ point: Point; color: Color; opacity: number }> = []
  for (const m of pv.slice(0, 6)) {
    if (!m.point) continue
    out.push({ point: m.point, color: m.color, opacity: 0.5 })
  }
  return out
}

/**
 * 复盘面板（phase='review'）：左侧棋盘重放选中局面（点击交叉点 → 跳到该点最近一手），
 * 右侧胜率曲线 + 手数导航 + 选中手数据卡 + 变着面板；分析中显示进度条。
 */
export function ReviewPanel() {
  const gameState = useGameStore((s) => s.gameState)
  const reviewAnalyses = useGameStore((s) => s.reviewAnalyses)
  const reviewProgress = useGameStore((s) => s.reviewProgress)
  const selectedMove = useGameStore((s) => s.selectedMove)
  const variation = useGameStore((s) => s.variation)
  const lastError = useGameStore((s) => s.lastError)
  const moveComments = useGameStore((s) => s.moveComments)
  const reviewMode = useGameStore((s) => s.reviewMode)
  const reviewDataMode = useGameStore((s) => s.reviewDataMode)
  const reviewRequested = useGameStore((s) => s.reviewRequested)
  const selectMove = useGameStore((s) => s.selectMove)
  const setReviewMode = useGameStore((s) => s.setReviewMode)
  const requestReview = useGameStore((s) => s.requestReview)
  const requestNewGame = useGameStore((s) => s.requestNewGame)

  const config = gameState!.config
  const moves = gameState!.moves
  const total = moves.length

  // 选中手 k → 重放前 k 手（复用 store 的 replayBoard；历史手均合法）
  const board = useMemo(() => replayBoard(config, moves.slice(0, selectedMove)), [config, moves, selectedMove])
  const lastMovePoint = selectedMove > 0 ? (moves[selectedMove - 1]?.point ?? null) : null

  // 变化图虚子：仅在终局面且候选已应用时叠加；首手点同时作建议色块
  const applied = variation?.appliedCandidateIndex ?? null
  const candidate = applied !== null ? (variation?.candidates[applied] ?? null) : null
  const ghosts = useMemo(
    () => (selectedMove === total && candidate ? ghostStonesOf(candidate.pv) : []),
    [selectedMove, total, candidate],
  )
  const suggestions = useMemo(
    () => (selectedMove === total && candidate?.pv[0]?.point ? [candidate.pv[0].point] : []),
    [selectedMove, total, candidate],
  )

  /** 点击交叉点 → 跳到该点最近一次落子的手数（无则忽略） */
  const handlePointClick = useCallback(
    (p: Point) => {
      for (let i = moves.length - 1; i >= 0; i--) {
        const m = moves[i]!
        if (m.point && m.point.x === p.x && m.point.y === p.y) {
          selectMove(i + 1)
          return
        }
      }
    },
    [moves, selectMove],
  )

  const [navInput, setNavInput] = useState<string | null>(null)
  const commitNav = useCallback(() => {
    if (navInput === null) return
    const n = Math.round(Number(navInput))
    setNavInput(null)
    if (!Number.isFinite(n)) return
    selectMove(Math.min(total, Math.max(0, n)))
  }, [navInput, total, selectMove])

  const selected = reviewAnalyses[selectedMove]
  const progressActive = reviewProgress !== null && reviewProgress.done < reviewProgress.total

  return (
    <div className="game-layout">
      <div className="board-wrap">
        <BoardView
          size={config.boardSize}
          board={board}
          phase="review"
          lastMove={lastMovePoint}
          deadMarks={EMPTY_DEAD}
          ownership={null}
          ghostStones={ghosts}
          suggestionPoints={suggestions}
          hover={null}
          interactive
          coordLabels="letters"
          forbiddenFlash={null}
          onPointClick={handlePointClick}
          onPointHover={() => {}}
        />
      </div>

      <aside className="game-panel">
        <h2>复盘</h2>

        {/* M8 两档复盘：分析中切换下次生效 */}
        <div className="review-mode">
          <button
            type="button"
            className={`btn review-mode-btn${reviewMode === 'quick' ? ' active' : ''}`}
            onClick={() => setReviewMode('quick')}
          >
            快速复盘
          </button>
          <button
            type="button"
            className={`btn review-mode-btn${reviewMode === 'full' ? ' active' : ''}`}
            onClick={() => setReviewMode('full')}
          >
            完整分析
          </button>
        </div>
        <p className="game-hint">
          快速约 1 分钟内 · 完整约 2–3 分钟{progressActive ? '（分析中切换下次生效）' : ''}
        </p>

        <div className="game-actions">
          <button
            className="btn"
            onClick={() => {
              if (window.confirm('放弃当前对局，返回开局设置？')) requestNewGame()
            }}
          >
            新对局
          </button>
        </div>

        {reviewRequested && !progressActive && (
          <div className="review-reanalyze">
            <p className="game-hint">分析启动中…</p>
          </div>
        )}

        {progressActive && (
          <div className="review-progress">
            <div className="review-progress-bar">
              <div
                className="review-progress-fill"
                style={{ width: `${(reviewProgress.done / reviewProgress.total) * 100}%` }}
              />
            </div>
            <span className="review-progress-text">
              分析中 {reviewProgress.done}/{reviewProgress.total}
            </span>
          </div>
        )}

        {!reviewRequested && !progressActive && lastError?.code === 'review_failed' && (
          <div className="review-reanalyze">
            <p className="game-hint">分析中断</p>
            <button className="btn" onClick={() => requestReview()}>
              重试
            </button>
          </div>
        )}
        {!reviewRequested && !progressActive && lastError?.code !== 'review_failed' && (
          <div className="review-reanalyze">
            <button className="btn" onClick={() => requestReview()}>
              重新分析
            </button>
          </div>
        )}

        <WinrateChart
          analyses={reviewAnalyses}
          total={total}
          selected={selectedMove}
          onSelect={selectMove}
        />

        <div className="review-nav">
          <button className="btn" disabled={selectedMove === 0} onClick={() => selectMove(selectedMove - 1)}>
            ◀
          </button>
          <input
            type="number"
            min={0}
            max={total}
            value={navInput ?? selectedMove}
            aria-label="手数"
            onChange={(e) => setNavInput(e.target.value)}
            onBlur={commitNav}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitNav()
            }}
          />
          <button className="btn" disabled={selectedMove === total} onClick={() => selectMove(selectedMove + 1)}>
            ▶
          </button>
          <button className="btn" onClick={() => selectMove(total)}>
            回到终局
          </button>
        </div>

        <div className="review-card">
          {!selected ? (
            <p className="game-hint">该手分析中…</p>
          ) : (
            <>
              <div className="review-card-title">
                {selectedMove === 0 ? '初始局面' : `第 ${selectedMove} 手（${selected.move && selected.move.color === 'B' ? '黑' : '白'}）`}
                {reviewDataMode && (
                  <span className="review-mode-badge">{reviewDataMode === 'quick' ? '快速档' : '完整档'}</span>
                )}
              </div>
              <div className="review-winrate">
                {Math.round(selected.winrateFromBlackBefore * 100)}%
                <span className={selected.winrateFromBlackAfter >= selected.winrateFromBlackBefore ? 'review-up' : 'review-down'}>
                  {selected.winrateFromBlackAfter >= selected.winrateFromBlackBefore ? ' ▲ ' : ' ▼ '}
                </span>
                {Math.round(selected.winrateFromBlackAfter * 100)}%（黑胜率）
              </div>
              <div className="game-stats">
                <span>黑目差 {leadText(selected.scoreLead)}</span>
                {selected.topMoves.length > 0 ? (
                  <>
                    <span className="review-best">
                      AI 首选{' '}
                      {selected.topMoves[0]!.move.point
                        ? moveLabel(selected.topMoves[0]!.move.point, config.boardSize)
                        : '虚手'}
                      {selected.topMoves[0]!.move.color === 'B' ? '（黑）' : '（白）'} · 黑胜率{' '}
                      {Math.round(selected.topMoves[0]!.winrateFromBlack * 100)}%
                    </span>
                    {selected.topMoves.slice(0, 3).map((t, i) => (
                      <span key={i} className="review-topmove">
                        {t.move.point ? moveLabel(t.move.point, config.boardSize) : '虚手'} · 黑胜率{' '}
                        {Math.round(t.winrateFromBlack * 100)}% · {leadText(t.scoreLead)}
                      </span>
                    ))}
                  </>
                ) : (
                  <span>无候选（终局）</span>
                )}
              </div>
              {moveComments[selectedMove] && (
                <div className="review-comment">
                  <span className="review-comment-label">洁宝点评</span>
                  {moveComments[selectedMove]}
                </div>
              )}
            </>
          )}
        </div>

        <VariationsPanel />

        <CommentaryPanel />

        {lastError && <div className="game-error">{lastError.message}</div>}
      </aside>
    </div>
  )
}

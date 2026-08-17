import { useCallback, useMemo, useState } from 'react'
import type { Color, Point, Ruleset } from '@jiebao/shared'
import { vertexKey } from '../board/interaction'
import { BoardView } from '../board/BoardView'
import { useGameStore } from '../state/store'

/** 引用稳定的空常量（保 BoardView 各层 memo 生效） */
const EMPTY_GHOSTS: Array<{ point: Point; color: Color; opacity: number }> = []
const EMPTY_SUGGESTIONS: Point[] = []

/** 引擎自评文案（黑视角 → 黑好/白好 × 目） */
function leadText(lead: number): string {
  if (lead > 0) return `黑好 ${trim(lead)} 目`
  if (lead < 0) return `白好 ${trim(-lead)} 目`
  return '均势'
}

function trim(v: number): string {
  return String(Math.round(v * 10) / 10)
}

/**
 * 点目面板（phase='scoring'）：棋盘可点有子点标记死子（红叉实时重算），
 * 结果卡中日双计分并排可切换高亮 + 引擎自评行（discrepancy 黄色警示）+ 继续对局。
 */
export function ScoringPanel() {
  const gameState = useGameStore((s) => s.gameState)
  const board = useGameStore((s) => s.board)
  const scoringResult = useGameStore((s) => s.scoringResult)
  const scoringLoading = useGameStore((s) => s.scoringLoading)
  const hover = useGameStore((s) => s.hover)
  const lastError = useGameStore((s) => s.lastError)
  const setHover = useGameStore((s) => s.setHover)
  const send = useGameStore((s) => s.send)
  const requestReview = useGameStore((s) => s.requestReview)
  const requestNewGame = useGameStore((s) => s.requestNewGame)

  const config = gameState?.config
  const [activeRules, setActiveRules] = useState<Ruleset>(config?.rules ?? 'chinese')

  const deadMarks = useMemo(
    () => new Set((scoringResult?.dead ?? []).map((p) => vertexKey(p))),
    [scoringResult?.dead],
  )

  const handlePointClick = useCallback(
    (p: Point) => {
      // 空点无操作；有子点 toggle 死子（服务端权威判定）
      if (board?.hasStone(p)) send({ type: 'scoring.toggleDead', point: p })
    },
    [board, send],
  )

  if (!gameState || !board || !config) return null

  return (
    <div className="game-layout">
      <div className="board-wrap">
        <BoardView
          size={config.boardSize}
          board={board}
          phase="scoring"
          lastMove={gameState.lastMove?.point ?? null}
          deadMarks={deadMarks}
          ownership={scoringResult?.ownership ?? null}
          ghostStones={EMPTY_GHOSTS}
          suggestionPoints={EMPTY_SUGGESTIONS}
          hover={hover}
          interactive
          coordLabels="letters"
          forbiddenFlash={null}
          onPointClick={handlePointClick}
          onPointHover={setHover}
        />
      </div>

      <aside className="game-panel">
        <h2>点目计算</h2>
        {scoringLoading ? (
          <div className="game-banner">
            <span className="game-turn">
              <span className="spinner" aria-hidden="true" /> 点目计算中…
            </span>
          </div>
        ) : !scoringResult ? (
          <p className="game-hint">点目计算失败，可继续对局或稍后重试</p>
        ) : (
          <>
            <div className="scoring-results">
              <button
                type="button"
                className={activeRules === 'chinese' ? 'scoring-card active' : 'scoring-card'}
                onClick={() => setActiveRules('chinese')}
              >
                <span className="scoring-rules">中国数子法</span>
                <span className="scoring-result">{scoringResult.chinese.result}</span>
                <span className="scoring-detail">
                  黑 {scoringResult.chinese.black} 子 · 白 {scoringResult.chinese.white} 子
                </span>
              </button>
              <button
                type="button"
                className={activeRules === 'japanese' ? 'scoring-card active' : 'scoring-card'}
                onClick={() => setActiveRules('japanese')}
              >
                <span className="scoring-rules">日本数目法</span>
                <span className="scoring-result">{scoringResult.japanese.result}</span>
                <span className="scoring-detail">
                  黑 {scoringResult.japanese.black} 目 · 白 {scoringResult.japanese.white} 目
                </span>
              </button>
            </div>

            <div className="game-stats">
              <span>引擎自评 {leadText(scoringResult.engineScoreLead)}</span>
            </div>
            {scoringResult.discrepancy && (
              <div className="scoring-warning">与引擎自评差异较大，请检查死子标记</div>
            )}

            <p className="game-hint">点目由 KataGo 归属判断 + 人工死子标记，仅供参考</p>

            <div className="game-actions">
              <button className="btn primary" onClick={() => send({ type: 'game.resume' })}>
                继续对局
              </button>
              <button className="btn" onClick={() => requestReview()}>
                开始复盘
              </button>
              <button
                className="btn"
                onClick={() => {
                  if (window.confirm('放弃当前对局，返回开局设置？')) requestNewGame()
                }}
              >
                新对局
              </button>
            </div>
          </>
        )}
        {lastError && <div className="game-error">{lastError.message}</div>}
      </aside>
    </div>
  )
}

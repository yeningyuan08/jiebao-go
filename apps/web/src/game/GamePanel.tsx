import { useCallback } from 'react'
import type { Color, Point } from '@jiebao/shared'
import { BoardView } from '../board/BoardView'
import { ReviewPanel } from '../review/ReviewPanel'
import { ScoringPanel } from '../scoring/ScoringPanel'
import { SetupPanel } from '../setup/SetupPanel'
import { useGameStore } from '../state/store'

/** 引用稳定的空常量（保 BoardView 各层 memo 生效） */
const EMPTY_DEAD: Set<string> = new Set()
const EMPTY_GHOSTS: Array<{ point: Point; color: Color; opacity: number }> = []
const EMPTY_SUGGESTIONS: Point[] = []

/** 对弈面板：playing 棋盘+按钮，scoring 转点目面板，review 转复盘面板，setup 转 SetupPanel */
export function GamePanel() {
  const gameState = useGameStore((s) => s.gameState)
  const board = useGameStore((s) => s.board)
  const hover = useGameStore((s) => s.hover)
  const lastError = useGameStore((s) => s.lastError)
  const forbiddenFlash = useGameStore((s) => s.forbiddenFlash)
  const lastEngineMove = useGameStore((s) => s.lastEngineMove)
  const setHover = useGameStore((s) => s.setHover)
  const send = useGameStore((s) => s.send)

  const handlePointClick = useCallback((p: Point) => send({ type: 'move.play', point: p }), [send])
  const handlePointHover = useCallback((p: Point | null) => setHover(p), [setHover])

  const phase = gameState?.phase ?? 'setup'
  if (phase === 'setup' || !gameState || !board) {
    return <SetupPanel />
  }

  const config = gameState.config
  const humanTurn = gameState.turn === config.playerColor
  const thinking = gameState.engineThinking

  if (phase === 'scoring') {
    return <ScoringPanel />
  }

  if (phase === 'review') {
    return <ReviewPanel />
  }

  // phase === 'playing'
  const engineColor: Color = config.playerColor === 'B' ? 'W' : 'B'
  // M-3：engine.move.scoreLead 服务端已黑视角归一化，直接展示
  const leadFromBlack = lastEngineMove?.scoreLead ?? 0

  return (
    <div className="game-layout">
      <div className="board-wrap">
        <BoardView
          size={config.boardSize}
          board={board}
          phase={phase}
          lastMove={gameState.lastMove?.point ?? null}
          deadMarks={EMPTY_DEAD}
          ownership={null}
          ghostStones={EMPTY_GHOSTS}
          suggestionPoints={EMPTY_SUGGESTIONS}
          hover={hover}
          interactive={humanTurn && !thinking}
          coordLabels="letters"
          forbiddenFlash={forbiddenFlash}
          onPointClick={handlePointClick}
          onPointHover={handlePointHover}
        />
      </div>

      <aside className="game-panel">
        <div className="game-banner">
          {thinking ? (
            <span className="game-turn">
              <span className="spinner" aria-hidden="true" /> 洁宝思考中…
            </span>
          ) : (
            <span className="game-turn">
              轮到{gameState.turn === 'B' ? '黑' : '白'}
              {gameState.turn === config.playerColor ? '（你）' : '（洁宝）'}
            </span>
          )}
          {gameState.bothPassed && <span className="game-hint">双方虚手，可点击终局计算</span>}
          {gameState.engineStyle && (
            <p className="game-hint" title="入门档乱战模式：洁宝本局棋风与手滑倾向">
              洁宝本局棋风：{gameState.engineStyle}
            </p>
          )}
        </div>

        <div className="game-stats">
          <span>
            提子：黑 {gameState.captures.B} · 白 {gameState.captures.W}
          </span>
          {lastEngineMove && (
            <>
              <span>黑胜率 {Math.round(lastEngineMove.winrateFromBlack * 100)}%</span>
              <span>
                黑目差 {leadFromBlack > 0 ? '+' : ''}
                {leadFromBlack.toFixed(1)}
              </span>
              <span>
                {lastEngineMove.visits} visits · {Math.round(lastEngineMove.latencyMs)}ms
              </span>
            </>
          )}
        </div>

        <div className="game-actions">
          <button
            className="btn"
            disabled={!humanTurn || thinking}
            onClick={() => send({ type: 'move.pass' })}
          >
            虚手
          </button>
          <button className="btn" onClick={() => send({ type: 'move.undo' })}>
            悔棋
          </button>
          <button className="btn" disabled={thinking} onClick={() => send({ type: 'game.finish' })}>
            终局计算
          </button>
        </div>

        <p className="game-hint">
          你执{config.playerColor === 'B' ? '黑' : '白'}，洁宝执{engineColor === 'B' ? '黑' : '白'}
        </p>

        {lastError && <div className="game-error">{lastError.message}</div>}
      </aside>
    </div>
  )
}

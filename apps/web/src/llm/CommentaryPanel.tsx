import { useState } from 'react'
import { useGameStore } from '../state/store'

/** 免责脚注（固定文案） */
const DISCLAIMER = '本解说由 DeepSeek 大模型生成，仅供参考；胜率与目差数据来自 KataGo 本地引擎。'
const NO_KEY_TOOLTIP = '请先在设置中配置 DeepSeek API Key'

/** 与讲解请求相关的错误码（显示错误 + 重试按钮） */
const LLM_ERROR_CODES = new Set(['llm_failed', 'no_api_key', 'no_review_data', 'llm_in_progress', 'invalid_move'])

/**
 * 讲解面板（review 阶段挂载，与复盘数据卡并排）：
 * 「开始复盘讲解」（全盘 JSON → 结构化渲染）与「讲解本手」（选中手纯文本 → 数据卡）
 * 两路流式打字机；完成后结构化渲染 summary/关键处/逐手点评（点击跳手）；
 * JSON 解析失败降级纯文本；失败态可重试；无 key 禁用按钮并 tooltip 引导设置。
 */
export function CommentaryPanel() {
  const llmStreaming = useGameStore((s) => s.llmStreaming)
  const llmGameResult = useGameStore((s) => s.llmGameResult)
  const selectedMove = useGameStore((s) => s.selectedMove)
  const movesTotal = useGameStore((s) => s.gameState?.moves.length ?? 0)
  const deepseekKeyMasked = useGameStore((s) => s.deepseekKeyMasked)
  const settingsLoaded = useGameStore((s) => s.settingsLoaded)
  const lastError = useGameStore((s) => s.lastError)
  const requestLlmCommentary = useGameStore((s) => s.requestLlmCommentary)
  const selectMove = useGameStore((s) => s.selectMove)

  /** 最近一次请求的 scope（失败重试用） */
  const [lastScope, setLastScope] = useState<'game' | 'move' | null>(null)

  const streaming = llmStreaming !== null
  const noKey = settingsLoaded && deepseekKeyMasked === null
  const llmError = lastError && LLM_ERROR_CODES.has(lastError.code) ? lastError : null
  const parsed = llmGameResult?.parsed ?? null

  const request = (scope: 'game' | 'move') => {
    setLastScope(scope)
    requestLlmCommentary(scope)
  }

  return (
    <section className="commentary-panel">
      <h3>洁宝讲解</h3>

      <div className="game-actions">
        <button
          className="btn"
          disabled={streaming || noKey}
          title={noKey ? NO_KEY_TOOLTIP : undefined}
          onClick={() => request('game')}
        >
          开始复盘讲解
        </button>
        <button
          className="btn"
          disabled={streaming || noKey || selectedMove < 1 || selectedMove > movesTotal}
          title={noKey ? NO_KEY_TOOLTIP : selectedMove < 1 ? '请先选中一手棋' : undefined}
          onClick={() => request('move')}
        >
          讲解本手
        </button>
      </div>

      {streaming && (
        <div className="commentary-streaming">
          <span className="spinner" aria-hidden="true" />
          <div className="commentary-text">{llmStreaming!.text || '生成中…'}</div>
        </div>
      )}

      {!streaming && llmError && (
        <div className="commentary-failed">
          <span className="game-error">{llmError.message}</span>
          {lastScope && (
            <button className="btn" onClick={() => request(lastScope)}>
              重试
            </button>
          )}
        </div>
      )}

      {!streaming && !llmError && parsed && (
        <div className="commentary-result">
          <p className="commentary-summary">{parsed.summary}</p>
          {parsed.turningPoints.length > 0 && (
            <div className="commentary-section">
              <div className="commentary-label">关键处（点击跳转）</div>
              {parsed.turningPoints.map((t) => (
                <button key={t.moveNumber} className="commentary-jump" onClick={() => selectMove(t.moveNumber)}>
                  第 {t.moveNumber} 手：{t.reason}
                </button>
              ))}
            </div>
          )}
          {parsed.moveComments.length > 0 && (
            <div className="commentary-section">
              <div className="commentary-label">逐手点评（点击跳转）</div>
              {parsed.moveComments.map((c) => (
                <button key={c.moveNumber} className="commentary-jump" onClick={() => selectMove(c.moveNumber)}>
                  第 {c.moveNumber} 手：{c.comment}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {!streaming && !llmError && llmGameResult && !parsed && (
        <div className="commentary-text commentary-fallback">{llmGameResult.text}</div>
      )}

      <p className="commentary-disclaimer">{DISCLAIMER}</p>
    </section>
  )
}

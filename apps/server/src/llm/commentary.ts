import { randomUUID } from 'node:crypto'
import type { ClientMessage, GameState, MoveAnalysis, ScoringResult, ServerMessage } from '@jiebao/shared'
import { streamChat } from './deepseek.js'
import type { ChatMessage } from './deepseek.js'
import { buildGamePrompt, buildMovePrompt, buildSystemPrompt } from './prompt.js'

/** M7 讲解模型与采样温度 */
export const LLM_MODEL = 'deepseek-v4-flash'
export const LLM_TEMPERATURE = 0.7

/**
 * 讲解所需的会话接口（GameSession 结构满足；单测可用轻量替身）：
 * 会话只持有 LLM 流生命周期（AbortController/忙碌态），请求处理在本文件。
 */
export interface CommentarySession {
  readonly state: GameState
  /** 最近一次完整复盘结果（M6；讲解数据源，黑视角归一化已保证） */
  readonly lastReviewResult: MoveAnalysis[] | null
  /** 点目快照（讲解引用结果文案） */
  readonly scoringSnapshotResult: ScoringResult | null
  /** 当前代际（广播前比对，不匹配静默丢弃） */
  readonly generationValue: number
  /** LLM 讲解流进行中 */
  readonly llmBusy: boolean
  /** 开始新讲解流（作废旧流）；返回新 controller 供取消 */
  beginLlmStream(): AbortController
  /** 结束讲解流（仅当仍是当前流时清位，防旧流 finally 误清新流） */
  endLlmStream(controller: AbortController): void
  /** LLM 广播（代际不匹配静默丢弃） */
  broadcastLlm(msg: ServerMessage, gen: number): void
  /** 逐手讲解完成后挂到主谱节点 comment；越界返回 false */
  setMoveComment(moveNumber: number, text: string): boolean
}

export type LlmCommentaryRequest = Extract<ClientMessage, { type: 'llm.commentary' }>

/** 流工厂（单测注入可控流；生产为 streamChat） */
export type LlmStreamFn = (
  req: { apiKey: string; responseFormat: 'json_object' | 'text'; signal: AbortSignal },
  messages: ChatMessage[],
) => Promise<AsyncIterable<string>>

export const defaultLlmStream: LlmStreamFn = (req, messages) =>
  streamChat(
    {
      apiKey: req.apiKey,
      model: LLM_MODEL,
      temperature: LLM_TEMPERATURE,
      responseFormat: req.responseFormat,
      signal: req.signal,
    },
    messages,
  )

/**
 * llm.commentary 处理（严格 review 守卫 + 代际取消 + 流式广播）：
 * - 仅 phase==='review'（wrong_phase）；未复盘 → no_review_data；无 key → no_api_key；
 *   讲解进行中 → llm_in_progress；本手手数不在主谱范围 → invalid_move。
 * - scope='game'：lastReview 全量 + 点目结果文案 → JSON 输出要求；逐 delta 广播 llm.token，
 *   结束广播 llm.done。
 * - scope='move'：聚焦该手纯文本；完成后 fullText 存对应 GameNode.comment。
 * - 每个广播前查代际（broadcastLlm），不匹配静默丢弃；失败 → llm_failed。
 */
export async function handleLlmCommentary(
  session: CommentarySession,
  msg: LlmCommentaryRequest,
  apiKey: string | null,
  stream: LlmStreamFn = defaultLlmStream,
): Promise<void> {
  const gen = session.generationValue
  const emit = (m: ServerMessage) => session.broadcastLlm(m, gen)

  if (session.state.phase !== 'review') {
    emit({ type: 'error', code: 'wrong_phase', message: '讲解仅在复盘阶段可用' })
    return
  }
  if (!apiKey) {
    emit({ type: 'error', code: 'no_api_key', message: '请先在设置中配置 DeepSeek API Key' })
    return
  }
  const review = session.lastReviewResult
  if (!review || review.length === 0) {
    emit({ type: 'error', code: 'no_review_data', message: '请先完成复盘分析' })
    return
  }
  if (session.llmBusy) {
    emit({ type: 'error', code: 'llm_in_progress', message: '讲解生成中，请稍候' })
    return
  }

  const state = session.state
  const config = state.config
  const messages: ChatMessage[] = [{ role: 'system', content: buildSystemPrompt() }]
  let responseFormat: 'json_object' | 'text'
  let moveNumber: number | null = null

  if (msg.scope === 'game') {
    const scoring = session.scoringSnapshotResult
    const result = scoring ? (config.rules === 'chinese' ? scoring.chinese.result : scoring.japanese.result) : undefined
    responseFormat = 'json_object'
    messages.push({
      role: 'user',
      content: buildGamePrompt({
        boardSize: config.boardSize,
        rules: config.rules,
        komi: config.komi, // M5 口径：komi 一律用 config 原值
        playerColor: config.playerColor,
        result,
        analyses: review,
      }),
    })
  } else {
    const n = msg.moveNumber
    if (!Number.isInteger(n) || (n as number) < 1 || (n as number) > state.moves.length) {
      emit({ type: 'error', code: 'invalid_move', message: '该手不在主谱范围内' })
      return
    }
    moveNumber = n as number
    const analysis = review[moveNumber]
    if (!analysis || !analysis.move) {
      emit({ type: 'error', code: 'invalid_move', message: '该手暂无分析数据' })
      return
    }
    responseFormat = 'text'
    messages.push({
      role: 'user',
      content: buildMovePrompt({
        boardSize: config.boardSize,
        rules: config.rules,
        komi: config.komi,
        playerColor: config.playerColor,
        moveNumber,
        move: analysis.move,
        analysis,
        nextAnalyses: review.slice(moveNumber + 1),
      }),
    })
  }

  const id = randomUUID()
  const controller = session.beginLlmStream()
  let full = ''
  try {
    const iterable = await stream({ apiKey, responseFormat, signal: controller.signal }, messages)
    for await (const delta of iterable) {
      full += delta
      emit({ type: 'llm.token', id, delta })
    }
    emit({ type: 'llm.done', id, fullText: full })
    // M7 审查 Minor 3：落库前查代际（与 catch/广播一致），新对局不写旧流点评
    if (msg.scope === 'move' && gen === session.generationValue) {
      session.setMoveComment(moveNumber!, full)
    }
  } catch (err) {
    if (controller.signal.aborted || session.generationValue !== gen) return // 取消/代际作废：静默
    console.error(`[llm] 讲解生成失败: ${err instanceof Error ? err.message : String(err)}`)
    emit({ type: 'error', code: 'llm_failed', message: '讲解生成失败，请稍后重试' })
  } finally {
    session.endLlmStream(controller)
  }
}

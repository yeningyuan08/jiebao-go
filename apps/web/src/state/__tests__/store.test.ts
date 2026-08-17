import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseGameCommentary, replayBoard, useGameStore } from '../store'
import { send } from '../../ws/client'
import type { GameConfig, GameState, MoveAnalysis } from '@jiebao/shared'

vi.mock('../../ws/client', () => ({ send: vi.fn(), connect: vi.fn() }))

function makeState(over: Partial<GameState> = {}): GameState {
  return {
    phase: 'playing',
    config: {
      boardSize: 9,
      komi: 7.5,
      rules: 'chinese',
      playerColor: 'B',
      engineLevel: 'beginner',
      initialStones: [
        { color: 'B', point: { x: 6, y: 2 } },
        { color: 'B', point: { x: 2, y: 6 } },
      ],
      firstPlayer: 'W',
    },
    moves: [{ color: 'W', point: { x: 4, y: 4 } }],
    captures: { B: 0, W: 0 },
    turn: 'B',
    lastMove: { color: 'W', point: { x: 4, y: 4 } },
    engineThinking: false,
    bothPassed: false,
    ...over,
  }
}

function captureConfig(): GameConfig {
  return {
    boardSize: 9,
    komi: 7.5,
    rules: 'chinese',
    playerColor: 'B',
    engineLevel: 'beginner',
    // 白 (0,1) 仅一气 (0,0)：黑落 (0,0) 提之
    initialStones: [
      { color: 'W', point: { x: 0, y: 1 } },
      { color: 'B', point: { x: 1, y: 1 } },
      { color: 'B', point: { x: 0, y: 2 } },
    ],
    firstPlayer: 'W',
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  useGameStore.setState({
    gameState: null,
    board: null,
    hover: null,
    lastError: null,
    forbiddenFlash: null,
    lastEngineMove: null,
    wsStatus: 'connecting',
    pendingPlayPoint: null,
    scoringResult: null,
    scoringLoading: false,
    reviewAnalyses: [],
    reviewProgress: null,
    reviewMode: 'quick',
    reviewDataMode: null,
    reviewRequested: false,
    selectedMove: 0,
    variation: null,
    llmStreaming: null,
    llmGameResult: null,
    moveComments: {},
    deepseekKeyMasked: null,
    settingsLoaded: false,
  })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('replayBoard', () => {
  it('从 config + 主谱重放重建盘面（含提子）', () => {
    const board = replayBoard(captureConfig(), [
      { color: 'W', point: null }, // pass
      { color: 'B', point: { x: 0, y: 0 } }, // 提 (0,1)
    ])
    expect(board.get({ x: 0, y: 1 })).toBe(0) // 被提
    expect(board.get({ x: 0, y: 0 })).toBe(1)
    expect(board.get({ x: 1, y: 1 })).toBe(1)
    expect(board.get({ x: 8, y: 8 })).toBe(0)
  })
})

describe('applyServerMessage', () => {
  it('game.state 覆盖镜像并重建盘面', () => {
    const state = makeState()
    useGameStore.getState().applyServerMessage({ type: 'game.state', state })
    expect(useGameStore.getState().gameState).toBe(state)
    const board = useGameStore.getState().board!
    expect(board.get({ x: 6, y: 2 })).toBe(1) // 让子
    expect(board.get({ x: 4, y: 4 })).toBe(2) // 引擎首手
  })

  it('game.state 清除待落子点', () => {
    useGameStore.getState().send({ type: 'move.play', point: { x: 0, y: 0 } })
    expect(useGameStore.getState().pendingPlayPoint).toEqual({ x: 0, y: 0 })
    useGameStore.getState().applyServerMessage({ type: 'game.state', state: makeState() })
    expect(useGameStore.getState().pendingPlayPoint).toBeNull()
  })

  it('engine.move 更新 lastEngineMove 并清引擎思考显示', () => {
    useGameStore
      .getState()
      .applyServerMessage({ type: 'game.state', state: makeState({ engineThinking: true }) })
    useGameStore.getState().applyServerMessage({
      type: 'engine.move',
      move: { color: 'W', point: { x: 4, y: 4 } },
      winrateFromBlack: 0.45,
      scoreLead: 2.5,
      visits: 12,
      pv: [{ color: 'W', point: { x: 4, y: 4 } }],
      latencyMs: 20,
    })
    expect(useGameStore.getState().lastEngineMove?.winrateFromBlack).toBe(0.45)
    expect(useGameStore.getState().lastEngineMove?.latencyMs).toBe(20)
    expect(useGameStore.getState().gameState!.engineThinking).toBe(false)
  })

  it('error → lastError', () => {
    useGameStore.getState().applyServerMessage({
      type: 'error',
      code: 'engine_thinking',
      message: '引擎正在思考，请稍候',
    })
    expect(useGameStore.getState().lastError).toEqual({
      code: 'engine_thinking',
      message: '引擎正在思考，请稍候',
    })
  })

  it('illegal_move 且含坐标 → forbiddenFlash 置位 300ms 后清除', () => {
    vi.useFakeTimers()
    useGameStore.getState().send({ type: 'move.play', point: { x: 3, y: 3 } })
    useGameStore.getState().applyServerMessage({
      type: 'error',
      code: 'illegal_move',
      message: '此处已有棋子',
    })
    expect(useGameStore.getState().forbiddenFlash).toEqual({ x: 3, y: 3 })
    vi.advanceTimersByTime(299)
    expect(useGameStore.getState().forbiddenFlash).toEqual({ x: 3, y: 3 })
    vi.advanceTimersByTime(1)
    expect(useGameStore.getState().forbiddenFlash).toBeNull()
  })

  it('其他错误不触发 forbiddenFlash', () => {
    useGameStore.getState().send({ type: 'move.play', point: { x: 3, y: 3 } })
    useGameStore.getState().applyServerMessage({
      type: 'error',
      code: 'not_your_turn',
      message: '还没轮到你落子',
    })
    expect(useGameStore.getState().forbiddenFlash).toBeNull()
    expect(useGameStore.getState().pendingPlayPoint).toBeNull()
  })
})

describe('scoring 消息', () => {
  /** 模拟 WS 反序列化后的 scoring.result（ownership 为 JSON 对象而非 TypedArray） */
  function scoringResultMsg(over: Record<string, unknown> = {}) {
    const ownership: Record<number, number> = {}
    for (let i = 0; i < 81; i++) ownership[i] = 0
    ownership[0] = 0.5
    ownership[1] = -0.5
    return {
      type: 'scoring.result' as const,
      result: {
        ownership: ownership as unknown as Float32Array,
        dead: [{ x: 4, y: 4 }],
        chinese: { black: 9, white: 9, komi: 7.5, result: '白胜 7.5 子' },
        japanese: { black: 1, white: 1, komi: 7.5, result: '白胜 7.5 目' },
        engineScoreLead: -7.5,
        discrepancy: false,
        ...over,
      },
    }
  }

  it('scoring.result → scoringResult（ownership 归一化为 Float32Array）', () => {
    useGameStore.getState().applyServerMessage({ type: 'game.state', state: makeState() })
    useGameStore.getState().applyServerMessage(scoringResultMsg())
    const result = useGameStore.getState().scoringResult!
    expect(result.ownership).toBeInstanceOf(Float32Array)
    expect(result.ownership.length).toBe(81)
    expect(result.ownership[0]).toBeCloseTo(0.5)
    expect(result.ownership[1]).toBeCloseTo(-0.5)
    expect(result.dead).toEqual([{ x: 4, y: 4 }])
    expect(result.chinese.result).toBe('白胜 7.5 子')
    expect(useGameStore.getState().scoringLoading).toBe(false)
  })

  it('game.state 进 scoring → scoringLoading 随 engineThinking', () => {
    useGameStore.getState().applyServerMessage({
      type: 'game.state',
      state: makeState({ phase: 'scoring', engineThinking: true }),
    })
    expect(useGameStore.getState().scoringLoading).toBe(true)
    expect(useGameStore.getState().scoringResult).toBeNull()
  })

  it('game.state 离开 scoring → 清 scoringResult 与 scoringLoading', () => {
    useGameStore.getState().applyServerMessage({ type: 'game.state', state: makeState() })
    useGameStore.getState().applyServerMessage(scoringResultMsg())
    expect(useGameStore.getState().scoringResult).not.toBeNull()
    useGameStore.getState().applyServerMessage({
      type: 'game.state',
      state: makeState({ phase: 'playing' }), // resume 后离开 scoring
    })
    expect(useGameStore.getState().scoringResult).toBeNull()
    expect(useGameStore.getState().scoringLoading).toBe(false)
  })

  it('toggleDead action → send scoring.toggleDead', () => {
    useGameStore.getState().toggleDead({ x: 2, y: 3 })
    expect(send).toHaveBeenCalledWith({ type: 'scoring.toggleDead', point: { x: 2, y: 3 } })
  })

  it('error scoring_failed → scoringLoading 复位', () => {
    useGameStore.getState().applyServerMessage({
      type: 'game.state',
      state: makeState({ phase: 'scoring', engineThinking: true }),
    })
    expect(useGameStore.getState().scoringLoading).toBe(true)
    useGameStore.getState().applyServerMessage({
      type: 'error',
      code: 'scoring_failed',
      message: '点目计算失败',
    })
    expect(useGameStore.getState().scoringLoading).toBe(false)
    expect(useGameStore.getState().lastError?.code).toBe('scoring_failed')
  })
})

describe('send / hover', () => {
  it('send 转发到 ws client，move.play 记录待落子点', () => {
    useGameStore.getState().send({ type: 'move.pass' })
    expect(send).toHaveBeenCalledWith({ type: 'move.pass' })
    useGameStore.getState().send({ type: 'move.play', point: { x: 5, y: 5 } })
    expect(send).toHaveBeenCalledWith({ type: 'move.play', point: { x: 5, y: 5 } })
    expect(useGameStore.getState().pendingPlayPoint).toEqual({ x: 5, y: 5 })
  })

  it('setHover 管理悬停点', () => {
    useGameStore.getState().setHover({ x: 1, y: 2 })
    expect(useGameStore.getState().hover).toEqual({ x: 1, y: 2 })
    useGameStore.getState().setHover(null)
    expect(useGameStore.getState().hover).toBeNull()
  })
})

describe('review / variation 消息', () => {
  /** review.data 分批消息（moves 为 MoveAnalysis 数组） */
  function reviewDataMsg(moves: Array<Record<string, unknown>>) {
    return { type: 'review.data' as const, moves: moves as never }
  }

  function analysis(over: Record<string, unknown> = {}) {
    return {
      moveNumber: 0,
      move: null,
      winrateFromBlackBefore: 0.5,
      winrateFromBlackAfter: 0.5,
      scoreLead: 0,
      topMoves: [],
      ...over,
    }
  }

  it('review.data 分批合并（按 moveNumber 索引）且 Before 按 After[t-1] 重算', () => {
    useGameStore.getState().applyServerMessage({ type: 'game.state', state: makeState({ phase: 'review' }) })
    // 第二批先到（乱序）：moveNumber 2 的 Before 是占位值
    useGameStore.getState().applyServerMessage(
      reviewDataMsg([analysis({ moveNumber: 2, winrateFromBlackBefore: 0.8, winrateFromBlackAfter: 0.8 })]),
    )
    expect(useGameStore.getState().reviewAnalyses[2]?.winrateFromBlackBefore).toBe(0.8)
    // 第一批后到：合并后 Before[2] 修正为 After[1]
    useGameStore.getState().applyServerMessage(
      reviewDataMsg([
        analysis({ moveNumber: 0, winrateFromBlackBefore: 0.5, winrateFromBlackAfter: 0.5 }),
        analysis({ moveNumber: 1, winrateFromBlackBefore: 0.5, winrateFromBlackAfter: 0.55 }),
      ]),
    )
    const arr = useGameStore.getState().reviewAnalyses
    expect(arr).toHaveLength(3)
    expect(arr[1]?.winrateFromBlackAfter).toBe(0.55)
    expect(arr[2]?.winrateFromBlackBefore).toBe(0.55)
    expect(arr[0]?.winrateFromBlackBefore).toBe(0.5) // t=0：Before = After
  })

  it('review.progress 更新进度', () => {
    useGameStore.getState().applyServerMessage({ type: 'review.progress', done: 30, total: 61 })
    expect(useGameStore.getState().reviewProgress).toEqual({ done: 30, total: 61 })
    useGameStore.getState().applyServerMessage({ type: 'review.progress', done: 61, total: 61 })
    expect(useGameStore.getState().reviewProgress).toEqual({ done: 61, total: 61 })
  })

  it('game.state 离开 review → 清空复盘与变着状态；留在 review 不清', () => {
    useGameStore.getState().applyServerMessage({ type: 'game.state', state: makeState({ phase: 'review' }) })
    useGameStore.getState().applyServerMessage(reviewDataMsg([analysis()]))
    useGameStore.getState().applyServerMessage({ type: 'review.progress', done: 1, total: 1 })
    useGameStore.getState().requestVariation([{ color: 'B', point: { x: 4, y: 4 } }])
    expect(useGameStore.getState().reviewAnalyses).toHaveLength(1)
    expect(useGameStore.getState().variation).not.toBeNull()

    useGameStore.getState().applyServerMessage({ type: 'game.state', state: makeState({ phase: 'playing' }) })
    expect(useGameStore.getState().reviewAnalyses).toEqual([])
    expect(useGameStore.getState().reviewProgress).toBeNull()
    expect(useGameStore.getState().selectedMove).toBe(0)
    expect(useGameStore.getState().variation).toBeNull()
  })

  it('variation.data 填充候选（无请求状态时忽略）', () => {
    const candidates: MoveAnalysis['topMoves'] = [
      { move: { color: 'W', point: { x: 3, y: 5 } }, winrateFromBlack: 0.45, scoreLead: 1, pv: [] },
    ]
    // 无 variation 状态：忽略
    useGameStore.getState().applyServerMessage({ type: 'variation.data', candidates, partial: false })
    expect(useGameStore.getState().variation).toBeNull()

    useGameStore.getState().requestVariation([{ color: 'B', point: { x: 4, y: 4 } }])
    useGameStore.getState().applyServerMessage({ type: 'variation.data', candidates, partial: false })
    const v = useGameStore.getState().variation!
    expect(v.candidates).toEqual(candidates)
    expect(v.path).toEqual([{ color: 'B', point: { x: 4, y: 4 } }])
    expect(v.appliedCandidateIndex).toBeNull()
  })

  it('requestReview/requestVariation 发送正确消息', () => {
    useGameStore.getState().requestReview()
    expect(send).toHaveBeenCalledWith({ type: 'review.request', mode: 'quick' }) // M8 默认快速档
    useGameStore.getState().requestVariation([{ color: 'B', point: { x: 4, y: 4 } }])
    expect(send).toHaveBeenCalledWith({
      type: 'variation.request',
      moves: [{ color: 'B', point: { x: 4, y: 4 } }],
    })
  })

  it('reviewMode 初始 quick；requestReview 携带当前档位（显式参数优先）', () => {
    useGameStore.setState({ reviewMode: 'full' })
    useGameStore.getState().requestReview()
    expect(send).toHaveBeenCalledWith({ type: 'review.request', mode: 'full' })
    useGameStore.setState({ reviewMode: 'quick' })
    useGameStore.getState().requestReview('full') // 显式档位优先
    expect(send).toHaveBeenCalledWith({ type: 'review.request', mode: 'full' })
    useGameStore.getState().requestReview()
    expect(send).toHaveBeenCalledWith({ type: 'review.request', mode: 'quick' })
  })

  it('reviewRequested：requestReview 置位；review.data/progress/review_failed 到达清除', () => {
    useGameStore.getState().requestReview()
    expect(useGameStore.getState().reviewRequested).toBe(true)
    useGameStore.getState().applyServerMessage(reviewDataMsg([analysis()]))
    expect(useGameStore.getState().reviewRequested).toBe(false)

    useGameStore.getState().requestReview()
    useGameStore.getState().applyServerMessage({ type: 'review.progress', done: 1, total: 3 })
    expect(useGameStore.getState().reviewRequested).toBe(false)

    useGameStore.getState().requestReview()
    useGameStore.getState().applyServerMessage({ type: 'error', code: 'review_failed', message: '复盘分析失败' })
    expect(useGameStore.getState().reviewRequested).toBe(false)
  })

  it('M10：复盘请求被拒（wrong_phase/review_in_progress）清 reviewRequested；无关错误不清', () => {
    useGameStore.getState().requestReview()
    useGameStore.getState().applyServerMessage({ type: 'error', code: 'wrong_phase', message: '仅点目完成或复盘中可开始复盘' })
    expect(useGameStore.getState().reviewRequested).toBe(false)

    useGameStore.getState().requestReview()
    useGameStore.getState().applyServerMessage({ type: 'error', code: 'review_in_progress', message: '复盘分析进行中，请稍候' })
    expect(useGameStore.getState().reviewRequested).toBe(false)

    // 无关错误（如对弈引擎错误）不清：复盘请求可能仍在途
    useGameStore.getState().requestReview()
    useGameStore.getState().applyServerMessage({ type: 'error', code: 'engine_error', message: '引擎查询失败' })
    expect(useGameStore.getState().reviewRequested).toBe(true)
  })

  it('M10 I-2：requestNewGame 发送 game.new；收到 setup 态清空复盘/点目/讲解状态', () => {
    useGameStore.getState().requestNewGame()
    expect(send).toHaveBeenCalledWith({ type: 'game.new' })

    // review 态在库数据 → setup 全清
    useGameStore.getState().applyServerMessage({ type: 'game.state', state: makeState({ phase: 'review' }) })
    useGameStore.setState({
      reviewAnalyses: [analysis()],
      reviewProgress: { done: 1, total: 1 },
      reviewDataMode: 'quick',
      reviewRequested: true,
      llmStreaming: { id: null, scope: 'game', text: '' },
      llmGameResult: { text: 'x', parsed: null },
      moveComments: { 1: '好手' },
      variation: { path: [], candidates: [], appliedCandidateIndex: null, seq: 1 },
    })
    useGameStore.getState().applyServerMessage({ type: 'game.state', state: makeState({ phase: 'setup' }) })
    const s = useGameStore.getState()
    expect(s.reviewAnalyses).toEqual([])
    expect(s.reviewProgress).toBeNull()
    expect(s.reviewDataMode).toBeNull()
    expect(s.reviewRequested).toBe(false)
    expect(s.llmStreaming).toBeNull()
    expect(s.llmGameResult).toBeNull()
    expect(s.moveComments).toEqual({})
    expect(s.variation).toBeNull()
    expect(s.scoringResult).toBeNull()

    // scoring 态快照 → setup 清空
    useGameStore.getState().applyServerMessage({
      type: 'scoring.result',
      result: {
        ownership: {} as unknown as Float32Array,
        dead: [],
        chinese: { black: 9, white: 9, komi: 7.5, result: '白胜 7.5 子' },
        japanese: { black: 1, white: 1, komi: 7.5, result: '白胜 7.5 目' },
        engineScoreLead: -7.5,
        discrepancy: false,
      },
    })
    expect(useGameStore.getState().scoringResult).not.toBeNull()
    useGameStore.getState().applyServerMessage({ type: 'game.state', state: makeState({ phase: 'setup' }) })
    expect(useGameStore.getState().scoringResult).toBeNull()
  })

  it('M-2：WS 重连成功（open）清讲解流（防 spinner 常驻）；connecting/closed 不清', () => {
    useGameStore.getState().requestLlmCommentary('game')
    expect(useGameStore.getState().llmStreaming).not.toBeNull()
    useGameStore.getState().handleWsStatus('closed')
    expect(useGameStore.getState().llmStreaming).not.toBeNull()
    useGameStore.getState().handleWsStatus('open')
    expect(useGameStore.getState().llmStreaming).toBeNull()
    expect(useGameStore.getState().wsStatus).toBe('open')
  })

  it('reviewDataMode 记录本次分析档位（requestReview 时置位）', () => {
    useGameStore.setState({ reviewMode: 'full' })
    useGameStore.getState().requestReview()
    expect(useGameStore.getState().reviewDataMode).toBe('full')
    useGameStore.getState().requestReview('quick')
    expect(useGameStore.getState().reviewDataMode).toBe('quick')
  })

  it('review.comments 合并逐手点评（键=手数；M7 审查 C1 补发）', () => {
    useGameStore.getState().applyServerMessage({ type: 'review.comments', moveComments: { 1: '好手', 3: '缓手' } })
    expect(useGameStore.getState().moveComments).toEqual({ 1: '好手', 3: '缓手' })
    // 后续 llm.done（讲解本手）与补发合并
    useGameStore.getState().applyServerMessage({ type: 'llm.token', id: 'x1', delta: '好棋' })
    useGameStore.getState().applyServerMessage({ type: 'llm.done', id: 'x1', fullText: '好棋' })
    expect(useGameStore.getState().moveComments).toEqual({ 1: '好手', 3: '缓手' })
  })

  it('selectMove 更新选中手；离开变着节点收起虚子；终局面保留', () => {
    useGameStore.getState().selectMove(3)
    expect(useGameStore.getState().selectedMove).toBe(3)

    // 变着节点 = path.length（2 手 → 终局面 2）
    useGameStore.getState().requestVariation([
      { color: 'B', point: { x: 4, y: 4 } },
      { color: 'W', point: { x: 3, y: 5 } },
    ])
    useGameStore.getState().applyVariationCandidate(0)
    expect(useGameStore.getState().variation?.appliedCandidateIndex).toBe(0)

    useGameStore.getState().selectMove(1) // 离开终局面
    expect(useGameStore.getState().variation?.appliedCandidateIndex).toBeNull()
    useGameStore.getState().selectMove(2) // 回到终局面
    useGameStore.getState().applyVariationCandidate(1)
    expect(useGameStore.getState().variation?.appliedCandidateIndex).toBe(1)
  })

  it('clearVariation 清空变着（回到实战）', () => {
    useGameStore.getState().requestVariation([{ color: 'B', point: { x: 4, y: 4 } }])
    useGameStore.getState().applyVariationCandidate(0)
    useGameStore.getState().clearVariation()
    expect(useGameStore.getState().variation).toBeNull()
  })

  it('error review_failed → reviewAnalyses 与 reviewProgress 一并清空', () => {
    useGameStore.getState().applyServerMessage(reviewDataMsg([analysis()]))
    useGameStore.getState().applyServerMessage({ type: 'review.progress', done: 1, total: 3 })
    expect(useGameStore.getState().reviewAnalyses).toHaveLength(1)
    useGameStore.getState().applyServerMessage({ type: 'error', code: 'review_failed', message: '复盘分析失败' })
    expect(useGameStore.getState().reviewAnalyses).toEqual([])
    expect(useGameStore.getState().reviewProgress).toBeNull()
    expect(useGameStore.getState().lastError?.code).toBe('review_failed')
  })

  it('requestReview（重新分析）先清旧 reviewAnalyses/progress 与 review_failed 错误再发送', () => {
    useGameStore.getState().applyServerMessage(reviewDataMsg([analysis()]))
    useGameStore.getState().applyServerMessage({ type: 'review.progress', done: 1, total: 1 })
    useGameStore.getState().applyServerMessage({ type: 'error', code: 'review_failed', message: '复盘分析失败' })
    // 失败后部分数据到达（重试前残留）
    useGameStore.getState().applyServerMessage(reviewDataMsg([analysis()]))
    useGameStore.getState().applyServerMessage({ type: 'review.progress', done: 1, total: 1 })
    expect(useGameStore.getState().reviewAnalyses).toHaveLength(1)

    useGameStore.getState().requestReview()
    expect(useGameStore.getState().reviewAnalyses).toEqual([])
    expect(useGameStore.getState().reviewProgress).toBeNull()
    expect(useGameStore.getState().lastError).toBeNull() // 分析中断态随之消失
    expect(send).toHaveBeenCalledWith({ type: 'review.request', mode: 'quick' })
  })

  it('variation.data 仅最新请求的一次响应生效（重复/旧响应不覆盖）', () => {
    const candidatesA: MoveAnalysis['topMoves'] = [
      { move: { color: 'W', point: { x: 3, y: 5 } }, winrateFromBlack: 0.45, scoreLead: 1, pv: [] },
    ]
    const candidatesB: MoveAnalysis['topMoves'] = [
      { move: { color: 'B', point: { x: 2, y: 4 } }, winrateFromBlack: 0.55, scoreLead: -1, pv: [] },
    ]
    useGameStore.getState().requestVariation([{ color: 'B', point: { x: 4, y: 4 } }]) // 请求 1
    useGameStore.getState().requestVariation([{ color: 'W', point: { x: 3, y: 5 } }]) // 请求 2（最新）
    useGameStore.getState().applyServerMessage({ type: 'variation.data', candidates: candidatesA, partial: false })
    const v = useGameStore.getState().variation!
    expect(v.path).toEqual([{ color: 'W', point: { x: 3, y: 5 } }])
    expect(v.candidates).toEqual(candidatesA)

    // 旧请求 1 的晚到响应（重复数据帧）：丢弃，不覆盖
    useGameStore.getState().applyServerMessage({ type: 'variation.data', candidates: candidatesB, partial: false })
    expect(useGameStore.getState().variation!.candidates).toEqual(candidatesA)
  })
})

describe('llm 讲解（M7）', () => {
  it('parseGameCommentary：合法 JSON 解析；坏 JSON/缺 summary 返回 null；坏条目防御过滤', () => {
    const good = parseGameCommentary(
      '{"summary":"总评","turningPoints":[{"moveNumber":3,"reason":"关键"}],"moveComments":[{"moveNumber":1,"comment":"好手"},{"moveNumber":"x","comment":"坏"}],"extra":1}',
      5,
    )
    expect(good).toEqual({
      summary: '总评',
      turningPoints: [{ moveNumber: 3, reason: '关键' }],
      moveComments: [{ moveNumber: 1, comment: '好手' }],
    })
    expect(parseGameCommentary('{broken', 5)).toBeNull()
    expect(parseGameCommentary('{"turningPoints":[]}', 5)).toBeNull() // 缺 summary
    expect(parseGameCommentary('123', 5)).toBeNull()
  })

  it('parseGameCommentary：moveNumber 非整数/<1/>总手数 条目丢弃（M7 审查 Minor 1）', () => {
    const text = JSON.stringify({
      summary: '总评',
      turningPoints: [
        { moveNumber: 2, reason: '有效' },
        { moveNumber: 0, reason: '初始局面' },
        { moveNumber: -1, reason: '负数' },
        { moveNumber: 1.5, reason: '非整数' },
        { moveNumber: 9, reason: '超主谱手数（走查 mock 暴露路径）' },
        { moveNumber: '3', reason: '字符串' },
      ],
      moveComments: [
        { moveNumber: 1, comment: '有效' },
        { moveNumber: 5, comment: '有效边界' },
        { moveNumber: 6, comment: '超总手数 5' },
      ],
    })
    expect(parseGameCommentary(text, 5)).toEqual({
      summary: '总评',
      turningPoints: [{ moveNumber: 2, reason: '有效' }],
      moveComments: [
        { moveNumber: 1, comment: '有效' },
        { moveNumber: 5, comment: '有效边界' },
      ],
    })
  })

  it('requestLlmCommentary：game/move 发送正确消息并置流状态（move 带 selectedMove）', () => {
    useGameStore.getState().selectMove(2)
    useGameStore.getState().requestLlmCommentary('game')
    expect(send).toHaveBeenCalledWith({ type: 'llm.commentary', scope: 'game' })
    expect(useGameStore.getState().llmStreaming).toEqual({ id: null, scope: 'game', text: '', moveNumber: undefined })

    useGameStore.getState().requestLlmCommentary('move')
    expect(send).toHaveBeenCalledWith({ type: 'llm.commentary', scope: 'move', moveNumber: 2 })
    expect(useGameStore.getState().llmStreaming).toEqual({ id: null, scope: 'move', text: '', moveNumber: 2 })
  })

  it('llm.token 追加 delta（首帧认领 id）；不同 id 的旧流帧忽略', () => {
    useGameStore.getState().requestLlmCommentary('game')
    useGameStore.getState().applyServerMessage({ type: 'llm.token', id: 's1', delta: '本局' })
    useGameStore.getState().applyServerMessage({ type: 'llm.token', id: 's1', delta: '复盘' })
    expect(useGameStore.getState().llmStreaming).toEqual({ id: 's1', scope: 'game', text: '本局复盘', moveNumber: undefined })

    useGameStore.getState().applyServerMessage({ type: 'llm.token', id: 'old', delta: '旧流' })
    expect(useGameStore.getState().llmStreaming?.text).toBe('本局复盘')
    useGameStore.getState().applyServerMessage({ type: 'llm.token', id: 's1', delta: '。' })
    expect(useGameStore.getState().llmStreaming?.text).toBe('本局复盘。')
  })

  it('llm.done（game）→ 结构化落库 llmGameResult（parse 按主谱手数过滤），流状态清空', () => {
    // 主谱 2 手：parse 以 gameState.moves.length 为总手数（M7 审查 Minor 1）
    useGameStore.getState().applyServerMessage({
      type: 'game.state',
      state: makeState({
        phase: 'review',
        moves: [
          { color: 'W', point: { x: 4, y: 4 } },
          { color: 'B', point: { x: 3, y: 5 } },
        ],
      }),
    })
    useGameStore.getState().requestLlmCommentary('game')
    useGameStore.getState().applyServerMessage({ type: 'llm.token', id: 's1', delta: '{"sum' })
    const full =
      '{"summary":"总评","turningPoints":[{"moveNumber":2,"reason":"关键"},{"moveNumber":9,"reason":"超手数"}],"moveComments":[{"moveNumber":1,"comment":"好手"}]}'
    useGameStore.getState().applyServerMessage({ type: 'llm.done', id: 's1', fullText: full })
    expect(useGameStore.getState().llmStreaming).toBeNull()
    expect(useGameStore.getState().llmGameResult).toEqual({
      text: full,
      parsed: {
        summary: '总评',
        turningPoints: [{ moveNumber: 2, reason: '关键' }], // 9 > 总手数 2：丢弃
        moveComments: [{ moveNumber: 1, comment: '好手' }],
      },
    })
  })

  it('llm.done（move）→ 全文入 moveComments；id 不匹配的 done 忽略', () => {
    useGameStore.getState().selectMove(1)
    useGameStore.getState().requestLlmCommentary('move')
    useGameStore.getState().applyServerMessage({ type: 'llm.token', id: 'm1', delta: '方向正确' })
    useGameStore.getState().applyServerMessage({ type: 'llm.done', id: 'other', fullText: '不该入库' })
    expect(useGameStore.getState().llmStreaming).not.toBeNull() // 不匹配：不动
    useGameStore.getState().applyServerMessage({ type: 'llm.done', id: 'm1', fullText: '方向正确。' })
    expect(useGameStore.getState().llmStreaming).toBeNull()
    expect(useGameStore.getState().moveComments).toEqual({ 1: '方向正确。' })
  })

  it('llm 相关 error（llm_failed/no_api_key/no_review_data/llm_in_progress/invalid_move）清空流状态', () => {
    for (const code of ['llm_failed', 'no_api_key', 'no_review_data', 'llm_in_progress', 'invalid_move']) {
      useGameStore.getState().requestLlmCommentary('game')
      expect(useGameStore.getState().llmStreaming).not.toBeNull()
      useGameStore.getState().applyServerMessage({ type: 'error', code, message: 'x' })
      expect(useGameStore.getState().llmStreaming).toBeNull()
      expect(useGameStore.getState().lastError?.code).toBe(code)
    }
  })

  it('M7 I1：llm_failed 后重试 → requestLlmCommentary 清 lastError，llm.done 到达后结果可见', () => {
    useGameStore.getState().requestLlmCommentary('game')
    useGameStore.getState().applyServerMessage({
      type: 'error',
      code: 'llm_failed',
      message: '讲解生成失败，请稍后重试',
    })
    expect(useGameStore.getState().lastError?.code).toBe('llm_failed')
    expect(useGameStore.getState().llmStreaming).toBeNull()

    useGameStore.getState().requestLlmCommentary('game') // 重试：新动作取代旧错误
    expect(useGameStore.getState().lastError).toBeNull()
    expect(useGameStore.getState().llmStreaming).not.toBeNull()

    useGameStore.getState().applyServerMessage({ type: 'llm.done', id: 'x', fullText: '{"summary":"总评"}' })
    expect(useGameStore.getState().llmGameResult).not.toBeNull() // 结果可见（不再被旧错误遮挡）
    expect(useGameStore.getState().lastError).toBeNull()
  })

  it('M7 I1：非讲解错误（engine_error）不被 requestLlmCommentary 清除', () => {
    useGameStore.getState().applyServerMessage({ type: 'error', code: 'engine_error', message: '引擎查询失败' })
    useGameStore.getState().requestLlmCommentary('game')
    expect(useGameStore.getState().lastError?.code).toBe('engine_error')
  })

  it('非 llm 的 wrong_phase（如复盘期落子）不打断进行中的流显示', () => {
    useGameStore.getState().requestLlmCommentary('game')
    useGameStore.getState().applyServerMessage({ type: 'error', code: 'wrong_phase', message: '当前阶段不可落子' })
    expect(useGameStore.getState().llmStreaming).not.toBeNull()
  })

  it('game.state 离开 review → 清空 llm 状态（流/结果/逐手点评）', () => {
    useGameStore.getState().applyServerMessage({ type: 'game.state', state: makeState({ phase: 'review' }) })
    useGameStore.getState().requestLlmCommentary('game')
    useGameStore.getState().applyServerMessage({ type: 'llm.done', id: 'x', fullText: '{}' })
    useGameStore.setState({ moveComments: { 1: '点评' } })
    expect(useGameStore.getState().llmGameResult).not.toBeNull()
    useGameStore.getState().applyServerMessage({ type: 'game.state', state: makeState({ phase: 'playing' }) })
    expect(useGameStore.getState().llmStreaming).toBeNull()
    expect(useGameStore.getState().llmGameResult).toBeNull()
    expect(useGameStore.getState().moveComments).toEqual({})
  })

  it('loadSettings / saveSettingsKey：GET 回显掩码、POST 保存并回显、错误返回 ok:false', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return new Response(JSON.stringify({ deepseekApiKeyMasked: 'sk-…7890' }), { status: 200 })
      }
      return new Response(JSON.stringify({ deepseekApiKeyMasked: 'sk-…1234' }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    await useGameStore.getState().loadSettings()
    expect(useGameStore.getState().settingsLoaded).toBe(true)
    expect(useGameStore.getState().deepseekKeyMasked).toBe('sk-…1234')

    const r = await useGameStore.getState().saveSettingsKey('sk-test-7890')
    expect(r).toEqual({ ok: true })
    expect(useGameStore.getState().deepseekKeyMasked).toBe('sk-…7890')
    expect(fetchMock).toHaveBeenCalledWith('/api/settings', expect.objectContaining({ method: 'POST' }))
    expect(JSON.parse(String(fetchMock.mock.calls.find((c) => c[1]?.method === 'POST')![1]!.body))).toEqual({
      deepseekApiKey: 'sk-test-7890',
    })

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: '请求体过大' }), { status: 413 }))
    const fail = await useGameStore.getState().saveSettingsKey('x')
    expect(fail).toEqual({ ok: false, error: '请求体过大' })
    vi.unstubAllGlobals()
  })
})

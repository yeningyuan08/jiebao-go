import { describe, expect, it, vi } from 'vitest'
import { GameSession } from '../../game/game-session.js'
import { dispatchClientMessage } from '../../ws/handler.js'
import type { KatagoProcess } from '../../engine/katago.js'
import type {
  Color,
  GameConfig,
  GameState,
  Move,
  MoveAnalysis,
  Phase,
  ScoringResult,
  ServerMessage,
} from '@jiebao/shared'
import { handleLlmCommentary } from '../commentary.js'
import type { CommentarySession, LlmStreamFn } from '../commentary.js'
import type { ChatMessage } from '../deepseek.js'

const tick = () => new Promise((r) => setTimeout(r, 0))

// ---------- 测试替身：结构化的讲解会话 ----------

const GAME_CONFIG: GameConfig = {
  boardSize: 9,
  komi: 7.5,
  rules: 'chinese',
  playerColor: 'B',
  engineLevel: 'beginner',
  initialStones: [],
  firstPlayer: 'B',
}

/** 2 手对局（W E5 → B D4）的复盘数据 */
const REVIEW_DATA: MoveAnalysis[] = [
  {
    moveNumber: 0,
    move: null as unknown as Move,
    winrateFromBlackBefore: 0.5,
    winrateFromBlackAfter: 0.5,
    scoreLead: 0,
    topMoves: [],
  },
  {
    moveNumber: 1,
    move: { color: 'W', point: { x: 4, y: 4 } }, // E5
    winrateFromBlackBefore: 0.5,
    winrateFromBlackAfter: 0.45,
    scoreLead: -2,
    topMoves: [],
  },
  {
    moveNumber: 2,
    move: { color: 'B', point: { x: 3, y: 5 } }, // D4
    winrateFromBlackBefore: 0.45,
    winrateFromBlackAfter: 0.48,
    scoreLead: -1,
    topMoves: [],
  },
]

const MOVES: Move[] = [
  { color: 'W', point: { x: 4, y: 4 } },
  { color: 'B', point: { x: 3, y: 5 } },
]

const SCORING: ScoringResult = {
  ownership: new Float32Array(0),
  dead: [],
  chinese: { black: 1, white: 1, komi: 7.5, result: '白胜 7.5 子' },
  japanese: { black: 1, white: 1, komi: 7.5, result: '白胜 7.5 目' },
  engineScoreLead: -7.5,
  discrepancy: false,
}

interface FakeState {
  gen: number
  phase: Phase
  moves: Move[]
  lastReview: MoveAnalysis[] | null
  scoring: ScoringResult | null
  busy: boolean
  controllers: AbortController[]
  comments: Map<number, string>
  broadcasts: ServerMessage[]
}

function makeFakeSession(over: Partial<FakeState> = {}): { session: CommentarySession; fake: FakeState } {
  const fake: FakeState = {
    gen: 1,
    phase: 'review',
    moves: MOVES,
    lastReview: REVIEW_DATA,
    scoring: SCORING,
    busy: false,
    controllers: [],
    comments: new Map(),
    broadcasts: [],
    ...over,
  }
  const session: CommentarySession = {
    get state(): GameState {
      return {
        phase: fake.phase,
        config: GAME_CONFIG,
        moves: fake.moves,
        captures: { B: 0, W: 0 },
        turn: 'B',
        lastMove: null,
        engineThinking: false,
        bothPassed: false,
      }
    },
    get lastReviewResult() {
      return fake.lastReview
    },
    get scoringSnapshotResult() {
      return fake.scoring
    },
    get generationValue() {
      return fake.gen
    },
    get llmBusy() {
      return fake.busy
    },
    beginLlmStream() {
      for (const c of fake.controllers) c.abort() // 新流作废旧流
      const controller = new AbortController()
      fake.controllers.push(controller)
      fake.busy = true
      return controller
    },
    endLlmStream(controller) {
      if (fake.controllers[fake.controllers.length - 1] === controller) fake.busy = false
    },
    broadcastLlm(msg, gen) {
      if (gen === fake.gen) fake.broadcasts.push(msg)
    },
    setMoveComment(n, text) {
      if (!Number.isInteger(n) || n < 1 || n > fake.moves.length) return false
      fake.comments.set(n, text)
      return true
    },
  }
  return { session, fake }
}

/** 手动驱动的流（测试逐帧推送） */
function controllableStream() {
  const queue: Array<string | Error | 'END'> = []
  const waiters: Array<() => void> = []
  const iterable: AsyncIterable<string> = {
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<string>> {
          for (;;) {
            if (queue.length > 0) {
              const item = queue.shift()!
              if (item === 'END') return { done: true, value: undefined }
              if (item instanceof Error) throw item
              return { done: false, value: item }
            }
            await new Promise<void>((r) => waiters.push(r))
          }
        },
      }
    },
  }
  return {
    iterable,
    push: (d: string) => {
      queue.push(d)
      waiters.shift()?.()
    },
    end: () => {
      queue.push('END')
      waiters.shift()?.()
    },
    fail: (e: Error) => {
      queue.push(e)
      waiters.shift()?.()
    },
  }
}

interface StreamCall {
  req: { apiKey: string; responseFormat: string; signal: AbortSignal }
  messages: ChatMessage[]
}

function capturedStream(ctrl: ReturnType<typeof controllableStream>) {
  const calls: StreamCall[] = []
  const stream: LlmStreamFn = async (req, messages) => {
    calls.push({ req, messages })
    return ctrl.iterable
  }
  return { stream, calls }
}

function llmErrors(b: ServerMessage[]): Array<Extract<ServerMessage, { type: 'error' }>> {
  return b.filter((m): m is Extract<ServerMessage, { type: 'error' }> => m.type === 'error')
}

// ---------- 守卫 ----------

describe('llm.commentary 守卫', () => {
  it('非 review 阶段（playing/scoring/setup）→ wrong_phase「讲解仅在复盘阶段可用」', async () => {
    for (const phase of ['playing', 'scoring', 'setup'] as Phase[]) {
      const { session, fake } = makeFakeSession({ phase })
      await handleLlmCommentary(session, { type: 'llm.commentary', scope: 'game' }, 'sk-test')
      const err = llmErrors(fake.broadcasts).at(-1)!
      expect(err.code).toBe('wrong_phase')
      expect(err.message).toBe('讲解仅在复盘阶段可用')
    }
  })

  it('无 API key → no_api_key（前端引导设置）', async () => {
    const { session, fake } = makeFakeSession()
    await handleLlmCommentary(session, { type: 'llm.commentary', scope: 'game' }, null)
    expect(llmErrors(fake.broadcasts).at(-1)).toMatchObject({ code: 'no_api_key' })
  })

  it('未复盘（lastReview 空）→ no_review_data「请先完成复盘分析」', async () => {
    const { session, fake } = makeFakeSession({ lastReview: null })
    await handleLlmCommentary(session, { type: 'llm.commentary', scope: 'game' }, 'sk-test')
    const err = llmErrors(fake.broadcasts).at(-1)!
    expect(err.code).toBe('no_review_data')
    expect(err.message).toBe('请先完成复盘分析')

    const empty = makeFakeSession({ lastReview: [] })
    await handleLlmCommentary(empty.session, { type: 'llm.commentary', scope: 'move', moveNumber: 1 }, 'sk-test')
    expect(llmErrors(empty.fake.broadcasts).at(-1)!.code).toBe('no_review_data')
  })

  it('讲解进行中重复请求 → llm_in_progress（不打断旧流）', async () => {
    const { session, fake } = makeFakeSession({ busy: true })
    await handleLlmCommentary(session, { type: 'llm.commentary', scope: 'game' }, 'sk-test')
    expect(llmErrors(fake.broadcasts).at(-1)!.code).toBe('llm_in_progress')
    expect(fake.controllers).toHaveLength(0) // 未 beginLlmStream：旧流未被打断
  })

  it('scope=move 的 moveNumber 必须在主谱范围（0/越界/非整数/缺失 → invalid_move）', async () => {
    const { session, fake } = makeFakeSession()
    for (const moveNumber of [0, 3, 1.5, undefined]) {
      await handleLlmCommentary(
        session,
        { type: 'llm.commentary', scope: 'move', moveNumber } as never,
        'sk-test',
      )
      expect(llmErrors(fake.broadcasts).at(-1)).toMatchObject({ code: 'invalid_move' })
    }
  })
})

// ---------- scope=game 流式 ----------

describe('scope=game 全盘讲解', () => {
  it('喂入人设+全盘数据，responseFormat=json_object，逐 delta 广播 llm.token 并以 llm.done 收尾', async () => {
    const { session, fake } = makeFakeSession()
    const ctrl = controllableStream()
    const { stream, calls } = capturedStream(ctrl)
    const p = handleLlmCommentary(session, { type: 'llm.commentary', scope: 'game' }, 'sk-test', stream)
    await tick()
    expect(fake.busy).toBe(true)

    expect(calls).toHaveLength(1)
    expect(calls[0]!.req.responseFormat).toBe('json_object')
    expect(calls[0]!.req.apiKey).toBe('sk-test')
    expect(calls[0]!.messages[0]!.role).toBe('system')
    expect(calls[0]!.messages[0]!.content).toContain('只依据喂入的棋谱与引擎数据讲解')
    const user = calls[0]!.messages[1]!
    expect(user.role).toBe('user')
    expect(user.content).toContain('第 1 手（白 E5）')
    expect(user.content).toContain('"summary"')
    expect(user.content).toContain('点目结果：白胜 7.5 子')

    ctrl.push('本局')
    ctrl.push('双方中盘激战。')
    ctrl.end()
    await p

    expect(fake.busy).toBe(false)
    const tokens = fake.broadcasts.filter((m) => m.type === 'llm.token')
    expect(tokens).toHaveLength(2)
    const id = (tokens[0] as Extract<ServerMessage, { type: 'llm.token' }>).id
    expect((tokens[1] as Extract<ServerMessage, { type: 'llm.token' }>).id).toBe(id)
    expect(tokens.map((m) => (m as Extract<ServerMessage, { type: 'llm.token' }>).delta)).toEqual(['本局', '双方中盘激战。'])
    expect(fake.broadcasts.at(-1)).toEqual({ type: 'llm.done', id, fullText: '本局双方中盘激战。' })
  })

  it('代际变化后广播静默丢弃（不匹配不发 token/done）', async () => {
    const { session, fake } = makeFakeSession()
    const ctrl = controllableStream()
    const { stream } = capturedStream(ctrl)
    const p = handleLlmCommentary(session, { type: 'llm.commentary', scope: 'game' }, 'sk-test', stream)
    await tick()
    ctrl.push('旧流')
    await tick() // 让 handler 消费并广播第一帧
    expect(
      fake.broadcasts.filter((m) => m.type === 'llm.token').map((m) => (m as Extract<ServerMessage, { type: 'llm.token' }>).delta),
    ).toEqual(['旧流'])
    fake.gen = 2 // 新对局：代际递增
    ctrl.push('旧流二')
    ctrl.end()
    await p
    const tokens = fake.broadcasts.filter((m) => m.type === 'llm.token')
    expect(tokens.map((m) => (m as Extract<ServerMessage, { type: 'llm.token' }>).delta)).toEqual(['旧流'])
    expect(fake.broadcasts.some((m) => m.type === 'llm.done')).toBe(false)
  })

  it('流失败（重试后仍失败）→ error llm_failed 优雅降级，忙碌态清除', async () => {
    const { session, fake } = makeFakeSession()
    const ctrl = controllableStream()
    const { stream } = capturedStream(ctrl)
    const p = handleLlmCommentary(session, { type: 'llm.commentary', scope: 'game' }, 'sk-test', stream)
    await tick()
    ctrl.fail(new Error('DeepSeek API 错误: HTTP 500'))
    await p
    expect(llmErrors(fake.broadcasts).at(-1)).toMatchObject({
      code: 'llm_failed',
      message: '讲解生成失败，请稍后重试',
    })
    expect(fake.broadcasts.some((m) => m.type === 'llm.done')).toBe(false)
    expect(fake.busy).toBe(false)
  })

  it('abort（新对局取消）→ 静默终止，无 error 广播', async () => {
    const { session, fake } = makeFakeSession()
    const ctrl = controllableStream()
    const { stream } = capturedStream(ctrl)
    const p = handleLlmCommentary(session, { type: 'llm.commentary', scope: 'game' }, 'sk-test', stream)
    await tick()
    ctrl.push('部分')
    fake.controllers[fake.controllers.length - 1]!.abort()
    ctrl.fail(new DOMException('The operation was aborted.', 'AbortError'))
    await p
    expect(fake.broadcasts.some((m) => m.type === 'error')).toBe(false)
    expect(fake.broadcasts.some((m) => m.type === 'llm.done')).toBe(false)
    expect(fake.busy).toBe(false)
  })
})

// ---------- scope=move 本手 ----------

describe('scope=move 讲解本手', () => {
  it('喂入本手数据，responseFormat=text，完成后全文写入对应节点 comment', async () => {
    const { session, fake } = makeFakeSession()
    const ctrl = controllableStream()
    const { stream, calls } = capturedStream(ctrl)
    const p = handleLlmCommentary(
      session,
      { type: 'llm.commentary', scope: 'move', moveNumber: 1 },
      'sk-test',
      stream,
    )
    await tick()
    expect(calls[0]!.req.responseFormat).toBe('text')
    expect(calls[0]!.messages[1]!.content).toContain('本手数据（第 1 手，白 E5）')
    expect(calls[0]!.messages[1]!.content).toContain('3-6 句')

    ctrl.push('这一手')
    ctrl.push('方向正确。')
    ctrl.end()
    await p
    expect(fake.comments.get(1)).toBe('这一手方向正确。')
    expect(fake.broadcasts.at(-1)).toMatchObject({ type: 'llm.done', fullText: '这一手方向正确。' })
  })

  it('代际变化后完成：llm.done 静默丢弃且旧流点评不落库（M7 审查 Minor 3）', async () => {
    const { session, fake } = makeFakeSession()
    const ctrl = controllableStream()
    const { stream } = capturedStream(ctrl)
    const p = handleLlmCommentary(
      session,
      { type: 'llm.commentary', scope: 'move', moveNumber: 1 },
      'sk-test',
      stream,
    )
    await tick()
    ctrl.push('旧流点评')
    fake.gen = 2 // 新对局：代际递增（作废在途讲解）
    ctrl.end()
    await p
    expect(fake.broadcasts.some((m) => m.type === 'llm.done')).toBe(false) // done 被代际丢弃
    expect(fake.comments.has(1)).toBe(false) // 裸写修复：旧流点评不写入新局 comment
  })
})

// ---------- GameSession 集成（真实会话 + 假引擎） ----------

interface PendingQuery {
  resolve: (resp: Record<string, unknown> | Record<string, unknown>[]) => void
  reject: (err: Error) => void
}

function localEngine() {
  const pending: PendingQuery[] = []
  const engine = {
    query: vi.fn(
      () =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          pending.push({
            resolve: (resp: Record<string, unknown> | Record<string, unknown>[]) =>
              resolve(resp as Record<string, unknown>),
            reject,
          })
        }),
    ),
    queryFrames: vi.fn(
      () =>
        new Promise<Record<string, unknown>[]>((resolve, reject) => {
          pending.push({
            resolve: (resp: Record<string, unknown> | Record<string, unknown>[]) =>
              resolve(resp as Record<string, unknown>[]),
            reject,
          })
        }),
    ),
  }
  return { engine: engine as unknown as KatagoProcess, pending }
}

const BASE: GameConfig = {
  boardSize: 9,
  komi: 7.5,
  rules: 'chinese',
  playerColor: 'B',
  engineLevel: 'beginner',
  initialStones: [],
  firstPlayer: 'B',
}

function reviewFrames(turns: number[]): Record<string, unknown>[] {
  return turns.map((t) => ({
    turnNumber: t,
    isDuringSearch: false,
    moveInfos: [{ move: 'E5', winrate: 0.55, scoreLead: 2, order: 0, pv: [] }],
    rootInfo: { currentPlayer: 'B', winrate: 0.6, scoreLead: 3 },
  }))
}

/** 真实 GameSession 走到 review 且复盘完成（2 手对局 → 3 局面） */
async function enterReview(): Promise<{ session: GameSession; pending: PendingQuery[]; broadcasts: ServerMessage[] }> {
  const { engine, pending } = localEngine()
  const session = new GameSession(engine)
  const broadcasts: ServerMessage[] = []
  session.on('broadcast', (m) => broadcasts.push(m))
  session.handle({ type: 'game.create', config: BASE })
  session.handle({ type: 'move.play', point: { x: 4, y: 4 } })
  pending[pending.length - 1]!.resolve({ moveInfos: [{ move: 'D4', winrate: 0.55, scoreLead: 2, visits: 12, pv: [] }] })
  await tick()
  session.handle({ type: 'game.finish' })
  pending[pending.length - 1]!.resolve({ rootInfo: { scoreLead: -7.5, ownership: new Array(81).fill(0) } })
  await tick()
  session.handle({ type: 'review.request' })
  const qs = pending.slice(-3) // full 4 批下 3 局面 → 3 批（每批一局面）
  qs[0]!.resolve(reviewFrames([0]))
  qs[1]!.resolve(reviewFrames([1]))
  qs[2]!.resolve(reviewFrames([2]))
  await tick()
  return { session, pending, broadcasts }
}

describe('GameSession LLM 生命周期（M7 集成）', () => {
  it('复盘完成后 lastReviewResult/scoringSnapshotResult 可读', async () => {
    const { session } = await enterReview()
    expect(session.state.phase).toBe('review')
    expect(session.lastReviewResult).toHaveLength(3)
    expect(session.scoringSnapshotResult?.chinese.result).toBe('白胜 7.5 子')
  })

  it('begin/end 生命周期：busy 切换、新流 abort 旧流、旧流 finally 不误清新流', async () => {
    const { session } = await enterReview()
    expect(session.llmBusy).toBe(false)
    const c1 = session.beginLlmStream()
    expect(session.llmBusy).toBe(true)
    const c2 = session.beginLlmStream() // 新请求：abort 旧流
    expect(c1.signal.aborted).toBe(true)
    session.endLlmStream(c1) // 旧流迟到 finally：不清新流
    expect(session.llmBusy).toBe(true)
    session.endLlmStream(c2)
    expect(session.llmBusy).toBe(false)
  })

  it('game.create 中断在途 LLM 流并作废旧代际广播', async () => {
    const { session, broadcasts } = await enterReview()
    const gen = session.generationValue
    const controller = session.beginLlmStream()
    session.handle({ type: 'game.create', config: BASE })
    expect(controller.signal.aborted).toBe(true)
    expect(session.llmBusy).toBe(false)
    broadcasts.length = 0 // 清掉 create 的 game.state 广播
    session.broadcastLlm({ type: 'llm.token', id: 'x', delta: '旧' }, gen)
    expect(broadcasts).toHaveLength(0) // 旧代际静默丢弃
  })

  it('setMoveComment 写入主谱节点 comment；越界返回 false', async () => {
    const { session } = await enterReview()
    expect(session.setMoveComment(1, '好手')).toBe(true)
    expect(session.nodeCommentAt(1)).toBe('好手')
    expect(session.setMoveComment(99, '越界')).toBe(false)
    expect(session.setMoveComment(0, '初始局面')).toBe(false)
  })
})

// ---------- ws 分发接线 ----------

describe('ws 分发（llm.commentary）', () => {
  it('llm.commentary 经讲解管道处理（不进 session.handle）；无 key → no_api_key 广播', async () => {
    const { session, broadcasts } = await enterReview()
    const spy = vi.spyOn(session, 'handle')
    broadcasts.length = 0
    dispatchClientMessage(session, { type: 'llm.commentary', scope: 'game' }, () => {})
    expect(spy).not.toHaveBeenCalled()
    expect(
      broadcasts.filter((m): m is Extract<ServerMessage, { type: 'error' }> => m.type === 'error').at(-1),
    ).toMatchObject({ code: 'no_api_key' })
    spy.mockRestore()
  })

  it('讲解管道同步抛错（session.state 异常）→ 挂 catch 记录，不产生未处理拒绝（M7 审查 Minor 2）', async () => {
    const broken = {
      get state() {
        throw new Error('boom')
      },
    } as unknown as GameSession
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    dispatchClientMessage(broken, { type: 'llm.commentary', scope: 'game' }, () => {}, { apiKey: 'sk-test' })
    await tick()
    expect(errorSpy).toHaveBeenCalled()
    errorSpy.mockRestore()
  })
})

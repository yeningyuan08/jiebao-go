import { describe, expect, it, vi } from 'vitest'
import { GameSession } from '../game/game-session.js'
import { KatagoQueryError } from '../engine/katago.js'
import type { KatagoProcess } from '../engine/katago.js'
import { dispatchClientMessage } from '../ws/handler.js'
import type { ClientMessage, Color, GameConfig, GameState, Move, Point, ServerMessage } from '@jiebao/shared'

// ---------- 测试替身：可控引擎（查询挂起，测试手动 resolve/reject） ----------

interface PendingQuery {
  payload: Record<string, unknown>
  resolve: (resp: Record<string, unknown> | Record<string, unknown>[]) => void
  reject: (err: Error) => void
}

function fakeEngine() {
  const pending: PendingQuery[] = []
  const engine = {
    query: vi.fn(
      (payload: Record<string, unknown>) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          pending.push({
            payload,
            resolve: (resp: Record<string, unknown> | Record<string, unknown>[]) =>
              resolve(resp as Record<string, unknown>),
            reject,
          })
        }),
    ),
    // 复盘多帧查询：同一挂起机制，resolve 帧数组
    queryFrames: vi.fn(
      (payload: Record<string, unknown>) =>
        new Promise<Record<string, unknown>[]>((resolve, reject) => {
          pending.push({
            payload,
            resolve: (resp: Record<string, unknown> | Record<string, unknown>[]) =>
              resolve(resp as Record<string, unknown>[]),
            reject,
          })
        }),
    ),
  }
  // raw：保留 vi.fn mock 类型（调用计数断言用）
  return { engine: engine as unknown as KatagoProcess, pending, raw: engine }
}

/** KataGo moveInfos 响应片段 */
function engineResp(move: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    moveInfos: [{ move, winrate: 0.55, scoreLead: 2.5, visits: 12, pv: [move], ...over }],
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0))

// ---------- 工具 ----------

const BASE: GameConfig = {
  boardSize: 9,
  komi: 7.5,
  rules: 'chinese',
  playerColor: 'B',
  engineLevel: 'beginner',
  initialStones: [],
  firstPlayer: 'B',
}

/** 标准让二子位（9 路）：(6,2)(2,6) */
const HANDICAP_2: Array<{ color: Color; point: Point }> = [
  { color: 'B', point: { x: 6, y: 2 } },
  { color: 'B', point: { x: 2, y: 6 } },
]

/** 自由摆子单颗白子（执白摆子局用）：天元 */
const WHITE_STONE: Array<{ color: Color; point: Point }> = [{ color: 'W', point: { x: 4, y: 4 } }]

/** 劫形摆位：黑回提 (1,2) 吃白 (1,1) 会恢复前一手局面 */
const KO_SETUP: Array<{ color: Color; point: Point }> = [
  { color: 'B', point: { x: 0, y: 1 } },
  { color: 'B', point: { x: 2, y: 1 } },
  { color: 'B', point: { x: 1, y: 0 } },
  { color: 'W', point: { x: 1, y: 1 } },
  { color: 'W', point: { x: 0, y: 2 } },
  { color: 'W', point: { x: 2, y: 2 } },
  { color: 'W', point: { x: 1, y: 3 } },
]

interface Harness {
  session: GameSession
  pending: PendingQuery[]
  broadcasts: ServerMessage[]
}

function createSession(over: Partial<GameConfig> = {}, random?: () => number): Harness {
  const { engine, pending } = fakeEngine()
  const session = new GameSession(engine, () => {}, random)
  const broadcasts: ServerMessage[] = []
  session.on('broadcast', (m) => broadcasts.push(m))
  session.handle({ type: 'game.create', config: { ...BASE, ...over } })
  return { session, pending, broadcasts }
}

function lastState(b: ServerMessage[]): GameState {
  const states = b.filter((m): m is Extract<ServerMessage, { type: 'game.state' }> => m.type === 'game.state')
  const last = states[states.length - 1]
  if (!last) throw new Error('无 game.state 广播')
  return last.state
}

function lastError(b: ServerMessage[]): { code: string; message: string } {
  const errors = b.filter((m): m is Extract<ServerMessage, { type: 'error' }> => m.type === 'error')
  const last = errors[errors.length - 1]
  if (!last) throw new Error('无 error 广播')
  return { code: last.code, message: last.message }
}

function engineMoves(b: ServerMessage[]): Extract<ServerMessage, { type: 'engine.move' }>[] {
  return b.filter((m): m is Extract<ServerMessage, { type: 'engine.move' }> => m.type === 'engine.move')
}

function movesOf(b: ServerMessage[]): Move[] {
  return lastState(b).moves
}

/** 让引擎回应当前挂起查询 */
async function enginePlays(h: Harness, move: string): Promise<void> {
  const q = h.pending[h.pending.length - 1]
  if (!q) throw new Error('无挂起引擎查询')
  q.resolve(engineResp(move))
  await tick()
}

/** 固定序列随机源（人格抽取/手滑掷骰/选子抽样依次消耗；耗尽后返回 0.5） */
function seq(vals: number[]): () => number {
  let i = 0
  return () => vals[i++] ?? 0.5
}

/** 多候选 moveInfos 响应（选子抽样测试用） */
function candidatesResp(
  cands: Array<{ move: string; prior?: number; winrate?: number; scoreLead?: number }>,
): Record<string, unknown> {
  return {
    moveInfos: cands.map((c) => ({ ...c, visits: 1, pv: [c.move] })),
  }
}

// ============ game.create 校验 ============

describe('game.create 校验', () => {
  it('非法 boardSize 拒绝', () => {
    const h = createSession({ boardSize: 11 as 9 })
    expect(lastError(h.broadcasts).code).toBe('invalid_config')
    expect(h.session.state.phase).toBe('setup')
  })

  it('非法 playerColor / rules / engineLevel 拒绝', () => {
    expect(lastError(createSession({ playerColor: 'X' as Color }).broadcasts).code).toBe('invalid_config')
    expect(lastError(createSession({ rules: 'aga' as GameConfig['rules'] }).broadcasts).code).toBe(
      'invalid_config',
    )
    expect(lastError(createSession({ engineLevel: 'custom' }).broadcasts).code).toBe('invalid_config')
  })

  it('initialStones 越界 / 重复 / 零气群拒绝', () => {
    const out = [{ color: 'B' as Color, point: { x: 9, y: 0 } }]
    expect(lastError(createSession({ initialStones: out }).broadcasts).code).toBe('invalid_config')

    const dup = [
      { color: 'B' as Color, point: { x: 0, y: 0 } },
      { color: 'B' as Color, point: { x: 0, y: 0 } },
    ]
    expect(lastError(createSession({ initialStones: dup }).broadcasts).code).toBe('invalid_config')

    // 黑 (1,0) 被白围死（零气群）
    const dead = [
      { color: 'W' as Color, point: { x: 0, y: 0 } },
      { color: 'W' as Color, point: { x: 1, y: 1 } },
      { color: 'W' as Color, point: { x: 2, y: 0 } },
      { color: 'B' as Color, point: { x: 1, y: 0 } },
    ]
    expect(lastError(createSession({ initialStones: dead }).broadcasts).code).toBe('invalid_config')
  })

  it('合法 create（人类先手）→ playing 且不触发引擎', () => {
    const h = createSession()
    const s = lastState(h.broadcasts)
    expect(s.phase).toBe('playing')
    expect(s.turn).toBe('B')
    expect(s.moves).toEqual([])
    expect(s.engineThinking).toBe(false)
    expect(h.pending).toHaveLength(0)
  })

  it('让子局 firstPlayer 强制 W、引擎先手并发出查询', () => {
    const h = createSession({ initialStones: HANDICAP_2, firstPlayer: 'B' })
    const s = lastState(h.broadcasts)
    expect(s.phase).toBe('playing')
    expect(s.config.firstPlayer).toBe('W')
    expect(s.turn).toBe('W')
    expect(s.engineThinking).toBe(true)
    expect(h.pending).toHaveLength(1)
  })

  it('执白无摆子 → 先手派生黑、引擎先手并发出查询（即使客户端传 W）', () => {
    const h = createSession({ playerColor: 'W', firstPlayer: 'W' })
    const s = lastState(h.broadcasts)
    expect(s.phase).toBe('playing')
    expect(s.config.firstPlayer).toBe('B')
    expect(s.turn).toBe('B')
    expect(s.engineThinking).toBe(true)
    expect(h.pending).toHaveLength(1)
  })

  it('自由摆子+执白 → 先手派生黑、引擎先手并发出查询', () => {
    const h = createSession({ playerColor: 'W', initialStones: WHITE_STONE, firstPlayer: 'W' })
    const s = lastState(h.broadcasts)
    expect(s.config.firstPlayer).toBe('B')
    expect(s.turn).toBe('B')
    expect(s.engineThinking).toBe(true)
    expect(h.pending).toHaveLength(1)
  })
})

// ============ 入门档乱战人格与选子抽样 ============

describe('入门档乱战人格与选子抽样', () => {
  it('开局随机抽取人格并随 game.state 广播', () => {
    expect(lastState(createSession({}, () => 0).broadcasts).engineStyle).toBe('稳健派')
    expect(lastState(createSession({}, () => 0.5).broadcasts).engineStyle).toBe('均衡派')
    expect(lastState(createSession({}, () => 0.999).broadcasts).engineStyle).toBe('狂野派')
  })

  it('非入门档无棋风（engineStyle null）', () => {
    const h = createSession({ engineLevel: 'pro' }, () => 0)
    expect(lastState(h.broadcasts).engineStyle).toBeNull()
  })

  it('game.new 复位棋风为 null', () => {
    const h = createSession({}, () => 0)
    expect(lastState(h.broadcasts).engineStyle).toBe('稳健派')
    h.session.handle({ type: 'game.new' })
    expect(lastState(h.broadcasts).engineStyle).toBeNull()
  })

  it('非入门档选最强手（moveInfos[0]）且不消耗随机数', async () => {
    let calls = 0
    const rng = () => {
      calls++
      return 0
    }
    const h = createSession({ playerColor: 'W', engineLevel: 'pro' }, rng)
    h.pending[0]!.resolve(
      candidatesResp([
        { move: 'E5', prior: 0.8, winrate: 0.6, scoreLead: 3 },
        { move: 'A1', prior: 0.001, winrate: 0.1, scoreLead: -5 },
      ]),
    )
    await tick()
    const m = engineMoves(h.broadcasts)[0]!
    expect(m.move.point).toEqual({ x: 4, y: 4 })
    expect(m.winrateFromBlack).toBe(0.6)
    expect(m.scoreLead).toBe(3)
    expect(calls).toBe(0) // pro 档不掷人格、选子不掷骰
  })

  it('单候选直接采用且不掷骰（create 仅掷一次人格）', async () => {
    let calls = 0
    const rng = () => {
      calls++
      return 0
    }
    const h = createSession({ playerColor: 'W' }, rng) // beginner：create 掷人格 1 次
    h.pending[0]!.resolve(engineResp('E5'))
    await tick()
    expect(engineMoves(h.broadcasts)[0]!.move.point).toEqual({ x: 4, y: 4 })
    expect(calls).toBe(1)
  })

  it('正常手按人格温度抽样：T=0.25 下高 prior 压倒性胜出', async () => {
    const cands = [
      { move: 'E5', prior: 0.9, winrate: 0.6, scoreLead: 3 },
      { move: 'A1', prior: 0.1, winrate: 0.2, scoreLead: -2 },
    ]
    // 掷骰序列：[0 → 稳健派][0.5 → 非手滑][0.9 → 采样落高权重候选 E5]
    const h = createSession({ playerColor: 'W' }, seq([0, 0.5, 0.9]))
    h.pending[0]!.resolve(candidatesResp(cands))
    await tick()
    const m = engineMoves(h.broadcasts)[0]!
    expect(m.move.point).toEqual({ x: 4, y: 4 })
    expect(m.winrateFromBlack).toBe(0.6)
    expect(m.scoreLead).toBe(3)
  })

  it('手滑时高温近似均匀：同一采样值落到低 prior 候选', async () => {
    const cands = [
      { move: 'E5', prior: 0.9, winrate: 0.6, scoreLead: 3 },
      { move: 'A1', prior: 0.1, winrate: 0.2, scoreLead: -2 },
    ]
    // [0 → 稳健派][0.01 < 2% → 手滑 T=4][0.9 → 采样落第二候选 A1]
    const h = createSession({ playerColor: 'W' }, seq([0, 0.01, 0.9]))
    h.pending[0]!.resolve(candidatesResp(cands))
    await tick()
    const m = engineMoves(h.broadcasts)[0]!
    expect(m.move.point).toEqual({ x: 0, y: 8 }) // A1（9 路左下角）
    expect(m.winrateFromBlack).toBe(0.2)
    expect(m.scoreLead).toBe(-2)
  })

  it('prior 缺失时退化均匀抽样', async () => {
    const cands = [{ move: 'E5', winrate: 0.6 }, { move: 'A1', winrate: 0.2 }]
    // 均匀权重下 r=0.99 → 第二候选 A1
    const h = createSession({ playerColor: 'W' }, seq([0, 0.5, 0.99]))
    h.pending[0]!.resolve(candidatesResp(cands))
    await tick()
    const m = engineMoves(h.broadcasts)[0]!
    expect(m.move.point).toEqual({ x: 0, y: 8 })
  })
})

// ============ move.play 守卫与非法手 ============

describe('move.play 守卫与非法手', () => {
  it('phase 非 playing → wrong_phase', () => {
    const h = createSession({ boardSize: 11 as 9 }) // create 失败，phase 停留 setup
    h.session.handle({ type: 'move.play', point: { x: 0, y: 0 } })
    expect(lastError(h.broadcasts).code).toBe('wrong_phase')
  })

  it('引擎思考中 → engine_thinking', () => {
    const h = createSession({ initialStones: HANDICAP_2 }) // 引擎先手思考中
    h.session.handle({ type: 'move.play', point: { x: 0, y: 0 } })
    expect(lastError(h.broadcasts).code).toBe('engine_thinking')
  })

  it('未轮到人类 → not_your_turn', async () => {
    const h = createSession({ initialStones: HANDICAP_2 })
    await enginePlays(h, 'G7') // 引擎非法落子（占让子位）→ engine_error 停循环，turn 仍为引擎
    expect(lastError(h.broadcasts).code).toBe('engine_error')
    h.broadcasts.length = 0
    h.session.handle({ type: 'move.play', point: { x: 0, y: 0 } })
    expect(lastError(h.broadcasts).code).toBe('not_your_turn')
  })

  it('坐标越界 → illegal_move', () => {
    const h = createSession()
    h.session.handle({ type: 'move.play', point: { x: 9, y: 0 } })
    expect(lastError(h.broadcasts).code).toBe('illegal_move')
    h.session.handle({ type: 'move.play', point: { x: -1, y: 0 } })
    expect(lastError(h.broadcasts).code).toBe('illegal_move')
  })

  it('occupied → illegal_move 此处已有棋子', async () => {
    const h = createSession()
    h.session.handle({ type: 'move.play', point: { x: 0, y: 0 } })
    await enginePlays(h, 'D5') // 引擎应一手，轮到人类
    h.broadcasts.length = 0
    h.session.handle({ type: 'move.play', point: { x: 0, y: 0 } })
    expect(lastError(h.broadcasts)).toMatchObject({ code: 'illegal_move', message: '此处已有棋子' })
  })

  it('自杀 → illegal_move 禁入点（自杀）', async () => {
    const h = createSession({
      // 白 (1,0)(0,1) 围角：黑落 (0,0) 无气且不提子
      initialStones: [
        { color: 'W', point: { x: 1, y: 0 } },
        { color: 'W', point: { x: 0, y: 1 } },
      ],
    })
    await enginePlays(h, 'D5') // 引擎白先手，轮到人类
    h.broadcasts.length = 0
    h.session.handle({ type: 'move.play', point: { x: 0, y: 0 } })
    expect(lastError(h.broadcasts)).toMatchObject({ code: 'illegal_move', message: '禁入点（自杀）' })
  })

  it('劫：隔一手找劫材后立即回提 → illegal_move 打劫需隔一手找劫材', async () => {
    const h = createSession({ initialStones: KO_SETUP })
    // 引擎（白）先手
    await enginePlays(h, 'E5') // W(4,4)
    // 人类黑提劫：(1,2) 吃 W(1,1)
    h.broadcasts.length = 0
    h.session.handle({ type: 'move.play', point: { x: 1, y: 2 } })
    expect(lastState(h.broadcasts).turn).toBe('W')
    // 引擎找劫材
    await enginePlays(h, 'D2') // W(3,7)
    // 人类应一手
    h.session.handle({ type: 'move.play', point: { x: 5, y: 7 } })
    // 引擎回提劫：(1,1) 吃 B(1,2)
    await enginePlays(h, 'B8')
    expect(engineMoves(h.broadcasts).length).toBeGreaterThan(0)
    // 人类立即回提：(1,2) 吃 W(1,1) → 恢复引擎回提前局面 → 劫
    h.broadcasts.length = 0
    h.session.handle({ type: 'move.play', point: { x: 1, y: 2 } })
    expect(lastError(h.broadcasts)).toMatchObject({ code: 'illegal_move', message: '打劫需隔一手找劫材' })
  })

  it('引擎立即回提劫 → 防御校验 engine_error', async () => {
    const h = createSession({ initialStones: KO_SETUP })
    await enginePlays(h, 'E5')
    h.session.handle({ type: 'move.play', point: { x: 1, y: 2 } }) // 人类提劫
    h.broadcasts.length = 0
    await enginePlays(h, 'B8') // 引擎立即回提 → 恢复人类提劫前局面 → ko 拒绝
    expect(lastError(h.broadcasts).code).toBe('engine_error')
    expect(lastState(h.broadcasts).engineThinking).toBe(false)
    expect(movesOf(h.broadcasts)).toEqual([
      { color: 'W', point: { x: 4, y: 4 } },
      { color: 'B', point: { x: 1, y: 2 } },
    ])
  })
})

// ============ 人类落子流程 ============

describe('人类落子流程', () => {
  it('合法落子 → 广播（turn 切引擎、lastMove、engineThinking）且查询含最新一手', () => {
    const h = createSession()
    h.broadcasts.length = 0
    h.session.handle({ type: 'move.play', point: { x: 4, y: 4 } })
    const s = lastState(h.broadcasts)
    expect(s.moves).toEqual([{ color: 'B', point: { x: 4, y: 4 } }])
    expect(s.turn).toBe('W')
    expect(s.lastMove).toEqual({ color: 'B', point: { x: 4, y: 4 } })
    expect(s.engineThinking).toBe(true)
    expect(h.pending).toHaveLength(1)
    // 契约：moves 含最新一手（坐标经 pointToSgf）
    const moves = h.pending[0]!.payload.moves as Array<[Color, string]>
    expect(moves[moves.length - 1]).toEqual(['B', 'E5'])
  })

  it('让子局查询传 initialStones + initialPlayer W + komi 0.5 + whiteHandicapBonus N', () => {
    const h = createSession({ initialStones: HANDICAP_2 })
    const payload = h.pending[0]!.payload
    expect(payload.initialStones).toEqual([
      ['B', 'G7'],
      ['B', 'C3'],
    ])
    expect(payload.initialPlayer).toBe('W')
    expect(payload.komi).toBe(0.5)
    expect(payload.whiteHandicapBonus).toBe('N')
    expect(payload.maxVisits).toBe(2) // beginner 乱战档（KataGo 1.17.2 实测最低可用值）
  })

  it('提子更新 captures', async () => {
    const h = createSession({
      // 白 (0,1) 仅一气 (0,0)：黑落 (0,0) 提之
      initialStones: [
        { color: 'W', point: { x: 0, y: 1 } },
        { color: 'B', point: { x: 1, y: 1 } },
        { color: 'B', point: { x: 0, y: 2 } },
      ],
    })
    await enginePlays(h, 'pass') // 引擎白虚手，轮到人类
    h.broadcasts.length = 0
    h.session.handle({ type: 'move.play', point: { x: 0, y: 0 } })
    expect(lastState(h.broadcasts).captures).toEqual({ B: 0, W: 1 })
  })
})

// ============ 引擎落子循环 ============

describe('引擎落子循环', () => {
  it('响应 → engine.move（黑视角胜率/latencyMs/pv）+ game.state 交还人类', async () => {
    const h = createSession({ initialStones: HANDICAP_2 })
    h.broadcasts.length = 0
    await enginePlays(h, 'E5')
    const em = engineMoves(h.broadcasts)
    expect(em).toHaveLength(1)
    // 引擎执白：白视角 winrate 0.55 → 黑视角 0.45；scoreLead 黑视角归一化（M-3）→ -2.5
    expect(em[0]!.move).toEqual({ color: 'W', point: { x: 4, y: 4 } })
    expect(em[0]!.winrateFromBlack).toBeCloseTo(0.45)
    expect(em[0]!.scoreLead).toBe(-2.5)
    expect(em[0]!.visits).toBe(12)
    expect(em[0]!.pv[0]).toEqual({ color: 'W', point: { x: 4, y: 4 } })
    expect(em[0]!.latencyMs).toBeGreaterThanOrEqual(0)
    const s = lastState(h.broadcasts)
    expect(s.turn).toBe('B')
    expect(s.engineThinking).toBe(false)
    expect(movesOf(h.broadcasts)).toEqual([{ color: 'W', point: { x: 4, y: 4 } }])
  })

  it('引擎 pass → 落谱且 turn 交还人类', async () => {
    const h = createSession({ initialStones: HANDICAP_2 })
    h.broadcasts.length = 0
    await enginePlays(h, 'pass')
    expect(movesOf(h.broadcasts)).toEqual([{ color: 'W', point: null }])
    expect(lastState(h.broadcasts).turn).toBe('B')
  })

  it('M-3：engine.move.scoreLead 黑视角归一化（白行棋取反，黑行棋不变）', async () => {
    // 引擎执白（让二子局）：白视角 2.5 → 黑视角 -2.5
    const h1 = createSession({ initialStones: HANDICAP_2 })
    h1.broadcasts.length = 0
    await enginePlays(h1, 'E5')
    expect(engineMoves(h1.broadcasts)[0]!.scoreLead).toBe(-2.5)

    // 引擎执黑（人类执白先手）：黑视角不变
    const h2 = createSession({ playerColor: 'W', firstPlayer: 'B' })
    h2.broadcasts.length = 0
    h2.session.handle({ type: 'move.pass' })
    h2.pending[h2.pending.length - 1]!.resolve(engineResp('E5'))
    await tick()
    expect(engineMoves(h2.broadcasts)[0]!.scoreLead).toBe(2.5)
  })

  it('引擎查询错误 → engine_error 且停止思考', async () => {
    const h = createSession({ initialStones: HANDICAP_2 })
    h.broadcasts.length = 0
    h.pending[0]!.reject(new KatagoQueryError('KataGo 查询错误: Illegal move', 'moves'))
    await tick()
    expect(lastError(h.broadcasts).code).toBe('engine_error')
    expect(lastState(h.broadcasts).engineThinking).toBe(false)
  })

  it('引擎非法落子（occupied）→ engine_error 并停止循环', async () => {
    const h = createSession({ initialStones: HANDICAP_2 })
    h.broadcasts.length = 0
    await enginePlays(h, 'G7') // 占让子位 (6,2)
    expect(lastError(h.broadcasts).code).toBe('engine_error')
    expect(lastState(h.broadcasts).engineThinking).toBe(false)
    expect(movesOf(h.broadcasts)).toEqual([])
    expect(h.pending).toHaveLength(1) // 仅一条历史查询，无新查询
  })
})

// ============ 代际丢弃 ============

describe('代际丢弃', () => {
  it('思考中悔棋后旧响应静默丢弃', async () => {
    const h = createSession({ initialStones: HANDICAP_2 })
    await enginePlays(h, 'E5') // 引擎首手
    h.broadcasts.length = 0
    h.session.handle({ type: 'move.play', point: { x: 0, y: 0 } }) // 人类落子 → 引擎思考
    h.session.handle({ type: 'move.undo' }) // 悔棋 → 作废挂起查询
    const stale = h.pending[h.pending.length - 1]!
    stale.resolve(engineResp('D4'))
    await tick()
    expect(engineMoves(h.broadcasts)).toHaveLength(0)
    expect(movesOf(h.broadcasts)).toEqual([{ color: 'W', point: { x: 4, y: 4 } }])
    expect(lastState(h.broadcasts).turn).toBe('B')
  })

  it('思考中重开新局后旧响应静默丢弃', async () => {
    const h = createSession({ initialStones: HANDICAP_2 })
    await enginePlays(h, 'E5')
    h.session.handle({ type: 'move.play', point: { x: 0, y: 0 } }) // 引擎思考中
    const stale = h.pending[h.pending.length - 1]!
    h.session.handle({
      type: 'game.create',
      config: { ...BASE, initialStones: HANDICAP_2, firstPlayer: 'W' },
    })
    stale.resolve(engineResp('D4'))
    await tick()
    // 旧响应不入谱：新局首手应由新查询产生
    expect(movesOf(h.broadcasts)).toEqual([])
    expect(lastState(h.broadcasts).turn).toBe('W')
    expect(lastState(h.broadcasts).engineThinking).toBe(true)
  })
})

// ============ pass 与 bothPassed ============

describe('pass 与 bothPassed', () => {
  it('双方各 pass → bothPassed=true 且 phase 仍 playing（不自动终局）', async () => {
    const h = createSession()
    h.broadcasts.length = 0
    h.session.handle({ type: 'move.pass' }) // 人类虚手
    expect(lastState(h.broadcasts).bothPassed).toBe(false)
    await enginePlays(h, 'pass') // 引擎虚手
    const s = lastState(h.broadcasts)
    expect(s.bothPassed).toBe(true)
    expect(s.phase).toBe('playing')
    expect(s.moves).toEqual([
      { color: 'B', point: null },
      { color: 'W', point: null },
    ])
  })

  it('bothPassed 后正常落子 → 重置 false', async () => {
    const h = createSession()
    h.session.handle({ type: 'move.pass' })
    await enginePlays(h, 'pass')
    expect(lastState(h.broadcasts).bothPassed).toBe(true)
    h.broadcasts.length = 0
    h.session.handle({ type: 'move.play', point: { x: 4, y: 4 } })
    expect(lastState(h.broadcasts).bothPassed).toBe(false)
  })
})

// ============ undo ============

describe('undo', () => {
  it('无手可退 → nothing_to_undo', () => {
    const h = createSession()
    h.session.handle({ type: 'move.undo' })
    expect(lastError(h.broadcasts).code).toBe('nothing_to_undo')
  })

  it('回退两手 + 提子与 captures 恢复', async () => {
    const h = createSession({
      initialStones: [
        { color: 'W', point: { x: 0, y: 1 } },
        { color: 'B', point: { x: 1, y: 1 } },
        { color: 'B', point: { x: 0, y: 2 } },
      ],
    })
    await enginePlays(h, 'pass') // 白虚手
    h.session.handle({ type: 'move.play', point: { x: 0, y: 0 } }) // 黑提 (0,1)
    expect(lastState(h.broadcasts).captures).toEqual({ B: 0, W: 1 })
    await enginePlays(h, 'pass') // 白虚手
    h.broadcasts.length = 0
    h.session.handle({ type: 'move.undo' })
    const s = lastState(h.broadcasts)
    expect(s.moves).toEqual([{ color: 'W', point: null }])
    expect(s.captures).toEqual({ B: 0, W: 0 })
    expect(s.turn).toBe('B')
    expect(s.lastMove).toEqual({ color: 'W', point: null })
    expect(s.engineThinking).toBe(false)
  })

  it('引擎思考中悔棋 → 回退一手、turn 还人类、engineThinking false', async () => {
    const h = createSession({ initialStones: HANDICAP_2 })
    await enginePlays(h, 'E5')
    h.broadcasts.length = 0
    h.session.handle({ type: 'move.play', point: { x: 0, y: 0 } })
    h.session.handle({ type: 'move.undo' })
    const s = lastState(h.broadcasts)
    expect(s.moves).toEqual([{ color: 'W', point: { x: 4, y: 4 } }])
    expect(s.turn).toBe('B')
    expect(s.engineThinking).toBe(false)
  })

  it('退到初始局面后轮到先手方并重新触发引擎（引擎先手局）', async () => {
    const h = createSession({ initialStones: HANDICAP_2 })
    await enginePlays(h, 'E5')
    h.broadcasts.length = 0
    h.session.handle({ type: 'move.undo' })
    const s = lastState(h.broadcasts)
    expect(s.moves).toEqual([])
    expect(s.turn).toBe('W')
    expect(s.engineThinking).toBe(true)
    expect(h.pending).toHaveLength(2) // 新查询已发出
  })
})

// ============ 点目（scoring）============

/** KataGo scoring 查询响应（ownership 全 0 的假引擎响应） */
function scoringEngineResp(scoreLead = -7.5): Record<string, unknown> {
  return { rootInfo: { scoreLead, ownership: new Array(81).fill(0) } }
}

function scoringResults(b: ServerMessage[]): Extract<ServerMessage, { type: 'scoring.result' }>[] {
  return b.filter((m): m is Extract<ServerMessage, { type: 'scoring.result' }> => m.type === 'scoring.result')
}

/** 快速进入 scoring 且已出结果：人类 (4,4)、引擎 (3,5) → finish → resolve 点目查询 */
async function enterScoringWithResult(scoreLead = -7.5): Promise<Harness> {
  const h = createSession()
  h.session.handle({ type: 'move.play', point: { x: 4, y: 4 } })
  await enginePlays(h, 'D4')
  h.broadcasts.length = 0
  h.session.handle({ type: 'game.finish' })
  h.pending[h.pending.length - 1]!.resolve(scoringEngineResp(scoreLead))
  await tick()
  return h
}

describe('点目（scoring）', () => {
  it('toggleDead 本地重算不重调引擎（M5 审查 Minor 2：调用计数不变）', async () => {
    const { engine, pending, raw } = fakeEngine()
    const session = new GameSession(engine)
    const broadcasts: ServerMessage[] = []
    session.on('broadcast', (m) => broadcasts.push(m))
    session.handle({ type: 'game.create', config: BASE })
    session.handle({ type: 'move.play', point: { x: 4, y: 4 } })
    pending[pending.length - 1]!.resolve(engineResp('D4'))
    await tick()
    session.handle({ type: 'game.finish' })
    pending[pending.length - 1]!.resolve(scoringEngineResp(-7.5))
    await tick()
    const queryCallsAfterScoring = raw.query.mock.calls.length
    const framesCallsAfterScoring = raw.queryFrames.mock.calls.length
    expect(queryCallsAfterScoring).toBe(2) // 落子 1 + 点目 1

    session.handle({ type: 'scoring.toggleDead', point: { x: 4, y: 4 } }) // 标记死子
    await tick()
    expect(scoringResults(broadcasts).some((m) => m.result.dead.length > 0)).toBe(true)
    expect(raw.query.mock.calls.length).toBe(queryCallsAfterScoring) // 无新引擎调用
    expect(raw.queryFrames.mock.calls.length).toBe(framesCallsAfterScoring)
  })

  it('finish → 点目查询契约正确 + scoring.result 广播 + engineThinking 复位', async () => {
    const h = createSession()
    h.session.handle({ type: 'move.play', point: { x: 4, y: 4 } })
    await enginePlays(h, 'D4')
    h.broadcasts.length = 0
    h.session.handle({ type: 'game.finish' })
    const s = lastState(h.broadcasts)
    expect(s.phase).toBe('scoring')
    expect(s.engineThinking).toBe(true) // 点目计算中
    // 契约：moves 含最新一手、analyzeTurns 指向当前局面、includeOwnership
    const q = h.pending[h.pending.length - 1]!
    expect(q.payload.analyzeTurns).toEqual([2])
    expect(q.payload.moves).toEqual([
      ['B', 'E5'],
      ['W', 'D4'],
    ])
    expect(q.payload.includeOwnership).toBe(true)
    expect(q.payload.analysisPVLen).toBe(1)

    q.resolve(scoringEngineResp(-7.5))
    await tick()
    const results = scoringResults(h.broadcasts)
    expect(results).toHaveLength(1)
    expect(results[0]!.result.ownership.length).toBe(81)
    expect(results[0]!.result.dead).toEqual([])
    expect(results[0]!.result.engineScoreLead).toBe(-7.5)
    expect(results[0]!.result.chinese.result).toBe('白胜 7.5 子') // 黑1 白1
    expect(results[0]!.result.discrepancy).toBe(false)
    expect(lastState(h.broadcasts).engineThinking).toBe(false)
  })

  it('点目计算失败 → error scoring_failed + engineThinking 复位 + 无结果', async () => {
    const h = createSession()
    h.session.handle({ type: 'move.play', point: { x: 4, y: 4 } })
    await enginePlays(h, 'D4')
    h.broadcasts.length = 0
    h.session.handle({ type: 'game.finish' })
    h.pending[h.pending.length - 1]!.reject(new Error('引擎崩了'))
    await tick()
    expect(lastError(h.broadcasts)).toMatchObject({ code: 'scoring_failed' })
    expect(lastError(h.broadcasts).message).toContain('引擎崩了')
    expect(lastState(h.broadcasts).engineThinking).toBe(false)
    expect(scoringResults(h.broadcasts)).toHaveLength(0)
  })

  it('toggleDead → 广播新 scoring.result（增/删重算）', async () => {
    const h = await enterScoringWithResult()
    h.broadcasts.length = 0
    h.session.handle({ type: 'scoring.toggleDead', point: { x: 4, y: 4 } })
    const marked = scoringResults(h.broadcasts)[0]!
    expect(marked.result.dead).toEqual([{ x: 4, y: 4 }])
    expect(marked.result.chinese.result).toBe('白胜 9.5 子') // 黑死子腾空归白
    expect(marked.result.engineScoreLead).toBe(-7.5) // 不调引擎：自评不变

    h.broadcasts.length = 0
    h.session.handle({ type: 'scoring.toggleDead', point: { x: 4, y: 4 } })
    const restored = scoringResults(h.broadcasts)[0]!
    expect(restored.result.dead).toEqual([])
    expect(restored.result.chinese.result).toBe('白胜 7.5 子')
  })

  it('toggleDead 空点/越界 → 无广播；非 scoring → wrong_phase；计算中 → engine_thinking', async () => {
    const h = createSession()
    h.session.handle({ type: 'move.play', point: { x: 4, y: 4 } })
    await enginePlays(h, 'D4')
    h.broadcasts.length = 0
    h.session.handle({ type: 'game.finish' }) // 点目查询在途
    h.session.handle({ type: 'scoring.toggleDead', point: { x: 4, y: 4 } })
    expect(lastError(h.broadcasts).code).toBe('engine_thinking') // 计算中拒绝
    h.pending[h.pending.length - 1]!.resolve(scoringEngineResp())
    await tick()
    h.broadcasts.length = 0
    h.session.handle({ type: 'scoring.toggleDead', point: { x: 0, y: 0 } }) // 空点
    h.session.handle({ type: 'scoring.toggleDead', point: { x: 9, y: 9 } }) // 越界
    expect(h.broadcasts).toHaveLength(0) // 均忽略（无广播）
    h.session.handle({ type: 'game.resume' })
    h.broadcasts.length = 0
    h.session.handle({ type: 'scoring.toggleDead', point: { x: 4, y: 4 } })
    expect(lastError(h.broadcasts).code).toBe('wrong_phase')
  })

  it('resume 后再 finish → 快照重建（死子不残留）', async () => {
    const h = await enterScoringWithResult()
    h.broadcasts.length = 0
    h.session.handle({ type: 'scoring.toggleDead', point: { x: 4, y: 4 } })
    expect(scoringResults(h.broadcasts)[0]!.result.dead).toHaveLength(1)

    h.broadcasts.length = 0
    h.session.handle({ type: 'game.resume' }) // 回 playing：作废旧快照
    h.session.handle({ type: 'game.finish' }) // 再点目：快照重建
    h.pending[h.pending.length - 1]!.resolve(scoringEngineResp())
    await tick()
    const rebuilt = scoringResults(h.broadcasts)[0]!
    expect(rebuilt.result.dead).toEqual([]) // 旧死子标记不残留
  })

  it('计算中点 continue（resume）→ 在途响应静默丢弃', async () => {
    const h = createSession()
    h.session.handle({ type: 'move.play', point: { x: 4, y: 4 } })
    await enginePlays(h, 'D4')
    h.broadcasts.length = 0
    h.session.handle({ type: 'game.finish' })
    const stale = h.pending[h.pending.length - 1]!
    h.session.handle({ type: 'game.resume' })
    const s = lastState(h.broadcasts)
    expect(s.phase).toBe('playing')
    expect(s.engineThinking).toBe(false)
    stale.resolve(scoringEngineResp())
    await tick()
    expect(scoringResults(h.broadcasts)).toHaveLength(0) // 旧响应作废
  })
})

// ============ M4 审查 Minor 转交修正 ============

describe('M4 Minor 转交修正', () => {
  it('转交 1：validateConfig 拒绝非法 firstPlayer', () => {
    const h = createSession({ firstPlayer: 'X' as Color })
    expect(lastError(h.broadcasts).code).toBe('invalid_config')
  })

  it('转交 2：引擎报错后（末手为人类、engineThinking=false）悔棋仅退一手', async () => {
    const h = createSession({ initialStones: HANDICAP_2 })
    await enginePlays(h, 'E5') // 白 (4,4)
    h.session.handle({ type: 'move.play', point: { x: 0, y: 0 } }) // 人类黑
    h.pending[h.pending.length - 1]!.reject(new KatagoQueryError('KataGo 查询错误: boom', 'moves'))
    await tick()
    expect(lastError(h.broadcasts).code).toBe('engine_error')
    expect(lastState(h.broadcasts).engineThinking).toBe(false)
    h.broadcasts.length = 0
    h.session.handle({ type: 'move.undo' })
    const s = lastState(h.broadcasts)
    expect(s.moves).toEqual([{ color: 'W', point: { x: 4, y: 4 } }]) // 只退人类那手
    expect(s.turn).toBe('B')
  })
})

// ============ finish / resume ============

describe('finish / resume', () => {
  it('finish：playing → scoring 广播', () => {
    const h = createSession()
    h.broadcasts.length = 0
    h.session.handle({ type: 'game.finish' })
    expect(lastState(h.broadcasts).phase).toBe('scoring')
  })

  it('finish 非 playing → wrong_phase', () => {
    const h = createSession({ boardSize: 11 as 9 }) // create 失败，phase 停留 setup
    h.session.handle({ type: 'game.finish' })
    expect(lastError(h.broadcasts).code).toBe('wrong_phase')
  })

  it('resume：scoring → playing 且 bothPassed 重置', async () => {
    const h = createSession()
    h.session.handle({ type: 'move.pass' })
    await enginePlays(h, 'pass')
    h.session.handle({ type: 'game.finish' })
    h.broadcasts.length = 0
    h.session.handle({ type: 'game.resume' })
    const s = lastState(h.broadcasts)
    expect(s.phase).toBe('playing')
    expect(s.bothPassed).toBe(false)
  })

  it('resume 非 scoring → wrong_phase', () => {
    const h = createSession()
    h.session.handle({ type: 'game.resume' })
    expect(lastError(h.broadcasts).code).toBe('wrong_phase')
  })
})

// ============ 复盘（review）============

/** KataGo 复盘查询响应：每局面一帧（帧级 turnNumber + rootInfo 行棋方视角 + moveInfos 候选） */
function reviewResp(turns: number[], over: Record<string, unknown> = {}): Record<string, unknown>[] {
  return turns.map((t) => ({
    turnNumber: t,
    isDuringSearch: false,
    moveInfos: [{ move: 'E5', winrate: 0.55, scoreLead: 2, order: 0, pv: [], ...over }],
    rootInfo: { currentPlayer: 'B', winrate: 0.6, scoreLead: 3 },
  }))
}

function reviewDatas(b: ServerMessage[]): Extract<ServerMessage, { type: 'review.data' }>[] {
  return b.filter((m): m is Extract<ServerMessage, { type: 'review.data' }> => m.type === 'review.data')
}

function reviewProgresses(b: ServerMessage[]): Extract<ServerMessage, { type: 'review.progress' }>[] {
  return b.filter((m): m is Extract<ServerMessage, { type: 'review.progress' }> => m.type === 'review.progress')
}

/** 进入 review 且分析已收尾（2 手对局 → 3 局面；full 4 批下每批一局面） */
async function enterReview(): Promise<Harness> {
  const h = await enterScoringWithResult()
  h.broadcasts.length = 0
  h.session.handle({ type: 'review.request' })
  const qs = h.pending.slice(-3)
  qs[0]!.resolve(reviewResp([0]))
  qs[1]!.resolve(reviewResp([1]))
  qs[2]!.resolve(reviewResp([2]))
  await tick()
  return h
}

describe('复盘（review）', () => {
  it('scoring 中 review.request → 广播 phase=review 后分批分析（full 4 批，3 局面 → 3 批），progress 收尾 done===total', async () => {
    const h = await enterScoringWithResult()
    h.broadcasts.length = 0
    h.session.handle({ type: 'review.request' })
    expect(lastState(h.broadcasts).phase).toBe('review')
    expect(lastState(h.broadcasts).engineThinking).toBe(false)

    const qs = h.pending.slice(-3)
    expect(qs.map((q) => q.payload.analyzeTurns)).toEqual([[0], [1], [2]])
    expect(qs[0]!.payload.maxVisits).toBe(250)
    expect(qs[0]!.payload.includeOwnership).toBe(true)
    qs[0]!.resolve(reviewResp([0]))
    qs[1]!.resolve(reviewResp([1]))
    qs[2]!.resolve(reviewResp([2]))
    await tick()

    const datas = reviewDatas(h.broadcasts)
    expect(datas).toHaveLength(3)
    expect(datas.map((d) => d.moves.map((m) => m.moveNumber))).toEqual([[0], [1], [2]])
    expect(datas[0]!.moves[0]).toMatchObject({ move: null, winrateFromBlackAfter: 0.6 })
    const progresses = reviewProgresses(h.broadcasts)
    expect(progresses[progresses.length - 1]).toMatchObject({ done: 3, total: 3 })
  })

  it('review.request 非 scoring/review → wrong_phase', () => {
    const h = createSession()
    h.session.handle({ type: 'review.request' })
    expect(lastError(h.broadcasts).code).toBe('wrong_phase')
  })

  it('分析进行中重复 request → review_in_progress；完成后可重新全量分析', async () => {
    const h = await enterScoringWithResult()
    h.broadcasts.length = 0
    h.session.handle({ type: 'review.request' })
    h.session.handle({ type: 'review.request' })
    expect(lastError(h.broadcasts).code).toBe('review_in_progress')

    const qs = h.pending.slice(-3)
    qs[0]!.resolve(reviewResp([0]))
    qs[1]!.resolve(reviewResp([1]))
    qs[2]!.resolve(reviewResp([2]))
    await tick()
    h.broadcasts.length = 0
    const before = h.pending.length
    h.session.handle({ type: 'review.request' }) // 完成后重开
    expect(h.pending).toHaveLength(before + 3) // 3 批新查询已发出
    expect(h.session.state.phase).toBe('review') // 已在 review：不重复广播 game.state
  })

  it('review 中 move.play / move.pass → wrong_phase（复盘期间不可落子）', async () => {
    const h = await enterReview()
    h.broadcasts.length = 0
    h.session.handle({ type: 'move.play', point: { x: 0, y: 0 } })
    expect(lastError(h.broadcasts).code).toBe('wrong_phase')
    h.session.handle({ type: 'move.pass' })
    expect(lastError(h.broadcasts).code).toBe('wrong_phase')
  })

  it('分析失败 → error review_failed', async () => {
    const h = await enterScoringWithResult()
    h.broadcasts.length = 0
    h.session.handle({ type: 'review.request' })
    h.pending[h.pending.length - 3]!.reject(new Error('引擎崩了'))
    await tick()
    expect(lastError(h.broadcasts)).toMatchObject({ code: 'review_failed' })
    expect(lastError(h.broadcasts).message).toContain('引擎崩了')
    expect(reviewDatas(h.broadcasts)).toHaveLength(0)
  })

  it('review.request mode=quick → 查询 maxVisits 100；缺省 mode 按 full 250（兼容）', async () => {
    const h = await enterScoringWithResult()
    h.broadcasts.length = 0
    h.session.handle({ type: 'review.request', mode: 'quick' })
    let qs = h.pending.slice(-3)
    expect(qs[0]!.payload.maxVisits).toBe(100)
    qs[0]!.resolve(reviewResp([0]))
    qs[1]!.resolve(reviewResp([1]))
    qs[2]!.resolve(reviewResp([2]))
    await tick()
    expect(reviewDatas(h.broadcasts)).toHaveLength(3)
    h.broadcasts.length = 0
    h.session.handle({ type: 'review.request' }) // 缺省 mode：full
    qs = h.pending.slice(-3)
    expect(qs[0]!.payload.maxVisits).toBe(250)
  })

  it('分析中新 create → 代际作废：在途响应静默丢弃（无 review 广播）', async () => {
    const h = await enterScoringWithResult()
    h.broadcasts.length = 0
    h.session.handle({ type: 'review.request' })
    const qs = h.pending.slice(-3)
    h.session.handle({ type: 'game.create', config: { ...BASE, initialStones: HANDICAP_2, firstPlayer: 'W' } })
    qs[0]!.resolve(reviewResp([0]))
    qs[1]!.resolve(reviewResp([1]))
    qs[2]!.resolve(reviewResp([2]))
    await tick()
    expect(reviewDatas(h.broadcasts)).toHaveLength(0)
    expect(reviewProgresses(h.broadcasts)).toHaveLength(0)
    expect(lastState(h.broadcasts).phase).toBe('playing')
  })
})

// ============ 重连补发（connectionReplay）============

describe('重连补发（connectionReplay）', () => {
  it('review 完成后新连接补发 game.state + 全量 review.data + progress done===total', async () => {
    const h = await enterReview()
    const replay = h.session.connectionReplay()
    expect(replay.map((m) => m.type)).toEqual(['game.state', 'review.data', 'review.progress'])
    const data = replay[1] as Extract<ServerMessage, { type: 'review.data' }>
    expect(data.moves.map((m) => m.moveNumber)).toEqual([0, 1, 2])
    const prog = replay[2] as Extract<ServerMessage, { type: 'review.progress' }>
    expect(prog).toEqual({ type: 'review.progress', done: 3, total: 3 })
  })

  it('scoring 出结果后新连接补发 scoring.result（M5 审查 Minor 1）', async () => {
    const h = await enterScoringWithResult()
    const replay = h.session.connectionReplay()
    expect(replay.map((m) => m.type)).toEqual(['game.state', 'scoring.result'])
    const sr = replay[1] as Extract<ServerMessage, { type: 'scoring.result' }>
    expect(sr.result.chinese.result).toBe('白胜 7.5 子')
  })

  it('讲解本手落库后新连接补发 review.comments（M7 审查 C1）', async () => {
    const h = await enterReview()
    expect(h.session.setMoveComment(1, '好手')).toBe(true)
    expect(h.session.setMoveComment(2, '缓手')).toBe(true)
    const replay = h.session.connectionReplay()
    const comments = replay.find((m) => m.type === 'review.comments')
    expect(comments).toEqual({ type: 'review.comments', moveComments: { 1: '好手', 2: '缓手' } })
  })

  it('无点评时不补发 review.comments', async () => {
    const h = await enterReview()
    const replay = h.session.connectionReplay()
    expect(replay.some((m) => m.type === 'review.comments')).toBe(false)
  })

  it('分析进行中重连 → 只补发已收批（不混旧全量）', async () => {
    const h = await enterReview() // 旧全量复盘已存在
    h.broadcasts.length = 0
    h.session.handle({ type: 'review.request' }) // 重新分析
    h.pending[h.pending.length - 3]!.resolve(reviewResp([0]))
    await tick() // 第一批完成，仍在途

    const replay = h.session.connectionReplay()
    expect(replay.map((m) => m.type)).toEqual(['game.state', 'review.data', 'review.progress'])
    const data = replay[1] as Extract<ServerMessage, { type: 'review.data' }>
    expect(data.moves.map((m) => m.moveNumber)).toEqual([0]) // 只补已收批，不补旧全量
    const prog = replay[2] as Extract<ServerMessage, { type: 'review.progress' }>
    expect(prog).toEqual({ type: 'review.progress', done: 1, total: 3 })

    // 完成后恢复全量补发
    h.pending[h.pending.length - 2]!.resolve(reviewResp([1]))
    h.pending[h.pending.length - 1]!.resolve(reviewResp([2]))
    await tick()
    const replay2 = h.session.connectionReplay()
    const data2 = replay2[1] as Extract<ServerMessage, { type: 'review.data' }>
    expect(data2.moves.map((m) => m.moveNumber)).toEqual([0, 1, 2])
  })

  it('setup 态重连推 game.state（复位推送）；review 分析在途仅 game.state', async () => {
    const { engine } = fakeEngine()
    const fresh = new GameSession(engine as unknown as KatagoProcess)
    const replay = fresh.connectionReplay()
    expect(replay.map((m) => m.type)).toEqual(['game.state'])
    expect((replay[0] as Extract<ServerMessage, { type: 'game.state' }>).state.phase).toBe('setup')

    const h = await enterScoringWithResult()
    h.broadcasts.length = 0
    h.session.handle({ type: 'review.request' }) // 分析在途（未 resolve）
    expect(h.session.connectionReplay().map((m) => m.type)).toEqual(['game.state'])
  })

  it('新 create 清空旧复盘结果（重连不补发旧 review.data）', async () => {
    const h = await enterReview()
    h.session.handle({ type: 'game.create', config: BASE })
    const replay = h.session.connectionReplay()
    expect(replay.map((m) => m.type)).toEqual(['game.state']) // playing 无复盘补发
  })
})

// ============ 新对局（game.new，I-2）============

describe('新对局（game.new，I-2）', () => {
  it('review 中 game.new → phase=setup 广播 + 复盘/讲解状态全清 + 重连只推 setup 态', async () => {
    const h = await enterReview()
    h.session.beginLlmStream() // 在途讲解流
    h.broadcasts.length = 0
    h.session.handle({ type: 'game.new' })
    expect(lastState(h.broadcasts).phase).toBe('setup')
    expect(lastState(h.broadcasts).moves).toEqual([])
    expect(h.session.llmBusy).toBe(false) // LLM 流被中止
    expect(h.session.lastReviewResult).toBeNull()
    const replay = h.session.connectionReplay()
    expect(replay.map((m) => m.type)).toEqual(['game.state'])
    expect((replay[0] as Extract<ServerMessage, { type: 'game.state' }>).state.phase).toBe('setup')
  })

  it('scoring 中 game.new → setup（点目快照作废，重连不补发 scoring.result）', async () => {
    const h = await enterScoringWithResult()
    h.broadcasts.length = 0
    h.session.handle({ type: 'game.new' })
    expect(lastState(h.broadcasts).phase).toBe('setup')
    expect(h.session.connectionReplay().map((m) => m.type)).toEqual(['game.state'])
  })

  it('playing 引擎思考中 game.new → 在途响应代际作废（不落谱不广播）', async () => {
    const h = createSession({ initialStones: HANDICAP_2 })
    h.broadcasts.length = 0
    h.session.handle({ type: 'game.new' }) // 引擎思考中复位
    expect(lastState(h.broadcasts).phase).toBe('setup')
    const before = h.broadcasts.length
    h.pending[h.pending.length - 1]!.resolve(engineResp('E5'))
    await tick()
    expect(h.broadcasts.length).toBe(before) // 旧响应静默丢弃
    expect(lastState(h.broadcasts).phase).toBe('setup')
  })

  it('setup 中 game.new → 幂等保持 setup', () => {
    const h = createSession()
    h.broadcasts.length = 0
    h.session.handle({ type: 'game.new' })
    expect(lastState(h.broadcasts).phase).toBe('setup')
  })
})

// ============ 变着（variation）============

describe('变着（variation）', () => {
  it('review 中 variation.request → 查询契约 + variation.data 广播（黑视角归一化）', async () => {
    const h = await enterReview()
    h.broadcasts.length = 0
    h.session.handle({ type: 'variation.request', moves: [{ color: 'B', point: { x: 4, y: 4 } }] })
    const q = h.pending[h.pending.length - 1]!
    expect(q.payload.analyzeTurns).toEqual([1])
    expect(q.payload.moves).toEqual([['B', 'E5']])
    expect(q.payload.avoidMoves).toEqual([{ player: 'B', moves: ['E5'], untilDepth: 1 }])
    // KataGo 1.17.2 拒绝 0，取上限值 = 只在结束时报告（单帧）
    expect(q.payload.reportDuringSearchEvery).toBe(1_000_000)

    q.resolve({
      moveInfos: [{ move: 'D4', winrate: 0.55, scoreLead: -0.5, pv: [] }],
      rootInfo: { currentPlayer: 'W' },
    })
    await tick()
    const vd = h.broadcasts.find((m) => m.type === 'variation.data') as
      | Extract<ServerMessage, { type: 'variation.data' }>
      | undefined
    expect(vd).toMatchObject({ partial: false })
    expect(vd!.candidates).toHaveLength(1)
    expect(vd!.candidates[0]!.winrateFromBlack).toBeCloseTo(0.45) // 行棋方 W → 黑 0.45
  })

  it('path 非主谱前缀 → invalid_variation（不发查询）', async () => {
    const h = await enterReview()
    h.broadcasts.length = 0
    const before = h.pending.length
    h.session.handle({ type: 'variation.request', moves: [{ color: 'B', point: { x: 0, y: 0 } }] }) // 不在主谱
    expect(lastError(h.broadcasts).code).toBe('invalid_variation')
    h.session.handle({ type: 'variation.request', moves: [
      { color: 'B', point: { x: 4, y: 4 } },
      { color: 'W', point: { x: 3, y: 5 } },
      { color: 'B', point: { x: 0, y: 0 } }, // 超长
    ] })
    expect(lastError(h.broadcasts).code).toBe('invalid_variation')
    expect(h.pending).toHaveLength(before) // 均未发查询
  })

  it('variation 非 review 阶段 → wrong_phase', () => {
    const h = createSession()
    h.session.handle({ type: 'variation.request', moves: [] })
    expect(lastError(h.broadcasts).code).toBe('wrong_phase')
  })

  it('变着失败 → error variation_failed（代际/阶段不符则静默）', async () => {
    const h = await enterReview()
    h.broadcasts.length = 0
    h.session.handle({ type: 'variation.request', moves: [{ color: 'B', point: { x: 4, y: 4 } }] })
    h.pending[h.pending.length - 1]!.reject(new Error('查询超时'))
    await tick()
    expect(lastError(h.broadcasts)).toMatchObject({ code: 'variation_failed' })
  })

  it('新 create 清空变着缓存（同 path 重新查引擎）', async () => {
    const h = await enterReview()
    h.broadcasts.length = 0
    h.session.handle({ type: 'variation.request', moves: [{ color: 'B', point: { x: 4, y: 4 } }] })
    h.pending[h.pending.length - 1]!.resolve({ moveInfos: [], rootInfo: { currentPlayer: 'W' } })
    await tick()

    // 新对局（同样两手）走到 review 后再请求同一 path：缓存已清空 → 重新查引擎
    h.broadcasts.length = 0
    h.session.handle({ type: 'game.create', config: { ...BASE } })
    h.session.handle({ type: 'move.play', point: { x: 4, y: 4 } })
    await enginePlays(h, 'D4')
    h.broadcasts.length = 0
    h.session.handle({ type: 'game.finish' })
    h.pending[h.pending.length - 1]!.resolve(scoringEngineResp())
    await tick()
    h.session.handle({ type: 'review.request' })
    h.pending[h.pending.length - 1]!.resolve(reviewResp([0, 1, 2]))
    await tick()
    const before = h.pending.length
    h.session.handle({ type: 'variation.request', moves: [{ color: 'B', point: { x: 4, y: 4 } }] })
    expect(h.pending).toHaveLength(before + 1) // 未命中缓存：新查询已发出
  })
})

// ============ 畸形消息守卫 ============

describe('畸形消息守卫', () => {
  it('畸形 variation.request（缺 moves / 项缺 point / moves 为字符串 / 项为字符串）→ invalid_variation 且不抛出', async () => {
    const h = await enterReview()
    h.broadcasts.length = 0
    const before = h.pending.length

    expect(() => h.session.handle({ type: 'variation.request' } as unknown as ClientMessage)).not.toThrow()
    expect(lastError(h.broadcasts).code).toBe('invalid_variation')

    expect(() =>
      h.session.handle({ type: 'variation.request', moves: [{ color: 'B' }] } as unknown as ClientMessage),
    ).not.toThrow()
    expect(lastError(h.broadcasts).code).toBe('invalid_variation')

    expect(() =>
      h.session.handle({ type: 'variation.request', moves: 'oops' } as unknown as ClientMessage),
    ).not.toThrow()
    expect(lastError(h.broadcasts).code).toBe('invalid_variation')

    expect(() =>
      h.session.handle({
        type: 'variation.request',
        moves: [{ color: 'B', point: { x: 4, y: 4 } }, 'oops'],
      } as unknown as ClientMessage),
    ).not.toThrow()
    expect(lastError(h.broadcasts).code).toBe('invalid_variation')

    expect(h.pending).toHaveLength(before) // 均未发查询
  })

  it('连续两次 variation.request → 旧在途响应作废，仅最新请求的响应广播', async () => {
    const h = await enterReview()
    h.broadcasts.length = 0
    const before = h.pending.length
    h.session.handle({ type: 'variation.request', moves: [{ color: 'B', point: { x: 4, y: 4 } }] })
    h.session.handle({ type: 'variation.request', moves: [{ color: 'B', point: { x: 4, y: 4 } }] })
    expect(h.pending).toHaveLength(before + 2)
    const resp = { moveInfos: [{ move: 'D4', winrate: 0.5, scoreLead: 0, pv: [] }], rootInfo: { currentPlayer: 'W' } }

    h.pending[before]!.resolve(resp)
    await tick()
    expect(h.broadcasts.filter((m) => m.type === 'variation.data')).toHaveLength(0) // 旧响应作废

    h.pending[before + 1]!.resolve(resp)
    await tick()
    expect(h.broadcasts.filter((m) => m.type === 'variation.data')).toHaveLength(1) // 仅最新响应广播
  })
})

// ============ ws 分发（review/variation 接线）============

describe('ws 分发', () => {
  it('review.request/variation.request 通过白名单进入 session；llm.commentary 走讲解管道（M7）', () => {
    const h = createSession()
    const spy = vi.spyOn(h.session, 'handle')
    const sent: ServerMessage[] = []
    dispatchClientMessage(h.session, { type: 'review.request' }, (m) => sent.push(m))
    expect(spy).toHaveBeenCalledWith({ type: 'review.request' })
    expect(sent).toHaveLength(0)
    dispatchClientMessage(h.session, { type: 'variation.request', moves: [] }, (m) => sent.push(m))
    expect(spy).toHaveBeenCalledWith({ type: 'variation.request', moves: [] })
    expect(sent).toHaveLength(0)
    h.broadcasts.length = 0
    dispatchClientMessage(h.session, { type: 'llm.commentary', scope: 'game' } as ClientMessage, (m) =>
      sent.push(m),
    )
    expect(spy).not.toHaveBeenCalledWith({ type: 'llm.commentary', scope: 'game' }) // 不进 session.handle
    expect(sent).toHaveLength(0) // 讲解错误走会话广播（非 send 直达）
    expect(lastError(h.broadcasts)).toMatchObject({ code: 'wrong_phase' }) // setup 阶段
    spy.mockRestore()
  })

  it('畸形消息（game.create 缺 config）→ error bad_message 兜底，不冒泡异常', () => {
    const h = createSession()
    const sent: ServerMessage[] = []
    expect(() =>
      dispatchClientMessage(h.session, { type: 'game.create' } as unknown as ClientMessage, (m) => sent.push(m)),
    ).not.toThrow()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ code: 'bad_message' })
  })
})

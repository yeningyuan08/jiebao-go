import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Move } from '@jiebao/shared'
import { runVariation, variationCacheKey } from '../review/variations.js'
import type { AnalyzerContext } from '../review/analyzer.js'

// ---------- 假引擎响应（手造，不依赖真实进程） ----------

/** KataGo 变着响应：单局面一帧，moveInfos 即候选列表（KataGo 1.17 无嵌套 moveInfos） */
function variResp(candidates: Array<Record<string, unknown>>): Record<string, unknown> {
  return {
    turnNumber: 1,
    isDuringSearch: false,
    moveInfos: candidates,
    rootInfo: { currentPlayer: 'B' },
  }
}

afterEach(() => {
  vi.useRealTimers()
})

/** 9×9：B(4,4)=E5、W(3,5)=D4、B(2,2)=C7 三手 */
const CTX: AnalyzerContext = {
  size: 9,
  moves: [
    { color: 'B', point: { x: 4, y: 4 } },
    { color: 'W', point: { x: 3, y: 5 } },
    { color: 'B', point: { x: 2, y: 2 } },
  ],
  rules: 'chinese',
  komi: 7.5,
}

const okEngine = (resp: Record<string, unknown>) => ({
  query: vi.fn(async (_payload: Record<string, unknown>, _timeoutMs?: number) => resp),
})

// ============ 查询契约 ============

describe('runVariation 查询契约', () => {
  it('turn=path.length、moves=path 映射、avoidMoves=末手、reportEvery 上限值（单帧）、partial false', async () => {
    const engine = okEngine(variResp([]))
    const path = CTX.moves.slice(0, 2) // 前缀 2 手：末手 W(3,5)=D4
    const data = await runVariation(engine, CTX, path)
    const q = engine.query.mock.calls[0]![0]
    expect(q.analyzeTurns).toEqual([2])
    expect(q.moves).toEqual([
      ['B', 'E5'],
      ['W', 'D4'],
    ])
    expect(q.avoidMoves).toEqual([{ player: 'W', moves: ['D4'], untilDepth: 1 }])
    // KataGo 1.17.2 拒绝 0（校验 0.001..1e6），取上限值 = 只在结束时报告（单帧）
    expect(q.reportDuringSearchEvery).toBe(1_000_000)
    expect(q.maxVisits).toBe(200)
    expect(data.partial).toBe(false)
  })

  it('末手为 pass → 不 avoid（无可排除坐标）', async () => {
    const engine = okEngine(variResp([]))
    const ctxP: AnalyzerContext = {
      size: 9,
      moves: [{ color: 'B', point: null }, { color: 'W', point: { x: 3, y: 5 } }],
      rules: 'chinese',
      komi: 7.5,
    }
    await runVariation(engine, ctxP, [ctxP.moves[0]!])
    const q = engine.query.mock.calls[0]![0]
    expect(q.moves).toEqual([['B', 'pass']])
    expect(q.avoidMoves).toEqual([])
    expect(q.analyzeTurns).toEqual([1])
  })

  it('空 path → turn 0、不 avoid', async () => {
    const engine = okEngine(variResp([]))
    await runVariation(engine, CTX, [])
    const q = engine.query.mock.calls[0]![0]
    expect(q.analyzeTurns).toEqual([0])
    expect(q.moves).toEqual([])
    expect(q.avoidMoves).toEqual([])
  })

  it('让子局携带 initialStones/initialPlayer/komi 0.5', async () => {
    const engine = okEngine(variResp([]))
    const ctxH: AnalyzerContext = {
      size: 9,
      moves: [{ color: 'W', point: { x: 4, y: 4 } }],
      rules: 'chinese',
      komi: 7.5,
      initialStones: [
        { color: 'B', point: { x: 6, y: 2 } },
        { color: 'B', point: { x: 2, y: 6 } },
      ],
      initialPlayer: 'W',
    }
    await runVariation(engine, ctxH, ctxH.moves)
    const q = engine.query.mock.calls[0]![0]
    expect(q.initialStones).toEqual([
      ['B', 'G7'],
      ['B', 'C3'],
    ])
    expect(q.initialPlayer).toBe('W')
    expect(q.komi).toBe(0.5)
  })
})

// ============ 候选构造 ============

describe('runVariation 候选构造', () => {
  it('candidates = 嵌套 moveInfos 前 3（黑视角归一化、pv 坐标还原、第 4 个截掉）', async () => {
    // 末手 B → 行棋方 W → 嵌套 winrate/scoreLead 是 W 视角
    const nested = [
      { move: 'D4', winrate: 0.6, scoreLead: -2, pv: ['E5'] },
      { move: 'C3', winrate: 0.5, scoreLead: 0, pv: [] },
      { move: 'B2', winrate: 0.4, scoreLead: 1, pv: [] },
      { move: 'A1', winrate: 0.3, scoreLead: 2, pv: [] }, // 第 4 个截掉
    ]
    const engine = okEngine(variResp(nested))
    const data = await runVariation(engine, CTX, [CTX.moves[0]!]) // path 末手 B
    expect(data.candidates).toHaveLength(3)
    expect(data.candidates[0]).toMatchObject({
      move: { color: 'W', point: { x: 3, y: 5 } }, // D4
      pv: [{ color: 'B', point: { x: 4, y: 4 } }], // E5（与候选手交替）
    })
    expect(data.candidates[0]!.winrateFromBlack).toBeCloseTo(0.4) // W 视角 0.6 → 黑 0.4
    expect(data.candidates[0]!.scoreLead).toBeCloseTo(2) // W 视角 -2 → 黑 +2
    expect(data.partial).toBe(false)
  })

  it('响应无 moveInfos（终局面）→ candidates 空', async () => {
    const engine = okEngine({ rootInfo: { currentPlayer: 'B' } })
    const ctxP: AnalyzerContext = {
      size: 9,
      moves: [{ color: 'B', point: null }, { color: 'W', point: null }],
      rules: 'chinese',
      komi: 7.5,
    }
    const data = await runVariation(engine, ctxP, ctxP.moves)
    expect(data.candidates).toEqual([])
    expect(data.partial).toBe(false)
  })
})

// ============ 缓存 ============

describe('runVariation 缓存', () => {
  it('同 path 30s 内复用缓存（第二次不调引擎）；过期后重查', async () => {
    vi.useFakeTimers()
    const engine = okEngine(variResp([{ move: 'D4', winrate: 0.5, scoreLead: 0, pv: [] }]))
    const cache = new Map<string, { at: number; data: Awaited<ReturnType<typeof runVariation>> }>()
    const path = [CTX.moves[0]!]
    const d1 = await runVariation(engine, CTX, path, cache)
    const d2 = await runVariation(engine, CTX, path, cache)
    expect(engine.query).toHaveBeenCalledTimes(1)
    expect(d2).toEqual(d1)
    vi.advanceTimersByTime(31_000)
    await runVariation(engine, CTX, path, cache)
    expect(engine.query).toHaveBeenCalledTimes(2)
  })

  it('cache 未传 → 不缓存（重复查询）', async () => {
    const engine = okEngine(variResp([]))
    const path = [CTX.moves[0]!]
    await runVariation(engine, CTX, path)
    await runVariation(engine, CTX, path)
    expect(engine.query).toHaveBeenCalledTimes(2)
  })

  it('不同 path 键不同（pass 与坐标区分）', () => {
    const a: Move[] = [{ color: 'B', point: { x: 4, y: 4 } }]
    const b: Move[] = [{ color: 'B', point: null }]
    const c: Move[] = [{ color: 'W', point: { x: 4, y: 4 } }]
    const d: Move[] = [{ color: 'B', point: { x: 4, y: 4 } }]
    expect(variationCacheKey(a)).toBe(variationCacheKey(d))
    expect(variationCacheKey(a)).not.toBe(variationCacheKey(b))
    expect(variationCacheKey(a)).not.toBe(variationCacheKey(c))
    expect(variationCacheKey(a)).toBe('B4,4')
  })
})
